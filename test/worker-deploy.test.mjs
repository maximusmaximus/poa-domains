import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { endpoint } from "../dist/src/client.js";
import { ACCOUNT, WORKER, REPO, ADDRESS, POLICY, parseConfig, productionConfig, expectedPolicy,
  assertBindings, assertProductionEnvironment, assertGitHub, assertLiveEscrowFresh, hasReviewedClientEvidence, committedPins, resolvePinTransition, liveSnapshot, wranglerArgs, runDeployment, repinPlan, checkoutPlan, assertAdvertised, expectedSwitches, switchesPlan, assertSwitches, OPTIONAL_SWITCHES, NETWORK_FACTS, NETWORK_CLIENT } from "../scripts/worker-deploy.mjs";
const config = parseConfig(readFileSync("wrangler.jsonc", "utf8"));
const expected = { ...Object.fromEntries(POLICY.map(k => [k, config.vars[k]])),
  POA_ESCROW_ENABLED: "true", POA_ESCROW_NETWORK_WRITES: "approved-v1", POA_ESCROW_NEW_NAMES: "approved-v1", POA_ESCROW_ADDRESS: ADDRESS };
const bindings = [...POLICY.map(name => ({ name, type: "plain_text", text: expected[name] })),
  ...["POA_ESCROW_KEY", "ESCROW_ADMIN_TOKEN"].map(name => ({ name, type: "secret_text" }))];
const sha = "a".repeat(40), version = "46459dd0-989d-46dc-ad79-c8b24a867595";
const environment = { name: "production", can_admins_bypass: false,
  deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
  protection_rules: [{ type: "branch_policy" }] };
const env = { ...expected, WORKER_DEPLOY_ENABLED: "true", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_run",
  GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: "not-a-credential", CLOUDFLARE_API_TOKEN: "not-a-credential", DEPLOY_SHA: sha, CI_RUN_ID: "123" };
function provider(overrides = {}) {
  const replies = {
    "/environments/production": environment,
    "/git/ref/heads/main": { object: { sha } },
    "/actions/runs/123": { head_sha: sha, event: "push", head_branch: "main", name: "native-and-reference-checks",
      repository: { full_name: REPO }, status: "completed", conclusion: "success" },
    "/deployments": { success: true, result: { deployments: [{ id: "deployment-one", versions: [{ version_id: version, percentage: 100 }] }] } },
    "/settings": { success: true, result: { bindings } },
    [`/versions/${version}`]: { success: true, result: { id: version, resources: { bindings } } },
    "/v1/escrow/capabilities": { freshness: { held: false, code: null } },
    ...overrides,
  };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(url); assert.equal(options.method, "GET"); assert.equal(options.redirect, "error");
    assert.ok(url.startsWith(`https://api.github.com/repos/${REPO}/`) ||
      url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${WORKER}/`) ||
      url.startsWith("https://poadomains.link/"));
    const key = Object.keys(replies).find(k => url.endsWith(k)); assert.ok(key, url);
    return { ok: true, json: async () => structuredClone(replies[key]) };
  };
  return { fetchImpl, calls };
}

test("deploy plan omits every escrow override, preserves server bindings and never mutates committed defaults", () => {
  const plan = productionConfig(config);
  assert.equal(plan.keep_vars, true);
  assert.ok(Object.keys(plan.vars).every(k => !k.startsWith("POA_ESCROW_")));
  assert.equal(config.vars.POA_ESCROW_ENABLED, "false"); assert.equal(config.vars.POA_ESCROW_NETWORK_WRITES, "false");
  assert.equal(config.vars.POA_ESCROW_NEW_NAMES, "false");
  assert.deepEqual(plan.durable_objects, config.durable_objects); assert.deepEqual(plan.migrations, config.migrations);
  assert.equal(plan.routes, undefined, "poadomains.link Custom Domain is owned by poadomains-web, not poadomains-registry");
  for (const flag of [true, false]) {
    const args = wranglerArgs("plan.json", flag);
    assert.ok(args.includes("--strict")); assert.ok(args.includes("--keep-vars"));
    assert.equal(args.includes("--dry-run"), flag);
    for (const forbidden of ["--env", "--name", "--var", "--secrets-file"]) assert.ok(!args.includes(forbidden));
  }
  for (const changed of [{ name: "another-worker" }, { account_id: "other-account" }, { env: {} },
    { durable_objects: { bindings: [] } }, { migrations: [] }, { vars: { ...config.vars, POA_ESCROW_ENABLED: "true" } }])
    assert.throws(() => productionConfig({ ...config, ...changed }));
  assert.throws(() => parseConfig("{ invalid }"), /INVALID_WRANGLER_JSONC/);
});

test("all public production policy is mandatory and must match both settings and active version exactly", () => {
  assert.deepEqual(expectedPolicy(expected), expected); assertBindings(bindings, expected);
  for (const key of POLICY) {
    assert.throws(() => expectedPolicy({ ...expected, [key]: "" }), /MISSING_PRODUCTION_POLICY/);
    assert.throws(() => assertBindings(bindings.map(b => b.name === key ? { ...b, text: "different" } : b), expected), /LIVE_POLICY_MISMATCH/);
    assert.throws(() => assertBindings(bindings.filter(b => b.name !== key), expected), /LIVE_POLICY_MISMATCH/);
  }
  for (const [key, value] of [["POA_ESCROW_ENABLED", "false"], ["POA_ESCROW_NETWORK_WRITES", "false"],
    ["POA_ESCROW_NEW_NAMES", "false"], ["POA_ESCROW_ADDRESS", "different"], ["POA_ESCROW_PER_TX", "0"], ["POA_ESCROW_ENGINE_SHA256", "not-a-pin"]])
    assert.throws(() => expectedPolicy({ ...expected, [key]: value }));
  assert.throws(() => assertBindings(undefined, expected), /MISSING_LIVE_BINDINGS/);
  assert.throws(() => assertBindings([...bindings, bindings[0]], expected), /DUPLICATE_LIVE_BINDING/);
  assert.throws(() => assertBindings([...bindings, { name: "POA_ESCROW_NEW_SETTING" }], expected), /UNREVIEWED_ESCROW_BINDING/);
  assert.throws(() => assertBindings(bindings.filter(b => b.name !== "POA_ESCROW_KEY"), expected), /MISSING_LIVE_SECRET_BINDING/);
});

test("production environment restricts to protected main without admin bypass; stale/failed/foreign main refuse deployment", async () => {
  assertProductionEnvironment(environment);
  for (const change of [{ can_admins_bypass: true }, { deployment_branch_policy: null }, { deployment_branch_policy: { protected_branches: true, custom_branch_policies: true } }, { name: "staging" }])
    assert.throws(() => assertProductionEnvironment({ ...environment, ...change }), /PRODUCTION_REQUIRES_PROTECTED_MAIN/);
  for (const change of [{ GITHUB_EVENT_NAME: "pull_request" }, { WORKER_DEPLOY_ENABLED: "" }, { GITHUB_ACTIONS: "" },
    { DEPLOY_SHA: "short" }, { GITHUB_REPOSITORY: "other/repo" }, { GITHUB_TOKEN: "" }])
    await assert.rejects(assertGitHub({ ...env, ...change }, async () => assert.fail("no request permitted")), /DEPLOY_REQUIRES_APPROVED_MAIN_WORKFLOW/);
  await assertGitHub(env, provider().fetchImpl);
  await assert.rejects(assertGitHub(env, provider({ "/git/ref/heads/main": { object: { sha: "b".repeat(40) } } }).fetchImpl), /CURRENT_GREEN_MAIN/);
  await assert.rejects(assertGitHub(env, provider({ "/actions/runs/123": { conclusion: "failure" } }).fetchImpl), /CURRENT_GREEN_MAIN/);
});

test("live policy preflight rejects API errors, split rollout, missing secrets or version mismatch", async () => {
  assert.equal(await liveSnapshot(expected, "not-a-credential", provider().fetchImpl), `deployment-one:${version}`);
  await assert.rejects(liveSnapshot(expected, "not-a-credential", async () => ({ ok: false })), /HTTP_ERROR/);
  await assert.rejects(liveSnapshot(expected, "not-a-credential", provider({ "/settings": { success: false } }).fetchImpl), /PREFLIGHT_FAILED/);
  await assert.rejects(liveSnapshot(expected, "not-a-credential", provider({ "/deployments": { success: true, result: {
    deployments: [{ id: "one", versions: [{ version_id: version, percentage: 50 }] }] } } }).fetchImpl), /AMBIGUOUS_LIVE_VERSION/);
  await assert.rejects(liveSnapshot(expected, "not-a-credential", provider({ [`/versions/${version}`]: {
    success: true, result: { id: "other-version" } } }).fetchImpl), /LIVE_VERSION_MISMATCH/);
});

test("actual runner dry-run needs no credentials/network; approved deployment dry-runs first and rechecks live drift", async () => {
  const calls = [], paths = [];
  const run = (_exe, args, options) => {
    const path = args[args.indexOf("--config") + 1]; paths.push(path);
    const plan = JSON.parse(readFileSync(path, "utf8")); assert.equal(plan.keep_vars, true);
    assert.ok(Object.keys(plan.vars).every(k => !k.startsWith("POA_ESCROW_")));
    assert.ok(Object.keys(options.env).every(k => !k.startsWith("POA_ESCROW_") && !k.startsWith("POA_PRIZE_POOL_")));
    assert.equal(options.env.GITHUB_TOKEN, undefined); calls.push(args); return { status: 0 };
  };
  await runDeployment({ dryRun: true, env: { POA_PRIZE_POOL_ADDRESS: "poa1dummy", POA_PRIZE_POOL_KEY: "dummy-not-a-key" }, fetchImpl: async () => assert.fail("offline"), run });
  assert.equal(calls.length, 1); assert.ok(calls[0].includes("--dry-run"));
  calls.length = 0;
  await runDeployment({ dryRun: false, env: { ...env, POA_PRIZE_POOL_ADDRESS: "poa1dummy", POA_PRIZE_POOL_KEY: "dummy-not-a-key", DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl: provider().fetchImpl, run });
  assert.equal(calls.length, 2); assert.ok(calls[0].includes("--dry-run")); assert.ok(!calls[1].includes("--dry-run"));
  assert.ok(paths.every(p => !existsSync(p)));
  await assert.rejects(runDeployment({ dryRun: false, env: { ...env, CLOUDFLARE_API_TOKEN: "" }, run }), /MISSING_CLOUDFLARE_API_TOKEN/);
  await assert.rejects(runDeployment({ dryRun: true, env: {}, run: () => ({ status: 1 }) }), /WRANGLER_COMMAND_FAILED/);
  const p = provider(); let deployments = 0, executed = 0;
  const drift = async (url, opts) => {
    const reply = await p.fetchImpl(url, opts);
    if (url.endsWith("/deployments") && ++deployments === 2) {
      const body = await reply.json(); body.result.deployments[0].id = "deployment-two";
      return { ok: true, json: async () => body };
    }
    return reply;
  };
  await assert.rejects(runDeployment({ dryRun: false, env, fetchImpl: drift, run: () => { executed++; return { status: 0 }; } }), /LIVE_VERSION_CHANGED/);
  assert.equal(executed, 1, "only the local dry-run ran, never deployment");
});

test("workflow is credential-free on PRs; main deploy is disarmed, current-CI gated and environment reviewed", () => {
  const w = parse(readFileSync(".github/workflows/deploy-worker.yml", "utf8"));
  assert.ok("pull_request" in w.on); assert.ok("merge_group" in w.on); assert.equal(w.on.push, undefined);
  assert.deepEqual(w.on.workflow_run.workflows, ["native-and-reference-checks"]);
  assert.deepEqual(w.on.workflow_run.branches, ["main"]);
  assert.equal(w.permissions.contents, "read"); assert.equal(w.jobs.deploy.environment, "production");
  assert.equal(w.jobs.deploy.needs, "dry-run"); assert.equal(w.jobs.deploy.concurrency["cancel-in-progress"], false);
  assert.match(w.jobs.deploy.if, /WORKER_DEPLOY_ENABLED == 'true'/);
  assert.match(w.jobs.deploy.if, /conclusion == 'success'/); assert.match(w.jobs.deploy.if, /head_branch == 'main'/);
  assert.match(w.jobs.deploy.if, /head_repository.full_name == github.repository/);
  assert.ok(w.jobs["dry-run"].steps.some(s => s.run === "npm run cf:dry-run"));
  assert.ok(!JSON.stringify(w.jobs["dry-run"]).includes("secrets."));
  for (const job of Object.values(w.jobs)) for (const step of job.steps.filter(s => s.uses?.startsWith("actions/checkout@")))
    assert.equal(step.with["persist-credentials"], false);
  const deploy = w.jobs.deploy.steps.find(s => s.run === "node scripts/worker-deploy.mjs --deploy");
  for (const key of POLICY) assert.equal(deploy.env[key], '${{ vars.' + key + ' }}');
  assert.equal(deploy.env.POA_ESCROW_KEY, undefined);
});

test("production host is allowlisted; discovery paths run Worker first; all error logs are sampled", () => {
  assert.equal(endpoint("https://poadomains.link"), "https://poadomains.link");
  assert.throws(() => endpoint("https://poadomains.grok.me")); assert.throws(() => endpoint("https://other.grok.me"));
  assert.throws(() => endpoint("http://poadomains.link")); assert.throws(() => endpoint("https://poadomains.link.attacker.invalid"));
  assert.throws(() => endpoint("https://unrelated.example")); assert.throws(() => endpoint("http://poadomains.link"));
  for (const path of ["/", "/terms", "/robots.txt", "/sitemap.xml", "/auth.md", "/mcp", "/.well-known/*", "/llms.txt", "/d/*", "/p/*", "/v1/*"])
    assert.ok(config.assets.run_worker_first.includes(path));
  assert.equal(config.observability.logs.head_sampling_rate, 1);
  assert.ok(readFileSync("cloudflare/test/integration.mjs", "utf8").includes('"--local-upstream", "poadomains.link"'));
  const coverage = JSON.parse(readFileSync(".c8rc.json", "utf8"));
  assert.ok(coverage.src.includes("scripts")); assert.ok(coverage.include.includes("scripts/worker-deploy.mjs"));
});

test("checkout enable (Max t136u): missing live binding is written once; already-on is kept; a wrong value is refused", async () => {
  assert.deepEqual(checkoutPlan(expected, bindings.filter(b => b.name !== "POA_ESCROW_NEW_NAMES")), { POA_ESCROW_NEW_NAMES: "approved-v1" });
  assert.equal(checkoutPlan(expected, bindings), null);
  assert.throws(() => checkoutPlan({ ...expected, POA_ESCROW_NEW_NAMES: "false" }, []), /UNSAFE_PRODUCTION_POLICY/);
  assertBindings(bindings.filter(b => b.name !== "POA_ESCROW_NEW_NAMES"), expected, { allowMissing: ["POA_ESCROW_NEW_NAMES"] });
  assert.throws(() => assertBindings(bindings.filter(b => b.name !== "POA_ESCROW_NEW_NAMES"), expected), /LIVE_POLICY_MISMATCH/);
  assert.throws(() => assertBindings(bindings.map(b => b.name === "POA_ESCROW_NEW_NAMES" ? { ...b, text: "false" } : b), expected, { allowMissing: ["POA_ESCROW_NEW_NAMES"] }), /LIVE_POLICY_MISMATCH/);
  const without = bindings.filter(b => b.name !== "POA_ESCROW_NEW_NAMES");
  const p = provider({ "/settings": { success: true, result: { bindings: without } },
    [`/versions/${version}`]: { success: true, result: { id: version, resources: { bindings: without } } } });
  const plans = []; let deployed = false;
  const newBindings = [...without, { name: "POA_ESCROW_NEW_NAMES", type: "plain_text", text: "approved-v1" }];
  const fetchImpl = async (url, o) => {
    const r = await p.fetchImpl(url, o);
    if (!deployed || !(url.endsWith("/settings") || url.includes("/versions/"))) return r;
    const body = await r.json(); if (body.result.bindings) body.result.bindings = newBindings; else body.result.resources.bindings = newBindings;
    return { ok: true, json: async () => body };
  };
  const run = (_exe, args) => { const plan = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
    plans.push(Object.keys(plan.vars).filter(k => k.startsWith("POA_ESCROW_")).sort()); if (!args.includes("--dry-run")) deployed = true; return { status: 0 }; };
  await runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl, run });
  assert.deepEqual(plans, [["POA_ESCROW_NEW_NAMES"], ["POA_ESCROW_NEW_NAMES"]]);
  // A later deploy, when the live binding is already approved-v1, writes no escrow overrides.
  plans.length = 0; deployed = false;
  await runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl: provider().fetchImpl, run });
  assert.deepEqual(plans, [[], []]);
});

test("repin (Max t108s1102): validated, advertised + client-hash verified, writes only the two pins, post-checks new pins", async () => {
  const { createHash } = await import("node:crypto");
  const client = new TextEncoder().encode("official client bytes");
  const engine = createHash("sha256").update(client).digest("hex"), params = "b".repeat(64);
  assert.equal(repinPlan({}, expected), null);
  assert.equal(repinPlan({ POA_ESCROW_REPIN_ENGINE_SHA256: "", POA_ESCROW_REPIN_PARAMS_SHA256: "" }, expected), null);
  assert.throws(() => repinPlan({ POA_ESCROW_REPIN_ENGINE_SHA256: engine }, expected), /INVALID_REPIN/);
  assert.throws(() => repinPlan({ POA_ESCROW_REPIN_ENGINE_SHA256: expected.POA_ESCROW_ENGINE_SHA256, POA_ESCROW_REPIN_PARAMS_SHA256: expected.POA_ESCROW_PARAMS_SHA256 }, expected), /REPIN_NOOP/);
  const pins = repinPlan({ POA_ESCROW_REPIN_ENGINE_SHA256: engine, POA_ESCROW_REPIN_PARAMS_SHA256: params }, expected);
  const network = (facts, bytes = client) => async url => url === NETWORK_FACTS ? { ok: true, json: async () => facts }
    : url === NETWORK_CLIENT ? { ok: true, arrayBuffer: async () => bytes.buffer.slice(0) } : assert.fail(url);
  await assertAdvertised(pins, network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: params }));
  { const flaky = network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: params });
    const slow = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return flaky(u); };
    await assert.rejects(assertAdvertised(pins, slow), /REPIN_CLIENT_UNAVAILABLE/, "unreviewed pin with no download fails closed");
    const E = "e01abd959dd0439dd89af8e8c187d1bed3897deb2a855a615e7dfa2d0222f1fb", P = "6a5451ccd3109bb861e12dc31788fe368e0f974f89c41b1e4c8bfab178101101";
    const reviewed = { POA_ESCROW_ENGINE_SHA256: E, POA_ESCROW_PARAMS_SHA256: P };
    const adv = network({ chain_id: "poa-mainnet-1", engine_sha256: E, params_sha256: P });
    assert.equal(await assertAdvertised(reviewed, async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv(u); }), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(reviewed, adv), /REPIN_CLIENT_HASH_MISMATCH/, "a downloaded client that does not hash to the pin always fails");
    await assert.rejects(assertAdvertised(reviewed, network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: P })), /REPIN_NOT_ADVERTISED/); }
  { // Nov 14 2026 repin evidence: exactly the reviewed engine pin, only with network-facts advertising both new pins.
    const E2 = "92658c61bc75d24572b8eef6182af27436a4f00019854718dcf0de3c6d2b54f6", P2 = "bc823648e0efa9343e62b153a61d74180a32dca8581f1856376616c1e8e0a15f";
    const next = { POA_ESCROW_ENGINE_SHA256: E2, POA_ESCROW_PARAMS_SHA256: P2 }, adv2 = network({ chain_id: "poa-mainnet-1", engine_sha256: E2, params_sha256: P2 });
    const noClient = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv2(u); };
    assert.equal(await assertAdvertised(next, noClient), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next, adv2), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin");
    await assert.rejects(assertAdvertised({ ...next, POA_ESCROW_PARAMS_SHA256: "6a5451ccd3109bb861e12dc31788fe368e0f974f89c41b1e4c8bfab178101101" }, noClient), /REPIN_NOT_ADVERTISED/);
    await assert.rejects(assertAdvertised({ POA_ESCROW_ENGINE_SHA256: "203790bf45866b0155501309eb3e4da6e2bc30db0fc2d11df704e6f93df09147", POA_ESCROW_PARAMS_SHA256: P2 },
      async u => u === NETWORK_FACTS ? { ok: true, json: async () => ({ chain_id: "poa-mainnet-1", engine_sha256: "203790bf45866b0155501309eb3e4da6e2bc30db0fc2d11df704e6f93df09147", params_sha256: P2 }) } : noClient(u)),
      /REPIN_CLIENT_UNAVAILABLE/, "an unreviewed engine pin is never accepted without a download"); }
  { // Nov 19 2026 repin evidence: the newly reviewed engine pin, params unchanged.
    const E3 = "ed86480cd46a8c2df2dbf395f75838f9939120b930cc821c777adf91f5d3d67d", P3 = "bc823648e0efa9343e62b153a61d74180a32dca8581f1856376616c1e8e0a15f";
    const next3 = { POA_ESCROW_ENGINE_SHA256: E3, POA_ESCROW_PARAMS_SHA256: P3 }, adv3 = network({ chain_id: "poa-mainnet-1", engine_sha256: E3, params_sha256: P3 });
    const noClient3 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv3(u); };
    assert.equal(await assertAdvertised(next3, noClient3), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next3, adv3), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 20 2026 repin evidence: engine 39ea914d with new params a4c1e8ce.
    const E4 = "39ea914d92f3049e2e7a37accf1a998d263f280d4d37b075abdc463eda157d88", P4 = "a4c1e8ce83f28fed9a16cad024023c79fc01f6110812521df931bf3c7044659d";
    const next4 = { POA_ESCROW_ENGINE_SHA256: E4, POA_ESCROW_PARAMS_SHA256: P4 }, adv4 = network({ chain_id: "poa-mainnet-1", engine_sha256: E4, params_sha256: P4 });
    const noClient4 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv4(u); };
    assert.equal(await assertAdvertised(next4, noClient4), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next4, adv4), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 22 2026 repin evidence: engine a5feae08, params unchanged (a4c1e8ce).
    const E5 = "a5feae08cbd1fabf38f15637ca113a03ffa2b5b9ce3107dca7cbc84cb8c229a2", P5 = "a4c1e8ce83f28fed9a16cad024023c79fc01f6110812521df931bf3c7044659d";
    const next5 = { POA_ESCROW_ENGINE_SHA256: E5, POA_ESCROW_PARAMS_SHA256: P5 }, adv5 = network({ chain_id: "poa-mainnet-1", engine_sha256: E5, params_sha256: P5 });
    const noClient5 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv5(u); };
    assert.equal(await assertAdvertised(next5, noClient5), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next5, adv5), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 23 2026 repin evidence: engine 1560caea, params unchanged (3491bd26).
    const E6 = "1560caead346fe3d66d0ce1a796c273c069dd7e6cdbcc73200428ed5f58997e5", P6 = "3491bd2694213e2cdd092f3b0e3e4053e3c4634ba3e531f6a175e9cac67d1623";
    const next6 = { POA_ESCROW_ENGINE_SHA256: E6, POA_ESCROW_PARAMS_SHA256: P6 }, adv6 = network({ chain_id: "poa-mainnet-1", engine_sha256: E6, params_sha256: P6 });
    const noClient6 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv6(u); };
    assert.equal(await assertAdvertised(next6, noClient6), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next6, adv6), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 23 2026 repin: engine a5feae08 unchanged, params 3491bd26 (adds att_log_from_epoch).
    const E6 = "a5feae08cbd1fabf38f15637ca113a03ffa2b5b9ce3107dca7cbc84cb8c229a2", P6 = "3491bd2694213e2cdd092f3b0e3e4053e3c4634ba3e531f6a175e9cac67d1623";
    const next6 = { POA_ESCROW_ENGINE_SHA256: E6, POA_ESCROW_PARAMS_SHA256: P6 }, adv6 = network({ chain_id: "poa-mainnet-1", engine_sha256: E6, params_sha256: P6 });
    const noClient6 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv6(u); };
    assert.equal(await assertAdvertised(next6, noClient6), "client-hash-from-reviewed-evidence"); }
  { // Nov 23 2026 repin evidence: engine d6c58f54, params 34345309 (v0.130-f2c).
    const E7 = "d6c58f54d698965bc7473403e417bb2963a0e4d1b9fc04099164317cce3f2cfe", P7 = "34345309000008c583a918944472a337928d043ffc299152285ee962a4f78cd1";
    const next7 = { POA_ESCROW_ENGINE_SHA256: E7, POA_ESCROW_PARAMS_SHA256: P7 }, adv7 = network({ chain_id: "poa-mainnet-1", engine_sha256: E7, params_sha256: P7 });
    const noClient7 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv7(u); };
    assert.equal(await assertAdvertised(next7, noClient7), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next7, adv7), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 23 2026 repin evidence: engine ba3d0902, params unchanged (34345309, v0.131-cows-bm).
    const E8 = "ba3d09028751868abe095249e0dc29dc7bf8444fffbba81355314b8f73b80339", P8 = "34345309000008c583a918944472a337928d043ffc299152285ee962a4f78cd1";
    const next8 = { POA_ESCROW_ENGINE_SHA256: E8, POA_ESCROW_PARAMS_SHA256: P8 }, adv8 = network({ chain_id: "poa-mainnet-1", engine_sha256: E8, params_sha256: P8 });
    const noClient8 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv8(u); };
    assert.equal(await assertAdvertised(next8, noClient8), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next8, adv8), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 24 2026 repin evidence: engine 46e9c868, params 347fba7f (v0.132-s5a-f2-e123).
    const E9 = "46e9c86827563268cad6a40ddb3f646f0ad17d06fb2857c9c4c19058b8579a19", P9 = "347fba7fc7a2c9a8a93c235d1645e4a98327456d8ba56afa2a94ae1fa26f9826";
    const next9 = { POA_ESCROW_ENGINE_SHA256: E9, POA_ESCROW_PARAMS_SHA256: P9 }, adv9 = network({ chain_id: "poa-mainnet-1", engine_sha256: E9, params_sha256: P9 });
    const noClient9 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv9(u); };
    assert.equal(await assertAdvertised(next9, noClient9), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next9, adv9), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 24 2026 repin evidence: engine a221f58a, params 8274922e (v0.133-t1-k124).
    const E10 = "a221f58ad128b804a0e6e0e1882685dc136cfe9536f2f9a955722578675cdc25", P10 = "8274922eacea7ff7dc301e85f9dfbf74d1419a1868eda2b8a9303f16aa4ca99d";
    const next10 = { POA_ESCROW_ENGINE_SHA256: E10, POA_ESCROW_PARAMS_SHA256: P10 }, adv10 = network({ chain_id: "poa-mainnet-1", engine_sha256: E10, params_sha256: P10 });
    const noClient10 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv10(u); };
    assert.equal(await assertAdvertised(next10, noClient10), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next10, adv10), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 25 2026 repin evidence: engine 50464775, params 806fc3a0 (release manifest had not yet advertised a new version).
    const E11 = "50464775560a94f49bbe4dae92b932c8fa7cf2c9239f2abdd31020d24c107511", P11 = "806fc3a0303e42a19a11d44be036739142d9c06dc9280e505c8815084eed1fd5";
    const next11 = { POA_ESCROW_ENGINE_SHA256: E11, POA_ESCROW_PARAMS_SHA256: P11 }, adv11 = network({ chain_id: "poa-mainnet-1", engine_sha256: E11, params_sha256: P11 });
    const noClient11 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv11(u); };
    assert.equal(await assertAdvertised(next11, noClient11), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next11, adv11), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 25 2026 params-only repin evidence: engine 50464775 unchanged, params 552ccbdd (v0.134.1-s5b-e127).
    const E12 = "50464775560a94f49bbe4dae92b932c8fa7cf2c9239f2abdd31020d24c107511", P12 = "552ccbddc8671c390dd3dfd1774e4e7d64345775f8c47ec2c7e5191738a98f71";
    const next12 = { POA_ESCROW_ENGINE_SHA256: E12, POA_ESCROW_PARAMS_SHA256: P12 }, adv12 = network({ chain_id: "poa-mainnet-1", engine_sha256: E12, params_sha256: P12 });
    const noClient12 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv12(u); };
    assert.equal(await assertAdvertised(next12, noClient12), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next12, adv12), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 25 2026 repin evidence: engine 746671f8, params b6c2f50e (v0.135-t21).
    const E13 = "746671f800a25ec365912e887bdb78251bae4be52453d6bd0ae505e7287f14ed", P13 = "b6c2f50e33d07ac87897e18e7dc9c7737664f66044be83a7aa3cc92c83183c21";
    const next13 = { POA_ESCROW_ENGINE_SHA256: E13, POA_ESCROW_PARAMS_SHA256: P13 }, adv13 = network({ chain_id: "poa-mainnet-1", engine_sha256: E13, params_sha256: P13 });
    const noClient13 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv13(u); };
    assert.equal(await assertAdvertised(next13, noClient13), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next13, adv13), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 26 2026 engine-only repin evidence: engine a3bbef40, params b6c2f50e unchanged (v0.136-t3).
    const E14 = "a3bbef40d39a4041ae5690b88eecfde15eb88c76efcc88044dae2839d0561de6", P14 = "b6c2f50e33d07ac87897e18e7dc9c7737664f66044be83a7aa3cc92c83183c21";
    const next14 = { POA_ESCROW_ENGINE_SHA256: E14, POA_ESCROW_PARAMS_SHA256: P14 }, adv14 = network({ chain_id: "poa-mainnet-1", engine_sha256: E14, params_sha256: P14 });
    const noClient14 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv14(u); };
    assert.equal(await assertAdvertised(next14, noClient14), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next14, adv14), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 27 2026 repin evidence: engine e49793ee, params 52f04a5b (v0.137-bundle).
    const E15 = "e49793ee340be7a9a069bc024f3d5d796f341a2f8d0045ecb94caec3b4e0dc90", P15 = "52f04a5b2c08d569f1d50d90de9c6d3d173cc9a641f31daebe4f57a3df93a902";
    const next15 = { POA_ESCROW_ENGINE_SHA256: E15, POA_ESCROW_PARAMS_SHA256: P15 }, adv15 = network({ chain_id: "poa-mainnet-1", engine_sha256: E15, params_sha256: P15 });
    const noClient15 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv15(u); };
    assert.equal(await assertAdvertised(next15, noClient15), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next15, adv15), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 27 2026 repin evidence: engine d515ed56, params 34ed5d1e.
    const E16 = "d515ed564dc2a42d0060900c7a7ac50e2723a9b38a00dce67139cdff5bbe5247", P16 = "34ed5d1ec7d828a16e17d9359da20aab035a9ec4b03a57ba1c35e360a93a38f4";
    const next16 = { POA_ESCROW_ENGINE_SHA256: E16, POA_ESCROW_PARAMS_SHA256: P16 }, adv16 = network({ chain_id: "poa-mainnet-1", engine_sha256: E16, params_sha256: P16 });
    const noClient16 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv16(u); };
    assert.equal(await assertAdvertised(next16, noClient16), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next16, adv16), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 28 2026 repin evidence: engine b113edbe, params 34ed5d1e (v0.140-w1129).
    const E17 = "b113edbe92d5485d677dcce2b75eebc5a039fee72f6f56d39cc9bb9d06fb4d1f", P17 = "34ed5d1ec7d828a16e17d9359da20aab035a9ec4b03a57ba1c35e360a93a38f4";
    const next17 = { POA_ESCROW_ENGINE_SHA256: E17, POA_ESCROW_PARAMS_SHA256: P17 }, adv17 = network({ chain_id: "poa-mainnet-1", engine_sha256: E17, params_sha256: P17 });
    const noClient17 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv17(u); };
    assert.equal(await assertAdvertised(next17, noClient17), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next17, adv17), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 29 2026 repin evidence: engine b113edbe unchanged, params b146afa7 (v0.142-r2e145).
    const E18 = "b113edbe92d5485d677dcce2b75eebc5a039fee72f6f56d39cc9bb9d06fb4d1f", P18 = "b146afa7a7320faef81d75d41a2e0ab9a26c2d7c6d70c6293e0793c6714265c3";
    const next18 = { POA_ESCROW_ENGINE_SHA256: E18, POA_ESCROW_PARAMS_SHA256: P18 }, adv18 = network({ chain_id: "poa-mainnet-1", engine_sha256: E18, params_sha256: P18 });
    const noClient18 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv18(u); };
    assert.equal(await assertAdvertised(next18, noClient18), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next18, adv18), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Nov 30 2026 repin evidence: engine 35fa9963, params b146afa7 unchanged (v0.143-combo35fa).
    const E19 = "35fa996312e7ed81f8003a60be0eb91ffbbdfbcf95f6f691c9b305d76b9fe17a", P19 = "b146afa7a7320faef81d75d41a2e0ab9a26c2d7c6d70c6293e0793c6714265c3";
    const next19 = { POA_ESCROW_ENGINE_SHA256: E19, POA_ESCROW_PARAMS_SHA256: P19 }, adv19 = network({ chain_id: "poa-mainnet-1", engine_sha256: E19, params_sha256: P19 });
    const noClient19 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv19(u); };
    assert.equal(await assertAdvertised(next19, noClient19), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next19, adv19), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 1 2026 repin evidence: engine 54354a9e, params b146afa7 unchanged (v0.146-ew1201).
    const E20 = "54354a9ec74551e6b8897e7462a36f6ca89bd3cb03ea65fb1db4b04cddfc0b99", P20 = "b146afa7a7320faef81d75d41a2e0ab9a26c2d7c6d70c6293e0793c6714265c3";
    const next20 = { POA_ESCROW_ENGINE_SHA256: E20, POA_ESCROW_PARAMS_SHA256: P20 }, adv20 = network({ chain_id: "poa-mainnet-1", engine_sha256: E20, params_sha256: P20 });
    const noClient20 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv20(u); };
    assert.equal(await assertAdvertised(next20, noClient20), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next20, adv20), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 2 2026 repin evidence: engine 54354a9e unchanged, params 9a6086e0 (v0.147-b5).
    const E21 = "54354a9ec74551e6b8897e7462a36f6ca89bd3cb03ea65fb1db4b04cddfc0b99", P21 = "9a6086e06ddc21955610daf513a02c333c0ba3da05ee2778df52c345b014c8ea";
    const next21 = { POA_ESCROW_ENGINE_SHA256: E21, POA_ESCROW_PARAMS_SHA256: P21 }, adv21 = network({ chain_id: "poa-mainnet-1", engine_sha256: E21, params_sha256: P21 });
    const noClient21 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv21(u); };
    assert.equal(await assertAdvertised(next21, noClient21), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next21, adv21), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 2 2026 repin evidence: engine 9758e4af, params 9a6086e0 unchanged (v0.148-ew9758).
    const E22 = "9758e4afea7d486a1ddb8a235c5d15b1917505fce9acab016be681d99d5d1629", P22 = "9a6086e06ddc21955610daf513a02c333c0ba3da05ee2778df52c345b014c8ea";
    const next22 = { POA_ESCROW_ENGINE_SHA256: E22, POA_ESCROW_PARAMS_SHA256: P22 }, adv22 = network({ chain_id: "poa-mainnet-1", engine_sha256: E22, params_sha256: P22 });
    const noClient22 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv22(u); };
    assert.equal(await assertAdvertised(next22, noClient22), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next22, adv22), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 2 2026 repin evidence: engine 205dd175, params 9a6086e0 unchanged (v0.149-ew205).
    const E23 = "205dd1753bc4983ed07bd3c1c7b040616c7cc1103ff7cbb8253aece09e2acae3", P23 = "9a6086e06ddc21955610daf513a02c333c0ba3da05ee2778df52c345b014c8ea";
    const next23 = { POA_ESCROW_ENGINE_SHA256: E23, POA_ESCROW_PARAMS_SHA256: P23 }, adv23 = network({ chain_id: "poa-mainnet-1", engine_sha256: E23, params_sha256: P23 });
    const noClient23 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv23(u); };
    assert.equal(await assertAdvertised(next23, noClient23), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next23, adv23), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 3 2026 repin evidence: engine 205dd175 unchanged, params a087b5a8 (v0.150-g).
    const E24 = "205dd1753bc4983ed07bd3c1c7b040616c7cc1103ff7cbb8253aece09e2acae3", P24 = "a087b5a8913def21dedc61a82f768f1d49e235ce487282a4e4b4898d6a0a5616";
    const next24 = { POA_ESCROW_ENGINE_SHA256: E24, POA_ESCROW_PARAMS_SHA256: P24 }, adv24 = network({ chain_id: "poa-mainnet-1", engine_sha256: E24, params_sha256: P24 });
    const noClient24 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv24(u); };
    assert.equal(await assertAdvertised(next24, noClient24), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next24, adv24), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 4 2026 repin evidence: engine 6531b985, params a087b5a8 unchanged (v0.154-e161).
    const E25 = "6531b9850238bad2776530b95ebb7f6a6b73ba457b69b210fc71d5cfb213ac96", P25 = "a087b5a8913def21dedc61a82f768f1d49e235ce487282a4e4b4898d6a0a5616";
    const next25 = { POA_ESCROW_ENGINE_SHA256: E25, POA_ESCROW_PARAMS_SHA256: P25 }, adv25 = network({ chain_id: "poa-mainnet-1", engine_sha256: E25, params_sha256: P25 });
    const noClient25 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv25(u); };
    assert.equal(await assertAdvertised(next25, noClient25), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next25, adv25), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 5 2026 repin evidence: engine 6531b985 unchanged, params e9b57077 (v0.155-w1205).
    const E26 = "6531b9850238bad2776530b95ebb7f6a6b73ba457b69b210fc71d5cfb213ac96", P26 = "e9b57077d47a31d8aac22c5248ae3fbf7d388871ae51781198995ccbfea862d6";
    const next26 = { POA_ESCROW_ENGINE_SHA256: E26, POA_ESCROW_PARAMS_SHA256: P26 }, adv26 = network({ chain_id: "poa-mainnet-1", engine_sha256: E26, params_sha256: P26 });
    const noClient26 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv26(u); };
    assert.equal(await assertAdvertised(next26, noClient26), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next26, adv26), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 5 2026 repin evidence: engine ed114788, params e9b57077 unchanged (v0.156-ed11).
    const E27 = "ed1147885e2ccb93395057d8624e12a62b55974f6a05a161903078805f30fe6e", P27 = "e9b57077d47a31d8aac22c5248ae3fbf7d388871ae51781198995ccbfea862d6";
    const next27 = { POA_ESCROW_ENGINE_SHA256: E27, POA_ESCROW_PARAMS_SHA256: P27 }, adv27 = network({ chain_id: "poa-mainnet-1", engine_sha256: E27, params_sha256: P27 });
    const noClient27 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv27(u); };
    assert.equal(await assertAdvertised(next27, noClient27), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next27, adv27), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 7 2026 repin evidence: engine 72a0c8a7, params e9b57077 unchanged (v0.157).
    const E28 = "72a0c8a73e48562807646cfa6c0db72c1638fb12c13ef37b741fbb57d7242ec2", P28 = "e9b57077d47a31d8aac22c5248ae3fbf7d388871ae51781198995ccbfea862d6";
    const next28 = { POA_ESCROW_ENGINE_SHA256: E28, POA_ESCROW_PARAMS_SHA256: P28 }, adv28 = network({ chain_id: "poa-mainnet-1", engine_sha256: E28, params_sha256: P28 });
    const noClient28 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv28(u); };
    assert.equal(await assertAdvertised(next28, noClient28), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next28, adv28), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 8 2026 repin evidence: engine 6992ffac, params e9b57077 unchanged (v0.157.1-bfix).
    const E29 = "6992fface6e69968c645f79f27ee5e3ff8e39c6a93b6d0820b22ebe83d4f4895", P29 = "e9b57077d47a31d8aac22c5248ae3fbf7d388871ae51781198995ccbfea862d6";
    const next29 = { POA_ESCROW_ENGINE_SHA256: E29, POA_ESCROW_PARAMS_SHA256: P29 }, adv29 = network({ chain_id: "poa-mainnet-1", engine_sha256: E29, params_sha256: P29 });
    const noClient29 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv29(u); };
    assert.equal(await assertAdvertised(next29, noClient29), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next29, adv29), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 8 2026 repin evidence: engine 6992ffac unchanged, params 21c8f475 (v0.157.1-bfix).
    const E30 = "6992fface6e69968c645f79f27ee5e3ff8e39c6a93b6d0820b22ebe83d4f4895", P30 = "21c8f4752210a7a48c79d1d655514ca66b85c1323827219f6bbe240befb2316e";
    const next30 = { POA_ESCROW_ENGINE_SHA256: E30, POA_ESCROW_PARAMS_SHA256: P30 }, adv30 = network({ chain_id: "poa-mainnet-1", engine_sha256: E30, params_sha256: P30 });
    const noClient30 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv30(u); };
    assert.equal(await assertAdvertised(next30, noClient30), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next30, adv30), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 10 2026 repin evidence: engine bc845531, params 21c8f475 unchanged (v0.158.1-v2engine).
    const E31 = "bc84553137b436006c1c1e04bf7c3355eaf5caa85a3a8172b3c55d84f0fe17d4", P31 = "21c8f4752210a7a48c79d1d655514ca66b85c1323827219f6bbe240befb2316e";
    const next31 = { POA_ESCROW_ENGINE_SHA256: E31, POA_ESCROW_PARAMS_SHA256: P31 }, adv31 = network({ chain_id: "poa-mainnet-1", engine_sha256: E31, params_sha256: P31 });
    const noClient31 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv31(u); };
    assert.equal(await assertAdvertised(next31, noClient31), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next31, adv31), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 11 2026 repin evidence: engine 2deb1c96, params 21c8f475 unchanged (v0.158.2-cpfb).
    const E32 = "2deb1c96fdcbd9f39df9dc51dd2c11a8a27d2feb933bba31752fd3298498b847", P32 = "21c8f4752210a7a48c79d1d655514ca66b85c1323827219f6bbe240befb2316e";
    const next32 = { POA_ESCROW_ENGINE_SHA256: E32, POA_ESCROW_PARAMS_SHA256: P32 }, adv32 = network({ chain_id: "poa-mainnet-1", engine_sha256: E32, params_sha256: P32 });
    const noClient32 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv32(u); };
    assert.equal(await assertAdvertised(next32, noClient32), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next32, adv32), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 11 2026 params-only repin evidence: engine 2deb1c96 unchanged, params 0c2c3108 (v0.158.2-cpfb).
    const E33 = "2deb1c96fdcbd9f39df9dc51dd2c11a8a27d2feb933bba31752fd3298498b847", P33 = "0c2c310878986bacf01d8906df8d6abf9146b0cbf774f41ff11fdcfbda446189";
    const next33 = { POA_ESCROW_ENGINE_SHA256: E33, POA_ESCROW_PARAMS_SHA256: P33 }, adv33 = network({ chain_id: "poa-mainnet-1", engine_sha256: E33, params_sha256: P33 });
    const noClient33 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv33(u); };
    assert.equal(await assertAdvertised(next33, noClient33), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next33, adv33), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 12 2026 repin evidence: engine ee885565, params 0c2c3108 unchanged (v0.158.4-jgx).
    const E34 = "ee8855656c83f01f4600a471df70688150f4485b7195045bab5f20dfa26b5790", P34 = "0c2c310878986bacf01d8906df8d6abf9146b0cbf774f41ff11fdcfbda446189";
    const next34 = { POA_ESCROW_ENGINE_SHA256: E34, POA_ESCROW_PARAMS_SHA256: P34 }, adv34 = network({ chain_id: "poa-mainnet-1", engine_sha256: E34, params_sha256: P34 });
    const noClient34 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv34(u); };
    assert.equal(await assertAdvertised(next34, noClient34), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next34, adv34), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 14 2026 params-only repin evidence: engine ee885565 unchanged, params b1521508 (release v0.158.8-docs-txcheck last observed).
    const E35 = "ee8855656c83f01f4600a471df70688150f4485b7195045bab5f20dfa26b5790", P35 = "b152150853616683955b4ded129f6089413f49c6665b97585709805bf71ab84f";
    const next35 = { POA_ESCROW_ENGINE_SHA256: E35, POA_ESCROW_PARAMS_SHA256: P35 }, adv35 = network({ chain_id: "poa-mainnet-1", engine_sha256: E35, params_sha256: P35 });
    const noClient35 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv35(u); };
    assert.equal(await assertAdvertised(next35, noClient35), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next35, adv35), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 14 2026 repin evidence: engine 265e4ba5, params b1521508 unchanged (release manifest still v0.158.8-docs-txcheck).
    const E36 = "265e4ba5cd6b4b0f31f2e5e0c703239b082f971d048126f926dba6e5e1b37788", P36 = "b152150853616683955b4ded129f6089413f49c6665b97585709805bf71ab84f";
    const next36 = { POA_ESCROW_ENGINE_SHA256: E36, POA_ESCROW_PARAMS_SHA256: P36 }, adv36 = network({ chain_id: "poa-mainnet-1", engine_sha256: E36, params_sha256: P36 });
    const noClient36 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv36(u); };
    assert.equal(await assertAdvertised(next36, noClient36), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next36, adv36), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 16 2026 repin evidence: engine 0aa46cf2, params b1521508 unchanged (release manifest v0.160.0-light-bake).
    const E37 = "0aa46cf293a1d83d3e2421b2c5aaec00f3b26bec3dc11cb23fe1c4b6d6232482", P37 = "b152150853616683955b4ded129f6089413f49c6665b97585709805bf71ab84f";
    const next37 = { POA_ESCROW_ENGINE_SHA256: E37, POA_ESCROW_PARAMS_SHA256: P37 }, adv37 = network({ chain_id: "poa-mainnet-1", engine_sha256: E37, params_sha256: P37 });
    const noClient37 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv37(u); };
    assert.equal(await assertAdvertised(next37, noClient37), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next37, adv37), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 18 2026 repin evidence: engine d0af9405, params b1521508 unchanged (release manifest v0.161.0-light-on-step1).
    const E38 = "d0af9405a7b00871be3e8aa9eac81f1be099e82b73f9250f96312fa871850e9f", P38 = "b152150853616683955b4ded129f6089413f49c6665b97585709805bf71ab84f";
    const next38 = { POA_ESCROW_ENGINE_SHA256: E38, POA_ESCROW_PARAMS_SHA256: P38 }, adv38 = network({ chain_id: "poa-mainnet-1", engine_sha256: E38, params_sha256: P38 });
    const noClient38 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv38(u); };
    assert.equal(await assertAdvertised(next38, noClient38), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next38, adv38), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 23 2026 repin evidence: engine fc30f12c, params b1521508 unchanged (release manifest still v0.165.0-restart-a).
    const E39 = "fc30f12c33f828935e8fdfad7de40b4559016b9ed20b00f29e111da95e151c25", P39 = "b152150853616683955b4ded129f6089413f49c6665b97585709805bf71ab84f";
    const next39 = { POA_ESCROW_ENGINE_SHA256: E39, POA_ESCROW_PARAMS_SHA256: P39 }, adv39 = network({ chain_id: "poa-mainnet-1", engine_sha256: E39, params_sha256: P39 });
    const noClient39 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv39(u); };
    assert.equal(await assertAdvertised(next39, noClient39), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next39, adv39), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 25 2026 params-only repin evidence: engine fc30f12c unchanged, params d7c2e4fa (release manifest still v0.167.4-v2-time-bind).
    const E40 = "fc30f12c33f828935e8fdfad7de40b4559016b9ed20b00f29e111da95e151c25", P40 = "d7c2e4fa0d21322c380796f5536d812ed46514e95af604ac879e699a36d0205a";
    const next40 = { POA_ESCROW_ENGINE_SHA256: E40, POA_ESCROW_PARAMS_SHA256: P40 }, adv40 = network({ chain_id: "poa-mainnet-1", engine_sha256: E40, params_sha256: P40 });
    const noClient40 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv40(u); };
    assert.equal(await assertAdvertised(next40, noClient40), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next40, adv40), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 28 2026 repin evidence: engine 382cf485, params d7c2e4fa unchanged (release manifest v0.168.0-2473-refused-grade-bridge).
    const E41 = "382cf48597da9b347c855fb89b0b7123cc09448a566e78d29c33dc85f3f9647f", P41 = "d7c2e4fa0d21322c380796f5536d812ed46514e95af604ac879e699a36d0205a";
    const next41 = { POA_ESCROW_ENGINE_SHA256: E41, POA_ESCROW_PARAMS_SHA256: P41 }, adv41 = network({ chain_id: "poa-mainnet-1", engine_sha256: E41, params_sha256: P41 });
    const noClient41 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv41(u); };
    assert.equal(await assertAdvertised(next41, noClient41), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next41, adv41), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 28 2026 params-only repin evidence: engine 382cf485 unchanged, params f43475be (release manifest v0.168.1-2473-s261-activation).
    const E42 = "382cf48597da9b347c855fb89b0b7123cc09448a566e78d29c33dc85f3f9647f", P42 = "f43475bee21f19bd350b1c927d8df73c2da842f40ee6971a469b79efe14e4022";
    const next42 = { POA_ESCROW_ENGINE_SHA256: E42, POA_ESCROW_PARAMS_SHA256: P42 }, adv42 = network({ chain_id: "poa-mainnet-1", engine_sha256: E42, params_sha256: P42 });
    const noClient42 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv42(u); };
    assert.equal(await assertAdvertised(next42, noClient42), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next42, adv42), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Dec 30 2026 params-only repin evidence: engine 382cf485 unchanged, params 991dd9f9 (release manifest v0.168.5-2668-phase1-txcmp).
    const E43 = "382cf48597da9b347c855fb89b0b7123cc09448a566e78d29c33dc85f3f9647f", P43 = "991dd9f98703f38bf73258565e3fdbc6268ff59aef1eff7e26c6543fa93a410c";
    const next43 = { POA_ESCROW_ENGINE_SHA256: E43, POA_ESCROW_PARAMS_SHA256: P43 }, adv43 = network({ chain_id: "poa-mainnet-1", engine_sha256: E43, params_sha256: P43 });
    const noClient43 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv43(u); };
    assert.equal(await assertAdvertised(next43, noClient43), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next43, adv43), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  { // Jan 1 2027 engine and params repin evidence: engine 2a8aa013, params 83197acd (release manifest still v0.168.7-rn-anchors-deeptxs).
    const E44 = "2a8aa013c2e13555631ea4e213565313eb536db9a07dde7cb3b827723a7f62f4", P44 = "83197acd8a23aa058a818ba7c17223e6b72aa0d934273a259e8971ca98109f3e";
    const next44 = { POA_ESCROW_ENGINE_SHA256: E44, POA_ESCROW_PARAMS_SHA256: P44 }, adv44 = network({ chain_id: "poa-mainnet-1", engine_sha256: E44, params_sha256: P44 });
    const noClient44 = async u => { if (u === NETWORK_CLIENT) throw new DOMException("slow", "TimeoutError"); return adv44(u); };
    assert.equal(await assertAdvertised(next44, noClient44), "client-hash-from-reviewed-evidence");
    await assert.rejects(assertAdvertised(next44, adv44), /REPIN_CLIENT_HASH_MISMATCH/, "served bytes must still hash to the pin"); }
  await assert.rejects(assertAdvertised(pins, network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: "c".repeat(64) })), /REPIN_NOT_ADVERTISED/);
  await assert.rejects(assertAdvertised(pins, network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: params }, new TextEncoder().encode("truncated"))), /REPIN_CLIENT_HASH_MISMATCH/);
  // Full deploy: precheck old pins, deploy plan carries ONLY the two new pin vars, post-check sees new pins.
  let deployed = false; const plans = [];
  const newBindings = bindings.map(b => b.name in pins ? { ...b, text: pins[b.name] } : b);
  const p = provider(); const upstream = network({ chain_id: "poa-mainnet-1", engine_sha256: engine, params_sha256: params });
  const fetchImpl = async (url, o) => {
    if (url === NETWORK_FACTS || url === NETWORK_CLIENT) return upstream(url);
    const r = await p.fetchImpl(url, o);
    if (!deployed || !(url.endsWith("/settings") || url.includes("/versions/"))) return r;
    const body = await r.json(); if (body.result.bindings) body.result.bindings = newBindings; else body.result.resources.bindings = newBindings;
    return { ok: true, json: async () => body };
  };
  const run = (_exe, args) => { const plan = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
    plans.push(Object.keys(plan.vars).filter(k => k.startsWith("POA_ESCROW_")).sort()); if (!args.includes("--dry-run")) deployed = true; return { status: 0 }; };
  const repinEnv = { ...env, POA_ESCROW_REPIN_ENGINE_SHA256: engine, POA_ESCROW_REPIN_PARAMS_SHA256: params, DEPLOY_POSTCHECK_DELAY_MS: "0" };
  await runDeployment({ dryRun: false, env: repinEnv, fetchImpl, run });
  assert.deepEqual(plans, [["POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"], ["POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"]]);
  // A deploy whose live version did not take the new pins fails its post-check (operator then rolls back).
  deployed = false; let real = 0;
  await assert.rejects(runDeployment({ dryRun: false, env: repinEnv, fetchImpl: async (u, o) => (u === NETWORK_FACTS || u === NETWORK_CLIENT) ? upstream(u) : p.fetchImpl(u, o),
    run: (_e, args) => { if (!args.includes("--dry-run")) real++; return { status: 0 }; } }), /LIVE_POLICY_MISMATCH/);
  assert.equal(real, 1);
  // Not advertised => no deployment at all.
  real = 0;
  await assert.rejects(runDeployment({ dryRun: false, env: { ...repinEnv, POA_ESCROW_REPIN_PARAMS_SHA256: "d".repeat(64) }, fetchImpl, run: (_e, args) => { if (!args.includes("--dry-run")) real++; return { status: 0 }; } }), /REPIN_NOT_ADVERTISED/);
  assert.equal(real, 0);
});

test("subname switch (Max t140s1306): off unless approved-v1; written once when turned on; never silently kept or dropped", async () => {
  assert.deepEqual(OPTIONAL_SWITCHES, ["POA_ESCROW_SUBNAMES"]);
  assert.equal(config.vars.POA_ESCROW_SUBNAMES, "false", "committed default stays off");
  assert.ok(!Object.keys(productionConfig(config).vars).some(k => k.startsWith("POA_ESCROW_")), "deploy plan never sends the committed default");
  assert.deepEqual(expectedSwitches({}), { POA_ESCROW_SUBNAMES: null });
  assert.deepEqual(expectedSwitches({ POA_ESCROW_SUBNAMES: "approved-v1" }), { POA_ESCROW_SUBNAMES: "approved-v1" });
  for (const bad of ["true", "false", "on", "approved-v2"]) assert.throws(() => expectedSwitches({ POA_ESCROW_SUBNAMES: bad }), /INVALID_PRODUCTION_SWITCH/);
  const on = { POA_ESCROW_SUBNAMES: "approved-v1" }, off = { POA_ESCROW_SUBNAMES: null };
  const live = [...bindings, { name: "POA_ESCROW_SUBNAMES", type: "plain_text", text: "approved-v1" }];
  assert.deepEqual(switchesPlan(on, bindings), on); assert.equal(switchesPlan(on, live), null); assert.equal(switchesPlan(off, bindings), null);
  assertBindings(live, expected); assert.throws(() => assertBindings([...bindings, { name: "POA_ESCROW_OTHER", type: "plain_text", text: "x" }], expected), /UNREVIEWED_ESCROW_BINDING/);
  assertSwitches(bindings, off); assertSwitches(live, on); assertSwitches(bindings, on, { allowMissingOn: true });
  assert.throws(() => assertSwitches(bindings, on), /LIVE_SWITCH_MISMATCH/, "post-check needs the switch live");
  assert.throws(() => assertSwitches(live, off), /LIVE_SWITCH_MISMATCH/, "a live switch without the environment value is refused");
  assert.throws(() => assertSwitches(live.map(b => b.name === "POA_ESCROW_SUBNAMES" ? { ...b, text: "true" } : b), on), /LIVE_SWITCH_MISMATCH/);
  // Default deploy (switch unset): no escrow overrides, exactly as before.
  const plans = [];
  const run = (_exe, args) => { const plan = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
    plans.push(Object.keys(plan.vars).filter(k => k.startsWith("POA_ESCROW_")).sort()); if (!args.includes("--dry-run")) deployed = true; return { status: 0 }; };
  let deployed = false;
  await runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl: provider().fetchImpl, run });
  assert.deepEqual(plans, [[], []]);
  // Turned on: the plan writes only the switch, and the post-check sees it live.
  plans.length = 0; deployed = false;
  const p = provider();
  const fetchImpl = async (url, o) => {
    const r = await p.fetchImpl(url, o);
    if (!deployed || !(url.endsWith("/settings") || url.includes("/versions/"))) return r;
    const body = await r.json(); if (body.result.bindings) body.result.bindings = live; else body.result.resources.bindings = live;
    return { ok: true, json: async () => body };
  };
  await runDeployment({ dryRun: false, env: { ...env, ...on, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl, run });
  assert.deepEqual(plans, [["POA_ESCROW_SUBNAMES"], ["POA_ESCROW_SUBNAMES"]]);
  // Live has it but the environment does not: refused before any deploy.
  plans.length = 0;
  const q = provider({ "/settings": { success: true, result: { bindings: live } }, [`/versions/${version}`]: { success: true, result: { id: version, resources: { bindings: live } } } });
  await assert.rejects(runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl: q.fetchImpl, run }), /LIVE_SWITCH_MISMATCH/);
  assert.deepEqual(plans, []);
});

test("compat self-verified evidence, automatic pin sync from wrangler.jsonc, and live ESCROW_PROTOCOL_CHANGED post-check", async () => {
  const { createHash } = await import("node:crypto");
  const dir = mkdtempSync(join(tmpdir(), "poa-deploy-compat-"));
  try {
    const client = new TextEncoder().encode("new verified client bytes");
    const newEngine = createHash("sha256").update(client).digest("hex");
    const newParams = "e".repeat(64);
    assert.equal(hasReviewedClientEvidence(newEngine, dir), false);
    mkdirSync(join(dir, ".poa-compat"), { recursive: true });
    writeFileSync(join(dir, ".poa-compat/evidence.json"), "not json");
    assert.equal(hasReviewedClientEvidence(newEngine, dir), false);
    // Reject mismatched client/engine or breaking surface or foreign source.
    writeFileSync(join(dir, ".poa-compat/evidence.json"), JSON.stringify({ entries: [
      { to: { engine: newEngine, client: "0".repeat(64), clientSize: 25 }, sources: { facts: NETWORK_FACTS, client: NETWORK_CLIENT }, surface: { counts: { breaking: 0 } } },
      { to: { engine: newEngine, client: newEngine, clientSize: 25 }, sources: { facts: NETWORK_FACTS, client: NETWORK_CLIENT }, surface: { counts: { breaking: 1 } } },
      { to: { engine: newEngine, client: newEngine, clientSize: 25 }, sources: { facts: "https://evil.example/facts", client: NETWORK_CLIENT }, surface: { counts: { breaking: 0 } } },
    ] }));
    assert.equal(hasReviewedClientEvidence(newEngine, dir), false);
    // Accept valid self-verified evidence entry.
    writeFileSync(join(dir, ".poa-compat/evidence.json"), JSON.stringify({ entries: [
      { to: { engine: newEngine, client: newEngine, clientSize: client.length }, sources: { facts: NETWORK_FACTS, client: NETWORK_CLIENT }, surface: { counts: { breaking: 0 } } },
    ] }));
    assert.equal(hasReviewedClientEvidence(newEngine, dir), true);
    const slow = async u => {
      if (u === NETWORK_FACTS) return { ok: true, json: async () => ({ chain_id: "poa-mainnet-1", engine_sha256: newEngine, params_sha256: newParams }) };
      throw new DOMException("slow", "TimeoutError");
    };
    assert.equal(await assertAdvertised({ POA_ESCROW_ENGINE_SHA256: newEngine, POA_ESCROW_PARAMS_SHA256: newParams }, slow, dir), "client-hash-from-reviewed-evidence");

    // committedPins validation + automatic repin from wrangler.jsonc without POA_ESCROW_REPIN_*.
    assert.throws(() => committedPins({ vars: { POA_ESCROW_ENGINE_SHA256: "bad", POA_ESCROW_PARAMS_SHA256: newParams } }), /INVALID_COMMITTED_PIN/);
    const updatedConfig = structuredClone(config);
    updatedConfig.vars.POA_ESCROW_ENGINE_SHA256 = newEngine;
    updatedConfig.vars.POA_ESCROW_PARAMS_SHA256 = newParams;
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(updatedConfig, null, 2));
    const trans = resolvePinTransition(env, expected, updatedConfig, bindings, dir);
    assert.deepEqual(trans.repin, { POA_ESCROW_ENGINE_SHA256: newEngine, POA_ESCROW_PARAMS_SHA256: newParams });
    // Unreviewed/tampered live pin is rejected.
    const badBindings = bindings.map(b => b.name === "POA_ESCROW_ENGINE_SHA256" ? { ...b, text: "f".repeat(64) } : b);
    assert.throws(() => assertBindings(badBindings, resolvePinTransition(env, expected, updatedConfig, badBindings, dir).preExpected), /LIVE_POLICY_MISMATCH/);

    // Full automatic deploy with wrangler.jsonc pins ahead of live bindings: writes only the 2 pins and checks live freshness.
    let deployed = false; const plans = [];
    const newBindings = bindings.map(b => b.name === "POA_ESCROW_ENGINE_SHA256" ? { ...b, text: newEngine } : b.name === "POA_ESCROW_PARAMS_SHA256" ? { ...b, text: newParams } : b);
    const p = provider();
    const fetchImpl = async (url, o) => {
      if (url === NETWORK_FACTS) return { ok: true, json: async () => ({ chain_id: "poa-mainnet-1", engine_sha256: newEngine, params_sha256: newParams }) };
      if (url === NETWORK_CLIENT) return { ok: true, arrayBuffer: async () => client.buffer.slice(0) };
      const r = await p.fetchImpl(url, o);
      if (!deployed || !(url.endsWith("/settings") || url.includes("/versions/"))) return r;
      const body = await r.json(); if (body.result.bindings) body.result.bindings = newBindings; else body.result.resources.bindings = newBindings;
      return { ok: true, json: async () => body };
    };
    const run = (_exe, args) => { const plan = JSON.parse(readFileSync(args[args.indexOf("--config") + 1], "utf8"));
      plans.push(Object.keys(plan.vars).filter(k => k.startsWith("POA_ESCROW_")).sort()); if (!args.includes("--dry-run")) deployed = true; return { status: 0 }; };
    await runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl, run, root: dir });
    assert.deepEqual(plans, [["POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"], ["POA_ESCROW_ENGINE_SHA256", "POA_ESCROW_PARAMS_SHA256"]]);

    // Subsequent deploy when live already matches wrangler.jsonc (even if GitHub env vars still have old pins): no repin, succeeds.
    plans.length = 0; deployed = false;
    const syncedP = provider({
      "/settings": { success: true, result: { bindings: newBindings } },
      [`/versions/${version}`]: { success: true, result: { id: version, resources: { bindings: newBindings } } },
    });
    await runDeployment({ dryRun: false, env: { ...env, DEPLOY_POSTCHECK_DELAY_MS: "0" }, fetchImpl: syncedP.fetchImpl, run, root: dir });
    assert.deepEqual(plans, [[], []]);

    // Post-deploy check retries transient ESCROW_PROTOCOL_CHANGED during DO rollout, then fails closed if persistent.
    let staleProbes = 0;
    const recovered = await assertLiveEscrowFresh("https://poadomains.link", async () => ({
      ok: true,
      json: async () => (++staleProbes < 3
        ? { held: true, freshness: { code: "ESCROW_PROTOCOL_CHANGED" } }
        : { held: false, freshness: { code: null } }),
    }), 0, 5);
    assert.equal(staleProbes, 3);
    assert.equal(recovered.held, false);
    let persistentProbes = 0;
    await assert.rejects(assertLiveEscrowFresh("https://poadomains.link", async () => ({
      ok: true,
      json: async () => { persistentProbes++; return { freshness: { code: "ESCROW_PROTOCOL_CHANGED" } }; },
    }), 0, 4), /ESCROW_PROTOCOL_CHANGED/);
    assert.equal(persistentProbes, 4);
    await assert.rejects(assertLiveEscrowFresh("https://poadomains.link", async () => ({ ok: false, status: 502 }), 0), /ESCROW_CAPABILITIES_HTTP_ERROR/);
    await assert.rejects(assertLiveEscrowFresh("https://poadomains.link", async () => { throw new Error("down"); }, 0), /ESCROW_CAPABILITIES_UNAVAILABLE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("emergency rollback workflow and script enforce production gate, escrow policy verification, and sanitized env", async () => {
  const { assertRollbackGitHub, selectRollbackTarget, rollbackArgs, runRollback } = await import("../scripts/worker-rollback.mjs");
  const prevVersion = "11111111-2222-3333-4444-555555555555";
  const w = parse(readFileSync(".github/workflows/rollback-worker.yml", "utf8"));
  assert.ok("workflow_dispatch" in w.on);
  assert.equal(w.jobs.rollback.environment, "production");
  assert.equal(w.jobs.rollback.concurrency.group, "worker-production");
  assert.equal(w.jobs.rollback.concurrency["cancel-in-progress"], false);
  assert.match(w.jobs.rollback.if, /refs\/heads\/main/);
  assert.match(w.jobs.rollback.if, /WORKER_DEPLOY_ENABLED == 'true'/);
  const step = w.jobs.rollback.steps.find(s => s.run?.includes("scripts/worker-rollback.mjs"));
  assert.ok(step);
  assert.equal(step.env.POA_ESCROW_KEY, undefined);
  for (const key of POLICY) assert.equal(step.env[key], "${{ vars." + key + " }}");

  const deps = [
    { id: "d2", versions: [{ version_id: version, percentage: 100 }] },
    { id: "d1", versions: [{ version_id: prevVersion, percentage: 100 }] },
  ];
  assert.deepEqual(selectRollbackTarget(deps), { activeId: version, targetId: prevVersion });
  assert.deepEqual(selectRollbackTarget(deps, prevVersion), { activeId: version, targetId: prevVersion });
  assert.throws(() => selectRollbackTarget([]), /NO_LIVE_DEPLOYMENTS/);
  assert.throws(() => selectRollbackTarget([{ id: "d2", versions: [{ version_id: version, percentage: 50 }] }]), /AMBIGUOUS_LIVE_VERSION/);
  assert.throws(() => selectRollbackTarget(deps, "not-a-uuid"), /INVALID_ROLLBACK_VERSION_ID/);
  assert.throws(() => selectRollbackTarget(deps, version), /ROLLBACK_ALREADY_ACTIVE/);
  assert.throws(() => selectRollbackTarget([deps[0]]), /NO_PRIOR_VERSION_AVAILABLE/);

  const args = rollbackArgs(prevVersion, "Revert bad UI\nnow");
  assert.ok(args.includes("rollback") && args.includes(prevVersion) && args.includes("--yes"));
  assert.equal(args[args.indexOf("--message") + 1], "Revert bad UI now");
  assert.throws(() => rollbackArgs("bad"), /INVALID_ROLLBACK_VERSION_ID/);

  const rbEnv = { ...env, GITHUB_EVENT_NAME: "workflow_dispatch", DEPLOY_POSTCHECK_DELAY_MS: "0" };
  await assert.rejects(assertRollbackGitHub({ ...rbEnv, GITHUB_EVENT_NAME: "push" }, async () => assert.fail("no call")), /ROLLBACK_REQUIRES_PRODUCTION_DISPATCH/);

  const rbProvider = (overrides = {}) => provider({
    "/deployments": { success: true, result: { deployments: deps } },
    [`/versions/${prevVersion}`]: { success: true, result: { id: prevVersion, resources: { bindings } } },
    ...overrides,
  });

  // Dry-run validates target version & bindings without running wrangler
  const dry = await runRollback({ dryRun: true, env: rbEnv, fetchImpl: rbProvider().fetchImpl, run: () => assert.fail("no spawn on dry-run") });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.targetId, prevVersion);

  // Refuses rollback target with altered/missing escrow bindings
  await assert.rejects(runRollback({
    dryRun: true,
    env: rbEnv,
    fetchImpl: rbProvider({ [`/versions/${prevVersion}`]: { success: true, result: { id: prevVersion, resources: { bindings: [] } } } }).fetchImpl,
  }), /LIVE_POLICY_MISMATCH/);

  // Live rollback strips secrets/escrow vars from wrangler child env and post-checks live snapshot + escrow freshness
  let spawned = 0;
  let rolled = false;
  const liveFetch = async (url, opts) => {
    const base = rbProvider({
      "/deployments": { success: true, result: { deployments: rolled ? [deps[1]] : deps } },
    });
    return base.fetchImpl(url, opts);
  };
  const liveOut = await runRollback({
    dryRun: false,
    env: { ...rbEnv, ROLLBACK_REASON: "Quick revert" },
    fetchImpl: liveFetch,
    run: (_exe, runArgs, opts) => {
      spawned++;
      assert.ok(runArgs.includes(prevVersion));
      assert.ok(Object.keys(opts.env).every(k => !k.startsWith("POA_ESCROW_")));
      assert.equal(opts.env.GITHUB_TOKEN, undefined);
      rolled = true;
      return { status: 0 };
    },
  });
  assert.equal(spawned, 1);
  assert.equal(liveOut.targetId, prevVersion);

  // Wrangler failure fails closed
  await assert.rejects(runRollback({ dryRun: false, env: rbEnv, fetchImpl: rbProvider().fetchImpl, run: () => ({ status: 1 }) }), /WRANGLER_ROLLBACK_FAILED/);
});

test("staging Worker config, deploy script and workflow stay isolated and strictly escrow-OFF", async () => {
  const { STAGING_WORKER, STAGING_URL, validateStagingConfig, stagingWranglerArgs, smokeCheckStaging, runStagingDeploy } =
    await import("../scripts/staging-deploy.mjs");
  const stagingCfg = parseConfig(readFileSync("wrangler.staging.jsonc", "utf8"));
  assert.equal(validateStagingConfig(stagingCfg).name, STAGING_WORKER);
  for (const bad of [
    { name: WORKER },
    { routes: [{ pattern: "poadomains.link", custom_domain: true }] },
    { r2_buckets: [{ binding: "BACKUPS", bucket_name: "poadomains-registry-backups" }] },
    { triggers: { crons: ["47 8 * * *"] } },
    { vars: { ...stagingCfg.vars, POA_ESCROW_ENABLED: "true" } },
    { vars: { ...stagingCfg.vars, POA_ESCROW_SUBNAMES: "approved-v1" } },
  ]) {
    assert.throws(() => validateStagingConfig({ ...stagingCfg, ...bad }));
  }

  const dryArgs = stagingWranglerArgs("wrangler.staging.jsonc", true);
  assert.ok(dryArgs.includes("--dry-run") && dryArgs.includes("--strict"));
  assert.ok(!stagingWranglerArgs("wrangler.staging.jsonc", false).includes("--dry-run"));

  const w = parse(readFileSync(".github/workflows/staging-preview.yml", "utf8"));
  assert.ok("pull_request" in w.on && "merge_group" in w.on && "workflow_dispatch" in w.on);
  assert.ok(!JSON.stringify(w.jobs["staging-dry-run"]).includes("secrets."));
  assert.equal(w.jobs["deploy-staging-main"].environment, "production");
  assert.match(w.jobs["deploy-staging-main"].if, /refs\/heads\/main/);
  assert.ok(!JSON.stringify(w).includes("POA_ESCROW_KEY"));

  const okFetch = async (url) => {
    if (url.endsWith("/healthz")) return { ok: true, status: 200, json: async () => ({ status: "ok", processAlive: true, sequence: 15 }) };
    if (url.endsWith("/v1/state")) return { ok: true, status: 200, json: async () => ({ state: {}, stateHash: "abc123" }) };
    if (url.endsWith("/v1/escrow/capabilities")) return { ok: true, status: 200, json: async () => ({ enabled: false }) };
    if (url.endsWith("/")) return { ok: true, status: 200, text: async () => "<title>PoA domains</title>" };
    throw Error("unexpected " + url);
  };
  const smoke = await smokeCheckStaging(STAGING_URL, okFetch, 0, 2);
  assert.deepEqual(smoke, { ok: true, url: STAGING_URL, sequence: 15, stateHash: "abc123", escrowEnabled: false });

  await assert.rejects(smokeCheckStaging(STAGING_URL, async (u) => u.endsWith("/v1/escrow/capabilities")
    ? { ok: true, status: 200, json: async () => ({ enabled: true }) }
    : okFetch(u), 0, 1), /STAGING_ESCROW_MUST_BE_DISABLED/);

  const calls = [];
  const dryRes = await runStagingDeploy({
    dryRun: true,
    env: { POA_ESCROW_KEY: "must-strip", GITHUB_TOKEN: "must-strip" },
    fetchImpl: async () => assert.fail("offline"),
    run: (_exe, args, opts) => {
      assert.equal(opts.env.POA_ESCROW_KEY, undefined);
      assert.equal(opts.env.GITHUB_TOKEN, undefined);
      calls.push(args);
      return { status: 0 };
    },
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(calls.length, 1);

  await assert.rejects(runStagingDeploy({ dryRun: false, env: {}, run: () => ({ status: 0 }) }), /MISSING_CLOUDFLARE_API_TOKEN/);

  calls.length = 0;
  const liveRes = await runStagingDeploy({
    dryRun: false,
    env: { CLOUDFLARE_API_TOKEN: "tok", STAGING_SMOKE_DELAY_MS: "0" },
    fetchImpl: okFetch,
    run: (_exe, args) => { calls.push(args); return { status: 0 }; },
  });
  assert.equal(liveRes.ok, true);
  assert.equal(calls.length, 2);
});

test("deploy-changes skips backend registry deploy strictly on UI/web/docs-only commits and fails safe otherwise", async () => {
  const { isUiOnlyPath, requiresBackendDeploy, evaluateDeployChanges } = await import("../scripts/deploy-changes.mjs");
  for (const p of [
    "reference-web/style.css",
    "reference-web/ui-search.js",
    "cloudflare/web-worker.ts",
    "wrangler.web.jsonc",
    "scripts/web-deploy.mjs",
    ".github/workflows/deploy-web.yml",
    "test/web-worker.test.mjs",
    "docs/worker-deploy.md",
    "README.md",
  ]) {
    assert.equal(isUiOnlyPath(p), true, p);
  }
  for (const p of [
    "",
    "cloudflare/worker.ts",
    "cloudflare/registry.ts",
    "cloudflare/escrow.ts",
    "src/engine.ts",
    "wrangler.jsonc",
    "scripts/worker-deploy.mjs",
    "web/network-schema.js",
    "package.json",
  ]) {
    assert.equal(isUiOnlyPath(p), false, p);
  }
  assert.equal(requiresBackendDeploy({ files: ["reference-web/style.css", "wrangler.web.jsonc"] }), false);
  assert.equal(requiresBackendDeploy({ files: ["reference-web/style.css", "cloudflare/escrow.ts"] }), true);
  assert.equal(requiresBackendDeploy({ files: [] }), true, "empty list fails safe");
  assert.equal(requiresBackendDeploy({ files: ["reference-web/style.css"], env: { POA_ESCROW_REPIN_ENGINE_SHA256: "a".repeat(64) } }), true);

  const uiOut = evaluateDeployChanges({ run: () => ({ status: 0, stdout: "reference-web/index.html\nreference-web/style.css\n" }), env: {} });
  assert.equal(uiOut.backendChanged, false);
  const gitErrOut = evaluateDeployChanges({ run: () => ({ status: 1, stdout: "" }), env: {} });
  assert.equal(gitErrOut.backendChanged, true);

  const w = parse(readFileSync(".github/workflows/deploy-worker.yml", "utf8"));
  const changesStep = w.jobs.deploy.steps.find(s => s.id === "changes");
  assert.ok(changesStep?.run?.includes("scripts/deploy-changes.mjs"));
  const deployStep = w.jobs.deploy.steps.find(s => s.run === "node scripts/worker-deploy.mjs --deploy");
  assert.equal(deployStep.if, "steps.changes.outputs.backend_changed == 'true'");
});
