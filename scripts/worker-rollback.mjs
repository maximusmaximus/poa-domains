// Emergency production rollback: reverts poadomains-registry to a verified prior Cloudflare Worker version in < 3 s.
// Never reads/writes PoA keys, never modifies escrow policy, and verifies live escrow bindings before and after rollback.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  ACCOUNT,
  WORKER,
  REPO,
  expectedPolicy,
  expectedSwitches,
  assertBindings,
  assertSwitches,
  assertProductionEnvironment,
  liveSnapshot,
  assertLiveEscrowFresh,
} from "./worker-deploy.mjs";

const fail = code => { throw Error(code); };
const UUID = /^[0-9a-f-]{36}$/;

async function cfGet(path, token, fetchImpl) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/${WORKER}${path}`;
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!response.ok) fail("CLOUDFLARE_PREFLIGHT_HTTP_ERROR");
  const body = await response.json();
  if (body?.success !== true || !body.result) fail("CLOUDFLARE_PREFLIGHT_FAILED");
  return body.result;
}

export async function assertRollbackGitHub(env, fetchImpl) {
  if (
    env.WORKER_DEPLOY_ENABLED !== "true" ||
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY !== REPO ||
    !env.GITHUB_TOKEN
  ) fail("ROLLBACK_REQUIRES_PRODUCTION_DISPATCH");
  const response = await fetchImpl(`https://api.github.com/repos/${REPO}/environments/production`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/json" },
  });
  if (!response.ok) fail("READ_ONLY_PREFLIGHT_HTTP_ERROR");
  assertProductionEnvironment(await response.json());
}

export function selectRollbackTarget(deployments, explicitVersionId = "") {
  if (!Array.isArray(deployments) || !deployments.length) fail("NO_LIVE_DEPLOYMENTS");
  const active = deployments[0];
  const activeId = active?.versions?.length === 1 && active.versions[0].percentage === 100 ? active.versions[0].version_id : "";
  if (!UUID.test(activeId)) fail("AMBIGUOUS_LIVE_VERSION");
  const want = String(explicitVersionId ?? "").trim();
  if (want) {
    if (!UUID.test(want)) fail("INVALID_ROLLBACK_VERSION_ID");
    if (want === activeId) fail("ROLLBACK_ALREADY_ACTIVE");
    return { activeId, targetId: want };
  }
  for (const dep of deployments.slice(1)) {
    const id = dep?.versions?.length === 1 && dep.versions[0].percentage === 100 ? dep.versions[0].version_id : "";
    if (UUID.test(id) && id !== activeId) return { activeId, targetId: id };
  }
  fail("NO_PRIOR_VERSION_AVAILABLE");
}

export function rollbackArgs(versionId, reason = "Emergency production rollback") {
  if (!UUID.test(String(versionId ?? ""))) fail("INVALID_ROLLBACK_VERSION_ID");
  const msg = String(reason ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 120) || "Emergency production rollback";
  return ["node_modules/wrangler/bin/wrangler.js", "rollback", versionId, "--name", WORKER, "--yes", "--message", msg];
}

export async function runRollback({ dryRun = false, env = process.env, fetchImpl = fetch, run = spawnSync, root = process.cwd() } = {}) {
  const expected = expectedPolicy(env);
  const switches = expectedSwitches(env);
  if (!env.CLOUDFLARE_API_TOKEN) fail("MISSING_CLOUDFLARE_API_TOKEN");
  if (!dryRun) await assertRollbackGitHub(env, fetchImpl);
  const depData = await cfGet("/deployments", env.CLOUDFLARE_API_TOKEN, fetchImpl);
  const { activeId, targetId } = selectRollbackTarget(depData.deployments, env.ROLLBACK_VERSION_ID || "");
  const targetVersion = await cfGet(`/versions/${targetId}`, env.CLOUDFLARE_API_TOKEN, fetchImpl);
  if (targetVersion.id !== targetId) fail("ROLLBACK_VERSION_MISMATCH");
  // Refuse to roll back to any version that does not carry exact current production escrow bindings & secrets.
  assertBindings(targetVersion.resources?.bindings, expected);
  assertSwitches(targetVersion.resources?.bindings, switches);
  const args = rollbackArgs(targetId, env.ROLLBACK_REASON);
  if (dryRun) return { dryRun: true, activeId, targetId, args };

  const childEnv = { ...env, WRANGLER_SEND_METRICS: "false" };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("POA_ESCROW_") || ["GITHUB_TOKEN", "WRANGLER_ENV"].includes(key)) delete childEnv[key];
  }
  const result = run(process.execPath, args, { cwd: root, env: childEnv, stdio: "inherit" });
  if (result.error || result.status !== 0) fail("WRANGLER_ROLLBACK_FAILED");

  for (let attempt = 1; ; attempt++) {
    try {
      await liveSnapshot(expected, env.CLOUDFLARE_API_TOKEN, fetchImpl, { switches });
      break;
    } catch (e) {
      if (attempt >= 6) throw e;
      await new Promise(r => setTimeout(r, env.DEPLOY_POSTCHECK_DELAY_MS === "0" ? 0 : 5000));
    }
  }
  await assertLiveEscrowFresh(env.PUBLIC_EXPLORER_URL || "https://poadomains.link", fetchImpl, env.DEPLOY_POSTCHECK_DELAY_MS === "0" ? 0 : 2000);
  return { dryRun: false, activeId, targetId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--dry-run", "--rollback"].includes(mode)) fail("USE_DRY_RUN_OR_ROLLBACK");
  const out = await runRollback({ dryRun: mode === "--dry-run" });
  console.log(JSON.stringify(out));
}
