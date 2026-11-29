// Isolated Cloudflare Staging Worker deployment & smoke check (strictly escrow-OFF, zero production bindings/routes/R2).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ACCOUNT, parseConfig } from "./worker-deploy.mjs";

export const STAGING_WORKER = "poadomains-staging";
export const STAGING_HOST = "poadomains-staging.maxinfeld-artshow.workers.dev";
export const STAGING_URL = `https://${STAGING_HOST}`;
const ESCROW_FLAGS = ["POA_ESCROW_ENABLED", "POA_ESCROW_NETWORK_WRITES", "POA_ESCROW_NEW_NAMES", "POA_ESCROW_SUBNAMES"];
const fail = code => { throw Error(code); };

export function validateStagingConfig(config) {
  assert.equal(config.name, STAGING_WORKER);
  assert.equal(config.account_id, ACCOUNT);
  assert.equal(config.main, "cloudflare/worker.ts");
  assert.equal(config.workers_dev, true);
  assert.equal(config.env, undefined);
  assert.equal(config.routes, undefined, "staging must never bind production routes");
  assert.equal(config.r2_buckets, undefined, "staging must never bind production R2 buckets");
  assert.equal(config.triggers, undefined, "staging must never run production backup crons");
  assert.deepEqual(config.durable_objects?.bindings, [{ name: "REGISTRY", class_name: "PoaRegistry" }]);
  assert.deepEqual(config.migrations, [{ tag: "v1-sqlite", new_sqlite_classes: ["PoaRegistry"] }]);
  assert.equal(config.vars?.BACKEND_HOST, STAGING_HOST);
  assert.equal(config.vars?.PUBLIC_EXPLORER_URL, STAGING_URL);
  for (const key of ESCROW_FLAGS) assert.equal(config.vars?.[key], "false", `${key} must stay off in staging`);
  return config;
}

export function stagingWranglerArgs(configPath, dryRun) {
  return [
    "node_modules/wrangler/bin/wrangler.js",
    "deploy",
    "--config",
    configPath,
    "--strict",
    ...(dryRun ? ["--dry-run", "--outdir", "./.deploy-dry-run-staging"] : []),
  ];
}

export async function smokeCheckStaging(baseUrl = STAGING_URL, fetchImpl = fetch, delayMs = 2000, attempts = 6) {
  const origin = String(baseUrl).replace(/\/+$/, "");
  const read = async (path, accept = "application/json") => {
    for (let i = 1; ; i++) {
      try {
        const res = await fetchImpl(`${origin}${path}`, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: { Accept: accept },
        });
        if (res.ok) return res;
        if (i >= attempts) fail(`STAGING_SMOKE_HTTP_${res.status}:${path}`);
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("STAGING_SMOKE_")) throw e;
        if (i >= attempts) fail(`STAGING_SMOKE_UNAVAILABLE:${path}`);
      }
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    }
  };
  const [healthRes, stateRes, capRes, htmlRes] = await Promise.all([
    read("/healthz"),
    read("/v1/state"),
    read("/v1/escrow/capabilities"),
    read("/", "text/html"),
  ]);
  const health = await healthRes.json();
  const state = await stateRes.json();
  const caps = await capRes.json();
  const html = await htmlRes.text();
  if (health?.status !== "ok" || health?.processAlive !== true) fail("STAGING_HEALTH_INVALID");
  if (!state?.stateHash || !state?.state) fail("STAGING_STATE_INVALID");
  if (caps?.enabled !== false) fail("STAGING_ESCROW_MUST_BE_DISABLED");
  if (!/<title>.*PoA/i.test(html)) fail("STAGING_HTML_INVALID");
  return { ok: true, url: origin, sequence: health.sequence ?? null, stateHash: state.stateHash, escrowEnabled: caps.enabled };
}

export async function runStagingDeploy({
  dryRun = true,
  env = process.env,
  fetchImpl = fetch,
  run = spawnSync,
  root = process.cwd(),
}) {
  const configPath = resolve(root, "wrangler.staging.jsonc");
  const config = validateStagingConfig(parseConfig(readFileSync(configPath, "utf8")));
  const childEnv = { ...env, WRANGLER_SEND_METRICS: "false" };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("POA_ESCROW_") || ["GITHUB_TOKEN", "WRANGLER_ENV", "ESCROW_ADMIN_TOKEN", "BACKUP_ADMIN_TOKEN"].includes(key)) {
      delete childEnv[key];
    }
  }
  const execute = isDry => {
    const result = run(process.execPath, stagingWranglerArgs(configPath, isDry), { cwd: root, env: childEnv, stdio: "inherit" });
    if (result.error || result.status !== 0) fail("WRANGLER_STAGING_FAILED");
  };
  execute(true);
  if (dryRun) return { dryRun: true, worker: config.name, url: STAGING_URL };
  if (!childEnv.CLOUDFLARE_API_TOKEN) fail("MISSING_CLOUDFLARE_API_TOKEN");
  execute(false);
  const delayMs = env.STAGING_SMOKE_DELAY_MS === "0" ? 0 : 2000;
  const smoke = await smokeCheckStaging(STAGING_URL, fetchImpl, delayMs);
  console.log(JSON.stringify({ event: "staging-deploy-verified", ...smoke }));
  return { dryRun: false, worker: config.name, ...smoke };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--dry-run", "--deploy"].includes(mode)) fail("USE_DRY_RUN_OR_DEPLOY");
  await runStagingDeploy({ dryRun: mode === "--dry-run" });
}
