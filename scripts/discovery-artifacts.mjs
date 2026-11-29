import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { discoveryDocuments } from "../dist/src/discovery.js";
import { pagesMirrorAgentReadinessDocuments } from "../dist/src/agent-readiness.js";
const targets = [];
for (const [path, { text }] of Object.entries(discoveryDocuments()))
  for (const root of ["reference-web", "docs/discovery"]) targets.push([root + path, text]);
// Read-only GitHub Pages mirror copies (absolute Worker URLs; Pages serves no API).
for (const [path, { text }] of Object.entries(pagesMirrorAgentReadinessDocuments()))
  targets.push(["web" + path, text]);
for (const [name, text] of targets) {
  if (process.argv.includes("--write")) {
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, text);
  } else if (readFileSync(name, "utf8") !== text)
    throw Error("Discovery drift: " + name);
}
console.log("Discovery artifacts match shared MCP/REST schemas");
