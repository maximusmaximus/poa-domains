// Stateless Edge UI Worker (poadomains-web) deployment & live verification.
// Zero Durable Objects, zero secrets, zero escrow policy vars; proxies /v1/*, /mcp, /healthz over REGISTRY_API Service Binding.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ACCOUNT, WORKER, REPO, parseConfig, assertGitHub, assertProductionEnvironment } from "./worker-deploy.mjs";

export const WEB_WORKER = "poadomains-web";
export const WEB_HOST = "poadomains-web.maxinfeld-artshow.workers.dev";
export const WEB_URL = `https://${WEB_HOST}`;
const REQUIRED_WORKER_FIRST = ["/", "/terms", "/robots.txt", "/sitemap.xml", "/auth.md", "/healthz", "/v1/*", "/d/*", "/p/*", "/og/*", "/mcp", "/.well-known/*", "/llms.txt"];
const fail = code => { throw Error(code); };

export function validateWebConfig(config) {
  assert.equal(config.name, WEB_WORKER);
  assert.equal(config.account_id, ACCOUNT);
  assert.equal(config.main, "cloudflare/web-worker.ts");
  assert.equal(config.workers_dev, true);
  assert.equal(config.env, undefined);
  assert.equal(config.durable_objects, undefined, "edge UI worker must stay stateless");
  assert.equal(config.migrations, undefined);
  assert.equal(config.r2_buckets, undefined);
  assert.equal(config.triggers, undefined);
  assert.deepEqual(config.services, [{ binding: "REGISTRY_API", service: WORKER }]);
  assert.equal(config.assets?.directory, "./reference-web");
  assert.equal(config.assets?.binding, "ASSETS");
  for (const path of REQUIRED_WORKER_FIRST) assert.ok(config.assets?.run_worker_first?.includes(path), `missing run_worker_first: ${path}`);
  assert.equal(config.vars?.PUBLIC_EXPLORER_URL, "https://poadomains.link");
  assert.equal(config.vars?.BACKEND_HOST, "poadomains-registry.maxinfeld-artshow.workers.dev");
  assert.equal(config.vars?.WEB_HOST, WEB_HOST);
  assert.ok(Object.keys(config.vars ?? {}).every(k => !k.startsWith("POA_ESCROW_")), "edge UI worker must hold zero escrow vars");
  if (config.routes !== undefined) {
    assert.deepEqual(config.routes, [{ pattern: "poadomains.link", custom_domain: true }]);
  }
  return config;
}

export function webWranglerArgs(configPath, dryRun) {
  return [
    "node_modules/wrangler/bin/wrangler.js",
    "deploy",
    "--config",
    configPath,
    "--strict",
    ...(dryRun ? ["--dry-run", "--outdir", "./.deploy-dry-run-web"] : []),
  ];
}

export async function assertWebGitHub(env, fetchImpl) {
  if (env.GITHUB_EVENT_NAME === "workflow_run") {
    await assertGitHub(env, fetchImpl);
    return;
  }
  if (env.WORKER_DEPLOY_ENABLED !== "true" || env.GITHUB_ACTIONS !== "true" ||
      env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_REPOSITORY !== REPO ||
      env.GITHUB_REF !== "refs/heads/main" || !env.GITHUB_TOKEN) {
    fail("WEB_DEPLOY_REQUIRES_PRODUCTION_MAIN");
  }
  const response = await fetchImpl(`https://api.github.com/repos/${REPO}/environments/production`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/json" },
  });
  if (!response.ok) fail("READ_ONLY_PREFLIGHT_HTTP_ERROR");
  assertProductionEnvironment(await response.json());
}

export async function smokeCheckWeb(baseUrl = WEB_URL, fetchImpl = fetch, delayMs = 2000, attempts = 8) {
  const origin = String(baseUrl).replace(/\/+$/, "");
  const readOnce = async (path, accept = "application/json") => {
    let res;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { Accept: accept },
      });
    } catch {
      fail(`WEB_SMOKE_UNAVAILABLE:${path}`);
    }
    if (!res.ok) fail(`WEB_SMOKE_HTTP_${res.status}:${path}`);
    return res;
  };
  for (let i = 1; ; i++) {
    try {
      const [htmlRes, termsRes, deepRes, robotsRes, llmsRes, healthRes, stateRes, capRes] = await Promise.all([
        readOnce("/", "text/html"),
        readOnce("/terms", "text/html"),
        readOnce("/d/maxi", "text/html"),
        readOnce("/robots.txt", "text/plain"),
        readOnce("/llms.txt", "text/plain"),
        readOnce("/healthz"),
        readOnce("/v1/state"),
        readOnce("/v1/escrow/capabilities"),
      ]);
      const [html, terms, deep, robots, llms, health, state, caps] = await Promise.all([
        htmlRes.text(),
        termsRes.text(),
        deepRes.text(),
        robotsRes.text(),
        llmsRes.text(),
        healthRes.json(),
        stateRes.json(),
        capRes.json(),
      ]);
      if (!/<title>.*PoA/i.test(html) || !/<title>.*PoA/i.test(deep)) fail("WEB_HTML_INVALID");
      if (!terms.includes("PoA") || !robots.includes("User-agent") || !llms.includes("poadomains")) fail("WEB_DISCOVERY_INVALID");
      if (health?.status !== "ok" || health?.processAlive !== true) fail("WEB_HEALTH_INVALID");
      if (!state?.stateHash || !state?.state) fail("WEB_STATE_INVALID");
      if (caps?.freshness?.code === "ESCROW_PROTOCOL_CHANGED") fail("ESCROW_PROTOCOL_CHANGED");
      return {
        ok: true,
        url: origin,
        sequence: health.sequence ?? null,
        escrowEnabled: Boolean(caps?.enabled),
        styleTag: html.match(/\/style\.css\?v=[0-9a-f]+/)?.[0] ?? null,
      };
    } catch (error) {
      if (error instanceof Error && error.message === "ESCROW_PROTOCOL_CHANGED") throw error;
      if (i >= attempts) throw error;
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    }
  }
}

export async function runWebDeploy({
  dryRun = true,
  env = process.env,
  fetchImpl = fetch,
  run = spawnSync,
  root = process.cwd(),
}) {
  const configPath = resolve(root, "wrangler.web.jsonc");
  const config = validateWebConfig(parseConfig(readFileSync(configPath, "utf8")));
  if (!dryRun) {
    if (!env.CLOUDFLARE_API_TOKEN) fail("MISSING_CLOUDFLARE_API_TOKEN");
    await assertWebGitHub(env, fetchImpl);
  }
  const childEnv = { ...env, WRANGLER_SEND_METRICS: "false" };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith("POA_ESCROW_") || ["GITHUB_TOKEN", "WRANGLER_ENV", "ESCROW_ADMIN_TOKEN", "BACKUP_ADMIN_TOKEN"].includes(key)) {
      delete childEnv[key];
    }
  }
  const execute = isDry => {
    const result = run(process.execPath, webWranglerArgs(configPath, isDry), { cwd: root, env: childEnv, stdio: "inherit" });
    if (result.error || result.status !== 0) fail("WRANGLER_WEB_FAILED");
  };
  execute(true);
  if (dryRun) return { dryRun: true, worker: config.name, url: WEB_URL };
  execute(false);
  const delayMs = env.DEPLOY_POSTCHECK_DELAY_MS === "0" ? 0 : 2000;
  const targets = [WEB_URL];
  if (config.routes?.some(r => r.pattern === "poadomains.link")) targets.push("https://poadomains.link");
  const checks = [];
  for (const url of targets) {
    const check = await smokeCheckWeb(url, fetchImpl, delayMs);
    checks.push(check);
    console.log(JSON.stringify({ event: "web-deploy-verified", ...check }));
  }
  return { dryRun: false, worker: config.name, checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--dry-run", "--deploy"].includes(mode)) fail("USE_DRY_RUN_OR_DEPLOY");
  await runWebDeploy({ dryRun: mode === "--dry-run" });
}
