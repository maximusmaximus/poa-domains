// Fail-safe change classifier for two-Worker deploys: skips restarting poadomains-registry (0 ms DO restart)
// ONLY when every changed file is strictly edge UI / web-worker / docs and no repin is requested.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const UI_ONLY_PREFIXES = ["reference-web/", "docs/"];
const UI_ONLY_FILES = new Set([
  "cloudflare/web-worker.ts",
  "cloudflare/edge-cache.ts",
  "wrangler.web.jsonc",
  "scripts/web-deploy.mjs",
  ".github/workflows/deploy-web.yml",
  "test/web-worker.test.mjs",
  "README.md",
  "SECURITY.md",
]);

export function isUiOnlyPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  const normalized = filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (UI_ONLY_FILES.has(normalized)) return true;
  return UI_ONLY_PREFIXES.some(prefix => normalized.startsWith(prefix));
}

export function requiresBackendDeploy({ files, env = {} }) {
  if (env.POA_ESCROW_REPIN_ENGINE_SHA256 || env.POA_ESCROW_REPIN_PARAMS_SHA256) return true;
  if (!Array.isArray(files) || files.length === 0) return true;
  return files.some(file => !isUiOnlyPath(file));
}

export function changedFilesInHead({ run = spawnSync, cwd = process.cwd() } = {}) {
  const res = run("git", ["diff", "--name-only", "HEAD~1", "HEAD"], { cwd, encoding: "utf8" });
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
  return res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

export function evaluateDeployChanges({ env = process.env, run = spawnSync, cwd = process.cwd() } = {}) {
  const files = changedFilesInHead({ run, cwd });
  const backendChanged = requiresBackendDeploy({ files: files ?? [], env });
  return { backendChanged, files: files ?? [] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const out = evaluateDeployChanges();
  console.log(JSON.stringify({ event: "deploy-change-classification", ...out }));
  if (process.argv.includes("--github-output") && process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `backend_changed=${out.backendChanged ? "true" : "false"}\n`);
  }
}
