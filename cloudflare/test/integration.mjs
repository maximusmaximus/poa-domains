import { UI_SECURITY, DOMAIN_FONT_FILE, IMMUTABLE_FONT_CACHE } from "../../dist/src/ui-policy.js";
// End-to-end tests against real local workerd + SQLite, including a full CLI restart.
// Private signing keys stay in this process's memory and are never written or logged.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, chmodSync, openSync, closeSync, writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateKeyPairSync, randomBytes, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { nativePrincipal, signBody, intentId } from "../../dist/src/auth.js";
import { prepare, buildMetadataWitness } from "../../dist/src/interface.js";
import { browserSmoke } from "./browser.mjs";
import { EMOJI17_NORMALIZATION_HASH } from "../../dist/src/names.js";
import { signTermsAgreement, TERMS_VERSION, TERMS_HASH } from "../../dist/src/terms.js";

const root = resolve(import.meta.dirname, "../..");
const ev = resolve(root, process.env.CF_TEST_EVIDENCE ?? "cloudflare/test/evidence"); mkdirSync(ev, { recursive: true });
const port = Number(process.env.CF_TEST_PORT ?? 18879), base = `http://127.0.0.1:${port}`;
const persist = process.env.CF_TEST_PERSIST ?? "./.local-cf-state";
const results = []; let server;
function check(name, fn) { try { fn(); results.push({ name, pass: true }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, pass: false, error: e.message }); throw e; } }
const save = (name, value) => writeFileSync(resolve(ev, name), JSON.stringify(value, null, 2) + "\n");
async function api(path, init) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(15000), redirect: "error", ...init });
  const body = await response.json(); return { status: response.status, body, headers: response.headers };
}
const post = packet => api("/v1/intents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(packet) });
async function start(label) {
  mkdirSync(resolve(root,persist), {recursive:true,mode:0o700}); chmodSync(resolve(root,persist),0o700);
  const log = openSync(resolve(ev, `${label}.log`), "w", 0o600);
  server = spawn(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--local-upstream", "poadomains.link", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", persist],
    { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, detached: true, stdio: ["ignore", log, log] });
  closeSync(log);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw Error(`Wrangler exited ${server.exitCode}; inspect ${label}.log`);
    try { const h = await api("/healthz"); if (h.status === 200) return h.body; }
    catch { /* Bounded GET-only readiness probe, never retries a write. */ }
    await delay(100);
  }
  throw Error(`Wrangler readiness failed; inspect ${label}.log`);
}
async function stop() {
  if (!server) return;
  const child = server; server = undefined;
  if (child.exitCode !== null) return;
  const finished = once(child, "exit"); process.kill(-child.pid, "SIGTERM");
  let timer;
  try { await Promise.race([finished, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Wrangler stop timeout")), 10000); })]); }
  catch (e) { try { process.kill(-child.pid, "SIGKILL"); } catch {} throw e; }
  finally { clearTimeout(timer); }
}
try {
  const first = await start("startup"); save("healthz-initial.json", first);
  if(process.env.CF_EXPECT_FRESH)check("fresh atomic bootstrap has exactly 15 seed commits",()=>assert.equal(first.sequence,15));
  check("healthz", () => { assert.equal(first.status, "ok"); assert.equal(first.processAlive, true); assert.equal(first.chainId, "poa-mainnet-1"); assert.equal(first.revision, "poa-mainnet-v1"); assert.equal(first.durability, "durable-object-sqlite"); });
  const escrowOff = await api("/v1/admin/escrow?POA_ESCROW_ENABLED=true", { method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"tick"}' });
  check("escrow defaults off and cannot be enabled by caller input", () => { assert.equal(escrowOff.status,404); assert.equal(escrowOff.body.code,"NOT_FOUND"); });
  const cap = (await api("/v1/capabilities")).body; save("capabilities.json", cap);
  check("capabilities", () => {
    assert.equal(cap.emojiAliases, 5216); assert.equal(cap.reservedCount, 655);
    assert.equal(cap.assets.POA.premiumReserve, "100000"); assert.equal(cap.assets.POA.standardReserve, "1000");
    assert.equal(cap.newAccountRegistryUnits, "10000000"); assert.equal(cap.onboardingGrantPoa, "10000000"); assert.equal(cap.publicExplorerUrl, "https://poadomains.link");
    assert.equal(cap.githubMirrorUrl, "https://maximusmaximus.github.io/poa-domains/"); assert.equal(cap.chainId, "poa-mainnet-1");
    assert.equal(cap.revision, "poa-mainnet-v1"); assert.equal(cap.normalizationHash, EMOJI17_NORMALIZATION_HASH);
    assert.equal(Object.keys(cap.actions).length, 19); assert.equal(cap.durability, "durable-object-sqlite");
    assert.equal(cap.mode, "poa-domains-registry"); assert.equal(cap.livePoA, false);
  });
  const font = await fetch(base + "/XeroEmoji-COLRv1.woff2"), fontBytes = new Uint8Array(await font.arrayBuffer());
  check("font MIME and exact font bytes", () => { assert.equal(font.status, 200); assert.equal(font.headers.get("content-type"), "font/woff2"); assert.equal(createHash("sha256").update(fontBytes).digest("hex"), createHash("sha256").update(readFileSync(resolve(root,"reference-web/XeroEmoji-COLRv1.woff2"))).digest("hex")); });
  const hashedFont = await fetch(base + "/" + DOMAIN_FONT_FILE);
  check("content-hashed font is immutable with unchanged bytes", () => { assert.equal(hashedFont.status,200); assert.equal(hashedFont.headers.get("cache-control"),IMMUTABLE_FONT_CACHE); });
  assert.equal(createHash("sha256").update(new Uint8Array(await hashedFont.arrayBuffer())).digest("hex"), createHash("sha256").update(fontBytes).digest("hex"));
  const home = await fetch(base + "/"), html = await home.text();
  check("real asset-first HTML has strict browser headers, RFC 8288 Link header, Vary: Accept, and no wildcard CORS", () => {
    for(const [key,value] of Object.entries(UI_SECURITY)) assert.equal(home.headers.get(key),value,key);
    assert.equal(home.headers.get("access-control-allow-origin"),null);
    assert.match(home.headers.get("link") ?? "", /rel="api-catalog"/);
    assert.equal(home.headers.get("vary"), "Accept");
  });
  const robotsRes = await fetch(base + "/robots.txt"), robotsText = await robotsRes.text();
  check("robots.txt advertises Content-Signal and sitemap", () => {
    assert.equal(robotsRes.status, 200);
    assert.match(robotsText, /Content-Signal: search=yes, ai-input=yes, ai-train=no/);
    assert.match(robotsText, /Sitemap: https:\/\/poadomains\.link\/sitemap\.xml/);
  });
  const sitemapRes = await fetch(base + "/sitemap.xml"), sitemapXml = await sitemapRes.text();
  check("dynamic sitemap.xml lists core URLs and public domains", () => {
    assert.equal(sitemapRes.status, 200);
    assert.match(sitemapRes.headers.get("content-type") ?? "", /application\/xml/);
    assert.ok(sitemapXml.includes("<loc>https://poadomains.link/</loc>"));
    assert.ok(sitemapXml.includes("<loc>https://poadomains.link/d/nexus</loc>"));
  });
  const mdHome = await fetch(base + "/", { headers: { accept: "text/markdown, text/html;q=0.9" } }), mdHomeText = await mdHome.text();
  const mdDomain = await fetch(base + "/d/nexus", { headers: { accept: "text/markdown" } }), mdDomainText = await mdDomain.text();
  check("Accept: text/markdown negotiation serves Markdown with x-markdown-tokens on / and /d/<name>", () => {
    assert.equal(mdHome.status, 200);
    assert.match(mdHome.headers.get("content-type") ?? "", /text\/markdown/);
    assert.equal(mdHome.headers.get("vary"), "Accept");
    assert.ok(Number(mdHome.headers.get("x-markdown-tokens")) > 0);
    assert.match(mdHomeText, /^# PoA Domains/m);
    assert.equal(mdDomain.status, 200);
    assert.match(mdDomain.headers.get("content-type") ?? "", /text\/markdown/);
    assert.match(mdDomainText, /^# nexus — PoA Domain/m);
  });
  check("home UI ids, ideas strip, footer links and reference disclosure", () => {
    assert.equal(home.status, 200);
    for (const id of ["searchInput","searchBtn","cartList","cartPrompt","copyCartPrompt","stats","names","auctions","offers","history","balances","handoff"]) assert.ok(html.includes(`id="${id}"`), id);
    for (const link of ["https://maximusmaximus.github.io/poa-domains/","github.com/maximusmaximus/poa-domains","/d/maxi"]) assert.ok(html.slice(html.indexOf('id="siteFooter"')).includes(link), link);
    assert.ok(!html.includes("resource-nav"), "top link chips removed");
    assert.match(html, /href="\/style\.css\?v=[0-9a-f]{12}"/); assert.match(html, /src="\/app\.js\?v=[0-9a-f]{12}"/);
    assert.match(home.headers.get("cache-control") ?? "", /no-cache/);
    assert.equal(/xero[\s-]?emoji/i.test(html.replace(/<style[\s\S]*?<\/style>/gi,"")), false, "no visible xero emoji phrasing");
    assert.ok(!html.includes("view-tabs"), "duplicate view-tabs removed");
    assert.ok(html.includes('id="networkStatusBar"'));
    assert.ok(html.includes('id="siteFooter"'));
    assert.match(html, /poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U/);
    assert.ok(html.includes('id="ideasStrip"')); assert.ok(!html.includes("quick-pills"));
    assert.match(html, /Loading registry data/i);
    assert.ok(!html.includes("cartSigner"), "cart signer field removed");
    assert.ok(!/local-committed-only/i.test(html), "no local-committed-only in HTML");
    for (const id of ["siteTitle","liveTicker","floatingCartBtn","floatingCartPanel","copyCheckoutBtn","auctionsSection","marketSection","sectionTabs","domainMain","networkStatusBar","siteFooter"]) assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(home.headers.get("content-security-policy")); assert.equal(home.headers.get("x-content-type-options"),"nosniff");
  });
  const net = await api("/v1/network-status"); save("network-status.json", net.body);
  check("network-status endpoint shape", () => {
    assert.equal(net.status, 200);
    assert.ok(["checking","online","degraded","down"].includes(net.body.level), net.body.level);
    assert.equal(typeof net.body.hold, "boolean");
    assert.equal(net.body.livePoA, false);
    assert.equal(net.body.chainId, "poa-mainnet-1");
    assert.ok(typeof net.body.message === "string" && net.body.message.length > 0);
  });
  const treas = await api("/v1/treasury");
  check("treasury endpoint shape", () => {
    assert.equal(treas.status, 200);
    assert.equal(treas.body.poascanHomeUrl, "https://poascan.io/");
    assert.equal(treas.body.treasury?.address, first.principals.treasury);
    assert.equal(treas.body.treasury?.poascanUrl, `https://poascan.io/address/${first.principals.treasury}`);
    assert.equal(typeof treas.body.checkedAt, "number");
  });
  const domainPage = await fetch(base + "/d/nexus"); const domainHtml = await domainPage.text();
  check("SPA domain page serves HTML shell", () => { assert.equal(domainPage.status, 200); assert.ok(domainHtml.includes('id="domainMain"')); assert.ok(domainHtml.includes('id="siteTitle"')); });
    for (const asset of ["/app.js","/shared.js","/style.css","/config.json","/icon.svg"]) { const status=(await fetch(base+asset)).status; check(`asset ${asset}`,()=>assert.equal(status,200)); }
  // --local-upstream makes request.url use the production Host inside LOCAL workerd.
  // Merely sending a Host header is insufficient: the dev proxy rewrites it.
  for (const path of ["/d/nexus", `/p/${encodeURIComponent(first.principals.treasury)}`]) {
    const response = await fetch(base + path, { redirect: "manual" });
    const shell = await response.text();
    check(`production host deep link ${path}`, () => {
      assert.equal(response.status, 200); assert.equal(response.headers.get("location"), null);
      assert.ok(shell.includes('id="domainMain"')); assert.ok(shell.includes('id="siteTitle"'));
      assert.match(response.headers.get("cache-control"), /no-store/);
    });
  }
  for (const path of ["/d/fuck.aii", "/p/test-principal"]) {
    const response = await fetch(base + path, { redirect: "manual" });
    const shell = await response.text();
    check(`nonexistent deep link ${path} returns 404 SPA shell with no OG/X tags`, () => {
      assert.equal(response.status, 404); assert.equal(response.headers.get("location"), null);
      assert.ok(shell.includes('id="domainMain"')); assert.ok(shell.includes('id="siteTitle"'));
      assert.match(shell, /<meta name="robots" content="noindex, nofollow" \/>/);
      assert.doesNotMatch(shell, /property="og:|name="twitter:/);
    });
  }
  const productionHost = await api("/v1/capabilities");
  check("production host capabilities retain non-native registry disclosure", () => {
    assert.equal(productionHost.status, 200); assert.equal(productionHost.body.livePoA, false);
    assert.equal(productionHost.body.publicExplorerUrl, "https://poadomains.link");
  });
  const initial = (await api("/v1/state")).body; save("state-initial.json", initial);
  const act1 = await api("/v1/activity?limit=10");
  const act2 = await api("/v1/activity?limit=10");
  const actHead = await fetch(base + "/v1/activity", { method: "HEAD" });
  check("in-DO /v1/activity serves merged feed cleanly on cold and cached reads plus HEAD", () => {
    assert.equal(act1.status, 200);
    assert.equal(act1.body.schema, "poa-domains.activity.v1");
    assert.ok(Array.isArray(act1.body.items) && act1.body.items.length > 0 && act1.body.items.length <= 10);
    assert.equal(act2.status, 200);
    assert.equal(act2.body.sequence, act1.body.sequence);
    assert.equal(actHead.status, 200);
  });
  check("seeded showcase domains, auctions, standing child offer, resale and records", () => {
    const s = initial.state;
    for (const name of ["👩‍🦰","🫪.👩‍🦰","nexus"]) assert.ok(s.names[name]?.activeId,name);
    for (const [name,reserve] of [["🌐","100000"],["🚀🚀","1000"]]) assert.ok(Object.values(s.auctions).some(a=>a.name===name&&a.reserve===reserve&&a.status==="live"),name);
    assert.ok(Object.values(s.offers).some(o=>o.kind==="child" && o.parentId===s.names.nexus.activeId&&o.labels===null&&!o.cancelled&&o.uses<o.maxUses));
    assert.ok(Object.values(s.offers).some(o=>o.kind==="resale"&&o.parentId===s.names["🫪.👩‍🦰"].activeId&&!o.cancelled));
    assert.ok(s.deeds[s.names.nexus.activeId].records.length>=2); assert.ok(s.sequence>=15); assert.equal(initial.durability,"durable-object-sqlite");
  });
  const browserResult=await browserSmoke(base,ev); save("browser-result.json",browserResult);
  check("rendered browser: search/cart, 18-action handoff, idea strip, no errors/writes",()=>assert.equal(browserResult.actionOptions,18));
  const { privateKey } = generateKeyPairSync("ed25519"), signer = nativePrincipal(privateKey);
  const suffix = randomBytes(6).toString("hex"), now = Math.floor(Date.now()/1000);
  const unsigned = (name, requestId, nonce) => prepare({signer,coSigners:[],requestId,nonce,notBefore:0,deadline:now+3600,maxTotal:"1000",maxNetworkFee:"0",action:"announceAuction",params:{name,asset:"POA",reserve:"1000",openAt:now+60,expectedDeedId:null,expectedVersion:0,metadata:buildMetadataWitness(name)}},cap);
  const packet = signBody(unsigned(`cf${suffix}`,`cf${suffix}`,0),[privateKey]);
  const receipt = await post(packet); save("signed-receipt.json",receipt.body);
  check("signed write intent round-trip and starter grant", () => { assert.equal(receipt.status,200); assert.equal(receipt.body.status,"succeeded"); assert.equal(receipt.body.accepted,true); assert.equal(receipt.body.intentId,intentId(packet.body)); assert.equal(receipt.body.sequence,initial.state.sequence+1); assert.equal(receipt.body.durability,"durable-object-sqlite"); });
  const newNonce=(await api(`/v1/nonce?signer=${signer}`)).body.nonce, newBalance=(await api("/v1/state")).body.state.balances[signer].POA;
  check("new signer nonce and onboarding balance", () => {assert.equal(newNonce,1);assert.equal(newBalance,"10000000");});
  const replay = await post(packet);
  check("exact idempotent retry returns same receipt", () => assert.deepEqual(replay.body,receipt.body));
  const receiptRead = await api(`/v1/receipts/${receipt.body.intentId}`);
  check("receipt lookup", () => { assert.equal(receiptRead.status,200); assert.equal(receiptRead.body.intentId,receipt.body.intentId); });
  const bad = structuredClone(packet); bad.body.params.name="tampered";
  const invalid = await post(bad);
  check("tampered signature rejected without mutation", () => { assert.equal(invalid.status,400); assert.equal(invalid.body.code,"SIGNATURE"); });
  const collision = signBody(unsigned(`collision${suffix}`, packet.body.requestId,0),[privateKey]);
  const conflict = await post(collision);
  check("idempotency conflict rejected", () => { assert.equal(conflict.status,400); assert.equal(conflict.body.code,"IDEMPOTENCY_CONFLICT"); });
  const packets = ["one","two"].map(v=>signBody(unsigned(`cf${v}${suffix}`,`cf${v}${suffix}`,1),[privateKey]));
  const concurrent = await Promise.all(packets.map(post));
  check("concurrent same-nonce writes have one winner", () => { assert.equal(concurrent.filter(v=>v.status===200&&v.body.status==="succeeded").length,1); assert.equal(concurrent.filter(v=>v.status===400&&v.body.code==="NONCE").length,1); });
  const rejectBody = prepare({signer,coSigners:[],requestId:`reject-${suffix}`,nonce:2,notBefore:0,deadline:now+3600,maxTotal:"0",maxNetworkFee:"0",action:"cancelAuction",params:{auctionId:receipt.body.result.auctionId,expectedVersion:1}},cap);
  const rejected = await post(signBody(rejectBody,[privateKey]));
  check("signed business rejection persists bookkeeping", () => { assert.equal(rejected.status,200); assert.equal(rejected.body.status,"rejected"); assert.equal(rejected.body.code,"NOT_SELLER"); });
  for (const [name,headers,status,code] of [
    ["browser Origin blocked",{"content-type":"application/json",origin:"https://poadomains.link"},400,"BROWSER_WRITES_DISABLED"],
    ["browser fetch metadata blocked",{"content-type":"application/json","sec-fetch-site":"same-origin"},400,"BROWSER_WRITES_DISABLED"],
    ["non-exact content type blocked",{"content-type":"application/json; charset=utf-8"},400,"CONTENT_TYPE"],
  ]) { const value=await api("/v1/intents",{method:"POST",headers,body:JSON.stringify(packet)}); check(name,()=>{assert.equal(value.status,status);assert.equal(value.body.code,code);}); }
  const huge = await api("/v1/intents",{method:"POST",headers:{"content-type":"application/json"},body:"x".repeat(65537)});
  check("oversize body blocked",()=>{assert.equal(huge.status,413);assert.equal(huge.body.code,"BODY_TOO_LARGE");});
  const utf8 = await api("/v1/intents",{method:"POST",headers:{"content-type":"application/json"},body:Uint8Array.from([255,254])});
  check("invalid UTF-8 blocked",()=>assert.equal(utf8.status,400));
  const termsInfo = await api("/v1/terms");
  check("terms info endpoint shape", () => {
    assert.equal(termsInfo.status, 200);
    assert.equal(termsInfo.body.termsVersion, TERMS_VERSION);
    assert.equal(termsInfo.body.termsHash, TERMS_HASH);
    assert.equal(termsInfo.body.termsUrl, "https://poadomains.link/terms");
  });
  const unknown = await api(`/v1/receipts/${"f".repeat(64)}`);
  check("unknown receipt remains unknown",()=>{assert.equal(unknown.status,404);assert.equal(unknown.body.code,"UNKNOWN_OUTCOME");});
  const termsBefore = await api(`/v1/terms/status?actor=${encodeURIComponent(signer)}`);
  check("terms status before agreement", () => { assert.equal(termsBefore.status, 200); assert.equal(termsBefore.body.agreed, false); });
  const signedTerms = signTermsAgreement({ ...termsInfo.body.statementTemplate, actor: signer, agreedAt: Math.floor(Date.now() / 1000) }, privateKey);
  const termsAgreed = await api("/v1/terms/agree", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signedTerms) });
  check("signed agent terms agreement persists without touching registry state", () => {
    assert.equal(termsAgreed.status, 201);
    assert.equal(termsAgreed.body.ok, true);
    assert.equal(termsAgreed.body.actor, signer);
    assert.equal(termsAgreed.body.alreadyAgreed, false);
  });
  const before = (await api("/v1/state")).body, beforeHealth=(await api("/healthz")).body;
  save("state-before-restart.json",before);save("healthz-before-restart.json",beforeHealth);
  await stop();
  const afterHealth = await start("restart");
  const after = (await api("/v1/state")).body;
  save("state-after-restart.json",after);save("healthz-after-restart.json",afterHealth);
  check("full Wrangler restart preserves all principals",()=>assert.deepEqual(afterHealth.principals,first.principals));
  check("full Wrangler restart preserves every state table and state hash",()=>{assert.deepEqual(after.state,before.state);assert.equal(after.stateHash,before.stateHash);assert.equal(afterHealth.sequence,beforeHealth.sequence);});
  const termsAfterRestart = await api(`/v1/terms/status?actor=${encodeURIComponent(signer)}`);
  check("signed agent terms agreement survives restart", () => {
    assert.equal(termsAfterRestart.status, 200);
    assert.equal(termsAfterRestart.body.agreed, true);
    assert.equal(termsAfterRestart.body.termsHash, TERMS_HASH);
  });
  const afterReceipt=await api(`/v1/receipts/${receipt.body.intentId}`);
  check("signed receipt survives restart",()=>assert.deepEqual(afterReceipt.body,receiptRead.body));
  const duplicateAfter=await post(packet);
  check("idempotency survives restart without another grant or sequence",()=>assert.deepEqual(duplicateAfter.body,receipt.body));
  const final=(await api("/v1/state")).body;
  check("no duplicate seed or write on restart",()=>{assert.equal(final.state.sequence,before.state.sequence);assert.equal(final.state.balances[signer].POA,"10000000");});
  save("public-principals.json",afterHealth.principals);
  console.log(`SUMMARY ${results.length} PASS, 0 FAIL (local SQLite emulation, not cloud replication)`);
} catch(error) {
  results.push({name:"integration completion",pass:false,error:error.message});
  console.error(error.message); process.exitCode=1;
} finally {
  try { await stop(); } catch(e) { console.error(e.message);process.exitCode=1; }
  save("results.json",results);
}
