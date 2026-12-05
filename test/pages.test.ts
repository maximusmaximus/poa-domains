import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProductionBundle, PUBLIC_FILES, publicArtifactFiles } from "../src/pages-build.js";
import { productionStatus } from "../src/production.js";

test("production Pages allowlist publishes external Worker discovery but no fixture ledger, signer, local API or synthetic settlement", () => {
  const dir = mkdtempSync(join(tmpdir(), "poa-production-pages-test-"));
  try {
    mkdirSync(join(dir, "demo"));
    writeFileSync(join(dir, "demo/state.json"), '{"oldGeneratedFixture":true}');
    buildProductionBundle(dir);
    assert.deepEqual(publicArtifactFiles(dir), [...PUBLIC_FILES].sort());
    assert.equal(existsSync(join(dir, "demo")), false);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, "status.json"), "utf8")),
      productionStatus(),
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, "config.json"), "utf8")),
      {
        mode: "production-only",
        publicApiBase: null,
        statusFile: "./status.json",
      },
    );
    assert.equal(existsSync(join(dir,"network.json")),false);
    assert.equal(JSON.parse(readFileSync(join(dir,".well-known/agent.json"),"utf8")).url,"https://poadomains.link");
    const app = readFileSync(join(dir, "app.js"), "utf8");
    assert.doesNotMatch(
      app,
      /shared\.js|\/v1\/|makeBody|generateKeyPair|fixtureConfig|localhost|127\.0\.0\.1|innerHTML|eval\(/,
    );
    assert.doesNotMatch(
      readFileSync(join(dir, "index.html"), "utf8"),
      /<form|<input|<select|<textarea/,
    );
    const html = readFileSync(join(dir, "index.html"), "utf8");
    assert.match(html, /<title>PoA domains — emoji names and agent tools<\/title>/);
    assert.match(html, /<meta name="description" content="[^"\n]+"/);
    for (const property of ["type", "title", "description", "url", "image"]) assert.match(html, new RegExp(`<meta property="og:${property}" content="[^"\n]+"`));
    assert.match(html, /<link rel="canonical" href="https:\/\/maximusmaximus.github.io\/poa-domains\/"/);
    assert.match(html, /class="hero-cta" href="https:\/\/poadomains.link"/);
    assert.match(html, /<p id="status">Checking…<\/p>/);
    assert.match(html, /<p id="network-status">Checking…<\/p>/);
    assert.match(html, /<button id="refresh" type="button" disabled>/);
    assert.match(html, /<dl id="network-details"><\/dl>/);
    assert.match(html, /<table id="live-tools" class="availability-table">/);
    assert.match(html, /<section id="stats-overview"/);
    assert.match(html, /<section id="features"/);
    assert.match(html, /<section id="how-it-works"/);
    assert.match(html, /<section id="ownership-backups"/);
    assert.match(html, /href="\.\/registry\/"/);
    assert.match(html, /<section id="faq"/);
    const registryHtml = readFileSync(join(dir, "registry/index.html"), "utf8");
    assert.match(registryHtml, /default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'/);
    const statsHtml = readFileSync(join(dir, "stats/index.html"), "utf8");
    assert.match(statsHtml, /default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' https:\/\/poadomains\.link; img-src 'self'; base-uri 'none'; form-action 'none'/);
    assert.doesNotMatch(statsHtml, /<form|<input|<select|<textarea/);
    const statsApp = readFileSync(join(dir, "stats/app.js"), "utf8");
    assert.doesNotMatch(statsApp, /innerHTML|eval\(|generateKeyPair|localhost|127\.0\.0\.1/);
    assert.match(html, /href="\.\/stats\/"/);
    const regManifest = JSON.parse(readFileSync(join(dir, "registry/manifest.json"), "utf8"));
    assert.equal(regManifest.schemaVersion, "poa-domains.public-backup-manifest.v1");
    assert.match(html, /Read-only mirror/);
    assert.doesNotMatch(html, /Native naming is not enabled|Native on-chain|Native registry unavailable/i);
    assert.match(html, /Safety checks can hold payments/);
    assert.doesNotMatch(html, /xero\s*emoji|roadmap|coming\s+soon|future\s+plans/i);
    const footer = /<p class="footer-credit">([\s\S]*?)<\/p>/.exec(html)![1]!.replace(/<[^>]+>/g, "").trim();
    assert.match(html, /href="\.\/terms.html" target="_blank" rel="noopener noreferrer"/);
    for(const file of ["terms.html","terms.css"])assert.equal(readFileSync(join(dir,file),"utf8"),readFileSync(join("reference-web",file),"utf8"));
    assert.equal(footer, "made with ❤️ in SF by Tesselate Army | maxi.grok.me");
    assert.equal(readFileSync(join(dir, "robots.txt"), "utf8"), "User-agent: *\nContent-Signal: search=yes, ai-input=yes, ai-train=no\nAllow: /poa-domains/\nSitemap: https://maximusmaximus.github.io/poa-domains/sitemap.xml\n");
    assert.match(readFileSync(join(dir, "sitemap.xml"), "utf8"), /<loc>https:\/\/maximusmaximus.github.io\/poa-domains\/<\/loc>/);
    assert.doesNotMatch(app, /timeZone:\s*["']/);
    writeFileSync(join(dir, "unexpected.txt"), "not-a-generated-file");
    assert.throws(
      () => buildProductionBundle(dir),
      /UNEXPECTED_BUILD_ARTIFACT/,
    );
    assert.equal(existsSync(join(dir, "unexpected.txt")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("Pages explicit incident recovery matches every unchanged strict-reader incident code", () => {
  const codes = (file: string, name: string) => {
    const body = new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(readFileSync(file, "utf8"))![1]!;
    return [...body.matchAll(/["']([A-Z_]+)["']/g)].map(match => match[1]).sort();
  };
  assert.deepEqual(codes("web/app.js", "INCIDENT_CODES"), codes("web/live-network.js", "INCIDENTS"));
  const app = readFileSync("web/app.js", "utf8");
  assert.match(app, /if \(refreshFlight\) return refreshFlight;\s*if \(userRequested && readerNeedsRestart\)/);
  assert.match(app, /addEventListener\("click", \(\) => refresh\(true\)\)/);
});


test("Pages deployment archive retains exactly the tested public discovery files, never hidden private files or links", () => {
  const dir=mkdtempSync(join(tmpdir(),"poa-production-pages-test-"));
  const work=mkdtempSync(join(tmpdir(),"poa-pages-archive-"));
  try {
    buildProductionBundle(dir);const archive=join(work,"artifact.tar");
    execFileSync(process.execPath,["scripts/pages-archive.mjs",dir,archive]);
    const entries=execFileSync("tar",["--list","--file",archive],{encoding:"utf8"}).trim().split("\n").sort();
    assert.ok(entries.every(file=>file.startsWith("./")&&!file.includes("..")),"PAGES_TAR_RELATIVE_PREFIX");
    // Inspect physical headers: tar --list silently hides POSIX x/PAX records.
    const bytes=readFileSync(archive),regular:string[]=[],directories:string[]=[];
    for(let offset=0;offset+512<=bytes.length;){
      const header=bytes.subarray(offset,offset+512);if(header.every(n=>n===0))break;
      const type=String.fromCharCode(header[156]!),name=header.subarray(0,100).toString().split("\0")[0]!;
      assert.ok(["0","5"].includes(type),"PAGES_PHYSICAL_TAR_TYPE "+type);
      (type==="0"?regular:directories).push(name);
      const size=parseInt(header.subarray(124,136).toString().replace(/\0/g,"").trim()||"0",8);
      offset+=512+Math.ceil(size/512)*512;
    }
    assert.deepEqual(regular.sort(),[...PUBLIC_FILES].map(file=>"./"+file).sort());
    assert.deepEqual(directories.sort(),["./","./.well-known/","./.well-known/agent-skills/","./.well-known/mcp/","./registry/","./schemas/","./stats/"].sort());
    for(const file of [".well-known/agent.json",".nojekyll"])assert.equal(execFileSync("tar",["--extract","--to-stdout","--file",archive,"--","./"+file],{encoding:"utf8"}),readFileSync(join(dir,file),"utf8"));
    mkdirSync(join(dir,"demo"));
    assert.throws(()=>execFileSync(process.execPath,["scripts/pages-archive.mjs",dir,join(work,"empty-private.tar")],{stdio:"pipe"}));
    assert.equal(existsSync(join(work,"empty-private.tar")),false);rmSync(join(dir,"demo"),{recursive:true});
    writeFileSync(join(dir,".private-note"),"not public");
    assert.throws(()=>execFileSync(process.execPath,["scripts/pages-archive.mjs",dir,join(work,"bad.tar")],{stdio:"pipe"}));
    assert.equal(existsSync(join(work,"bad.tar")),false);
    unlinkSync(join(dir,".private-note"));unlinkSync(join(dir,"index.html"));symlinkSync(join(dir,"app.js"),join(dir,"index.html"));
    assert.throws(()=>execFileSync(process.execPath,["scripts/pages-archive.mjs",dir,join(work,"linked.tar")],{stdio:"pipe"}));
    assert.equal(existsSync(join(work,"linked.tar")),false);
    const workflow=readFileSync(".github/workflows/pages.yml","utf8");
    assert.match(workflow,/node scripts\/pages-archive.mjs _site/);assert.match(workflow,/name: github-pages/);
    assert.doesNotMatch(workflow,/uses: actions\/upload-pages-artifact@/);
  } finally {rmSync(dir,{recursive:true,force:true});rmSync(work,{recursive:true,force:true});}
});
