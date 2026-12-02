// CI-only preparation: existing test sources are unchanged. The same escrow
// unit/public/fixture bundles are built once with source maps for V8 reporting.
import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
const output = resolve("dist/escrow-tests");
mkdirSync(output, { recursive: true });
for (const [source, name] of [["escrow.test.ts", "unit.mjs"], ["escrow-public.test.ts", "public.mjs"], ["escrow-runtime-fixture.ts", "fixture.mjs"]])
  await build({ entryPoints: [resolve("cloudflare/test", source)], bundle: true,
    platform: "node", format: "esm", sourcemap: "inline",
    alias: { "#poa-unicode-data": resolve("cloudflare/unicode-data.ts") }, outfile: resolve(output, name) });

// Search telemetry's real handler is covered in Node as well as local workerd/R2 integration.
await build({entryPoints:[resolve("cloudflare/search-log.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},outfile:resolve("dist/search-log.mjs")});

await build({entryPoints:[resolve("cloudflare/public-registry-view.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},outfile:resolve("dist/public-registry-view.mjs")});

await build({entryPoints:[resolve("cloudflare/treasury.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",outfile:resolve("dist/treasury.mjs")});

await build({entryPoints:[resolve("cloudflare/feedback.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",outfile:resolve("dist/feedback.mjs")});

await build({entryPoints:[resolve("cloudflare/terms.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",outfile:resolve("dist/terms.mjs")});

await build({entryPoints:[resolve("cloudflare/profiles-storage.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",outfile:resolve("dist/profiles-storage.mjs")});

await build({entryPoints:[resolve("cloudflare/agent-readiness-http.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},loader:{".txt":"text"},outfile:resolve("dist/agent-readiness-http.mjs")});

await build({entryPoints:[resolve("cloudflare/og-http.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},loader:{".txt":"text"},outfile:resolve("dist/og-http.mjs")});

await build({entryPoints:[resolve("cloudflare/web-worker.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},loader:{".txt":"text"},outfile:resolve("dist/web-worker.mjs")});

await build({entryPoints:[resolve("cloudflare/escrow-titles.ts")],bundle:true,platform:"node",format:"esm",sourcemap:"inline",alias:{"#poa-unicode-data":resolve("cloudflare/unicode-data.ts")},outfile:resolve("dist/escrow-titles.mjs")});
