import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AGENT_LINK_HEADER,
  AGENT_READINESS_PATHS,
  agentReadinessDocument,
  agentReadinessDocuments,
  agentSkillsIndexDocument,
  apiCatalogDocument,
  buildDomainMarkdownFromState,
  buildOwnerMarkdownFromState,
  estimateMarkdownTokens,
  extractPublicDomainNames,
  mcpServerCardDocument,
  PAGES_MIRROR_DOC_PATHS,
  pagesMirrorAgentReadinessDocuments,
  prefersMarkdown,
  renderDomainMarkdown,
  renderHomeMarkdown,
  renderOwnerMarkdown,
  renderSitemapXml,
  renderTermsMarkdown,
} from "../dist/src/agent-readiness.js";
import { mcpToolsDocument } from "../dist/src/discovery.js";
import { TERMS_HASH, TERMS_VERSION } from "../dist/src/terms.js";
import { UI_SECURITY } from "../dist/src/ui-policy.js";
import { startReferenceServer } from "../dist/src/reference-server.js";
import {
  handleAgentReadinessStatic,
  handleNegotiablePage,
  readEscrowSnapshot,
} from "../dist/agent-readiness-http.mjs";
import { auditedEngine } from "./fixtures/audited-engine.mjs";

test("robots.txt, api-catalog, MCP server card, agent skills index with SHA-256 digests, and auth.md conform to specs", () => {
  const docs = agentReadinessDocuments();
  assert.ok(AGENT_READINESS_PATHS.includes("/robots.txt"));
  assert.ok(AGENT_READINESS_PATHS.includes("/auth.md"));
  assert.ok(AGENT_READINESS_PATHS.includes("/.well-known/api-catalog"));
  assert.ok(AGENT_READINESS_PATHS.includes("/.well-known/mcp/server-card.json"));
  assert.ok(AGENT_READINESS_PATHS.includes("/.well-known/mcp.json"));
  assert.ok(AGENT_READINESS_PATHS.includes("/.well-known/agent-skills/index.json"));
  assert.equal(agentReadinessDocument("/nonexistent"), null);

  // robots.txt + Content-Signal
  const robots = docs["/robots.txt"];
  assert.equal(robots.type, "text/plain; charset=utf-8");
  assert.match(robots.text, /^User-agent: \*/m);
  assert.match(robots.text, /^Content-Signal: search=yes, ai-input=yes, ai-train=no$/m);
  assert.match(robots.text, /^Allow: \/$/m);
  assert.match(robots.text, /^Disallow: \/v1\/admin\/$/m);
  assert.match(robots.text, /^Sitemap: https:\/\/poadomains\.link\/sitemap\.xml$/m);

  // RFC 9727 API Catalog
  const catalogDoc = docs["/.well-known/api-catalog"];
  assert.equal(
    catalogDoc.type,
    'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"; charset=utf-8',
  );
  const catalog = apiCatalogDocument();
  assert.deepEqual(JSON.parse(catalogDoc.text), catalog);
  assert.equal(catalog.linkset.length, 2);
  assert.equal(catalog.linkset[0].anchor, "https://poadomains.link/v1");
  assert.equal(catalog.linkset[0]["service-desc"][0].href, "https://poadomains.link/openapi.json");
  assert.equal(catalog.linkset[1].anchor, "https://poadomains.link/mcp");
  assert.equal(catalog.linkset[1]["service-meta"][0].href, "https://poadomains.link/.well-known/mcp/server-card.json");

  // SEP-1649 MCP Server Card & alias stay in lockstep with live mcpToolsDocument()
  assert.equal(docs["/.well-known/mcp/server-card.json"].text, docs["/.well-known/mcp.json"].text);
  const card = mcpServerCardDocument();
  const liveTools = mcpToolsDocument()["x-tools"].map((t) => t.name);
  assert.equal(card.protocolVersion, "2025-11-25");
  assert.equal(card.endpoint, "https://poadomains.link/mcp");
  assert.equal(card.transport.type, "streamable-http");
  assert.equal(card.authentication.read, "none");
  assert.equal(card.authentication.write, "ed25519-signed-packet");
  assert.deepEqual(card.tools.map((t) => t.name), liveTools);

  // Agent Skills Discovery index + exact SHA-256 verification against hosted SKILL.md bodies
  const skillsIdx = agentSkillsIndexDocument();
  assert.equal(skillsIdx.$schema, "https://schemas.agentskills.io/discovery/0.2.0/schema.json");
  assert.equal(skillsIdx.skills.length, 3);
  for (const skill of skillsIdx.skills) {
    assert.equal(skill.type, "skill-md");
    assert.match(skill.digest, /^sha256:[0-9a-f]{64}$/);
    const hosted = agentReadinessDocument(skill.url);
    assert.ok(hosted, `missing hosted skill ${skill.url}`);
    assert.equal(hosted.type, "text/markdown; charset=utf-8");
    const actualDigest = "sha256:" + createHash("sha256").update(hosted.text, "utf8").digest("hex");
    assert.equal(skill.digest, actualDigest, `digest mismatch for ${skill.name}`);
    assert.match(hosted.text, new RegExp(`^name: ${skill.name}$`, "m"));
  }

  // auth.md & RFC 8288 Link header
  const authDoc = docs["/auth.md"];
  assert.equal(authDoc.type, "text/markdown; charset=utf-8");
  assert.match(authDoc.text, /Ed25519/);
  assert.match(authDoc.text, /no authentication/i);
  assert.match(authDoc.text, /never transmit private keys/i);
  assert.match(AGENT_LINK_HEADER, /rel="api-catalog"/);
  assert.match(AGENT_LINK_HEADER, /rel="service-desc"/);
  assert.match(AGENT_LINK_HEADER, /rel="service-meta"/);
  assert.match(AGENT_LINK_HEADER, /\/\.well-known\/agent-skills\/index\.json/);
});

test("prefersMarkdown strictly respects Accept quality factors without hijacking browser requests", () => {
  for (const browserAccept of [
    null,
    undefined,
    "",
    "*/*",
    "text/*",
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "text/html, text/markdown;q=0.5",
    "text/markdown;q=0, text/html;q=0.8",
    "text/markdown;q=0",
    "text/markdown;q=2",
    "application/json",
  ]) {
    assert.equal(prefersMarkdown(browserAccept), false, `expected HTML for ${String(browserAccept)}`);
  }
  for (const agentAccept of [
    "text/markdown",
    "text/x-markdown",
    "text/markdown; charset=utf-8",
    "text/markdown, text/html;q=0.9",
    "text/markdown, text/html",
    "text/html;q=0.8, text/markdown;q=0.9",
    "application/json;q=0.5, text/markdown;q=0.8, */*;q=0.1",
  ]) {
    assert.equal(prefersMarkdown(agentAccept), true, `expected Markdown for ${agentAccept}`);
  }
  assert.equal(estimateMarkdownTokens(""), 1);
  assert.equal(estimateMarkdownTokens("a".repeat(400)), 100);
});

test("Markdown renderers and sitemap XML format home, terms, domains, owners, and withheld records safely", () => {
  const homeMd = renderHomeMarkdown();
  assert.match(homeMd, /^# PoA Domains/m);
  assert.match(homeMd, /100\.000000 POA/);
  assert.match(homeMd, /PUBLIC_RECORD_WITHHELD/);

  const termsMd = renderTermsMarkdown();
  assert.match(termsMd, new RegExp(TERMS_VERSION));
  assert.match(termsMd, new RegExp(TERMS_HASH));
  for (const heading of ["## About", "## Ownership", "## Payments & Fees", "## Refunds", "## Agents", "## Privacy & Search Logs", "## Risks", "## Disputes"]) {
    assert.ok(termsMd.includes(heading), `missing section ${heading}`);
  }

  const xml = renderSitemapXml(["zeta", "alpha", "alpha", "", "bad/path", "sub.alpha", "🚀"]);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.ok(xml.includes("<loc>https://poadomains.link/</loc>"));
  assert.ok(xml.includes("<loc>https://poadomains.link/terms</loc>"));
  assert.ok(xml.includes("<loc>https://poadomains.link/d/alpha</loc>"));
  assert.ok(xml.includes("<loc>https://poadomains.link/d/sub.alpha</loc>"));
  assert.ok(xml.includes("<loc>https://poadomains.link/d/%F0%9F%9A%80</loc>"));
  assert.ok(!xml.includes("bad/path"));
  assert.equal(xml.match(/\/d\/alpha<\/loc>/g).length, 1);

  const ownerA = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const deedRoot = {
    id: "a".repeat(64),
    name: "nebula",
    owner: ownerA,
    parentId: null,
    version: 2,
    retired: false,
    metadata: [{
      cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      document: {
        description: "Test profile bio",
        poa: ownerA,
        btc: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
        eth: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
        image: "https://example.invalid/avatar.png",
      },
    }],
  };
  const deedSub = {
    id: "b".repeat(64),
    name: "shop.nebula",
    owner: ownerA,
    parentId: deedRoot.id,
    version: 1,
    retired: false,
    metadata: [],
  };
  const deedSub2 = {
    id: "c".repeat(64),
    name: "api.nebula",
    owner: ownerA,
    parentId: deedRoot.id,
    version: 1,
    retired: false,
    metadata: [],
  };
  const retiredDeed = { id: "d".repeat(64), name: "old", owner: ownerA, parentId: null, version: 1, retired: true };
  const retiredSub = { id: "e".repeat(64), name: "gone.nebula", owner: ownerA, parentId: deedRoot.id, version: 1, retired: true };
  const otherSub = { id: "f".repeat(64), name: "sub.other", owner: ownerA, parentId: "9".repeat(64), version: 1, retired: false };
  const wrappedState = {
    state: {
      primaryNames: { [ownerA]: "nebula" },
      names: {
        nebula: { name: "nebula", activeId: deedRoot.id },
        "shop.nebula": { activeId: deedSub.id },
        "api.nebula": { name: "api.nebula", activeId: deedSub2.id },
        "gone.nebula": { name: "gone.nebula", activeId: retiredSub.id },
        "sub.other": { name: "sub.other", activeId: otherSub.id },
        old: { name: "old", activeId: retiredDeed.id },
        empty: { name: "empty", activeId: null },
      },
      deeds: {
        [deedRoot.id]: deedRoot,
        [deedSub.id]: deedSub,
        [deedSub2.id]: deedSub2,
        [retiredSub.id]: retiredSub,
        [otherSub.id]: otherSub,
        [retiredDeed.id]: retiredDeed,
      },
    },
  };
  assert.deepEqual(extractPublicDomainNames(null), []);
  assert.deepEqual(extractPublicDomainNames(wrappedState).sort(), ["api.nebula", "nebula", "shop.nebula", "sub.other"]);

  // Withheld domain never leaks owner or profile
  const withheldMd = buildDomainMarkdownFromState("secret", wrappedState, { status: 404, body: { code: "PUBLIC_RECORD_WITHHELD" } });
  assert.match(withheldMd, /PUBLIC_RECORD_WITHHELD/);
  assert.ok(!withheldMd.includes(ownerA));

  // Unregistered, reserved, & lookup-unavailable fallbacks
  assert.match(buildDomainMarkdownFromState("unclaimed", wrappedState, { status: 404, body: {} }), /Not currently registered/);
  assert.match(buildDomainMarkdownFromState("unclaimed", null, null), /temporarily unavailable/);
  const reservedMd = buildDomainMarkdownFromState("poa", wrappedState, { status: 404, body: {} });
  assert.match(reservedMd, /^# poa — Reserved/m);
  assert.match(reservedMd, /Reserved root domain \(not open for public registration\)/);
  assert.doesNotMatch(reservedMd, /100\.000000 POA/);
  assert.match(buildDomainMarkdownFromState("POA", null, null), /^# poa — Reserved/m);

  // Full registered root domain with market listing, subname offer, profile, and subdomains
  const escrow = {
    market: [
      { name: "nebula", kind: "auction", status: "OPEN", price: "100.000000", high: { amount: "150.000000" }, seller: ownerA },
      { name: "shop.nebula", kind: "fixed", status: "OPEN", price: "25.000000", seller: ownerA },
      { name: "api.nebula", kind: "auction", status: "OPEN", price: "40.000000", seller: ownerA },
    ],
    subnames: [
      { parent: "nebula", status: "OPEN", price: "10.000000", seller: ownerA },
    ],
  };
  const rootMd = buildDomainMarkdownFromState("nebula", wrappedState, { status: 200, body: { deed: deedRoot } }, escrow);
  assert.match(rootMd, /# nebula — PoA Domain/);
  assert.match(rootMd, /POA Auction \(OPEN\) — `150\.000000 POA`/);
  assert.match(rootMd, /Test profile bio/);
  assert.match(rootMd, /Subdomain registration open.*10\.000000 POA/);
  assert.match(rootMd, /\[`shop\.nebula`\].*For sale \(25\.000000 POA\)/);
  assert.match(rootMd, /\[`api\.nebula`\].*POA Auction \(40\.000000 POA\)/);

  // Subdomain deed markdown
  const subMd = buildDomainMarkdownFromState("shop.nebula", wrappedState, { status: 200, body: { deed: deedSub } }, escrow);
  assert.match(subMd, /- \*\*Type\*\*: Subdomain/);
  assert.match(subMd, /POA Fixed-Price Sale \(OPEN\) — `25\.000000 POA`/);

  // Owner markdown (withheld, unavailable, principal, domain-name lookup, empty owner)
  assert.match(buildOwnerMarkdownFromState("secret", wrappedState, { status: 404, body: { code: "PUBLIC_RECORD_WITHHELD" } }), /PUBLIC_RECORD_WITHHELD/);
  assert.match(buildOwnerMarkdownFromState(ownerA, null), /temporarily unavailable/);
  const ownerMdByPrincipal = buildOwnerMarkdownFromState(ownerA, wrappedState, null, escrow);
  assert.match(ownerMdByPrincipal, /# nebula \(/);
  assert.match(ownerMdByPrincipal, /Public Held Domains \(4\)/);
  assert.match(ownerMdByPrincipal, /Active POA Listings \(3\)/);
  const ownerMdByName = buildOwnerMarkdownFromState("shop.nebula", wrappedState, { status: 200, body: { deed: deedSub } }, escrow);
  assert.match(ownerMdByName, new RegExp(ownerA));
  const emptyOwnerMd = renderOwnerMarkdown({ query: "poa1empty", owner: "poa1empty", domains: [] });
  assert.match(emptyOwnerMd, /None in public registry state/);
  assert.match(renderDomainMarkdown({ name: "x", deed: { name: "x", owner: ownerA }, marketItem: { kind: "fixed", status: "OPEN", price: "5.000000" } }), /POA Fixed-Price Sale/);
});

test("Node reference server serves all agent-readiness docs, dynamic sitemap, Link headers, and Markdown negotiation", async () => {
  const eng = auditedEngine();
  const srv = await startReferenceServer(eng, 0, {
    host: "127.0.0.1",
  });
  try {
    // 1. All static agent-readiness docs: GET=200, HEAD=200 empty, POST=405
    for (const path of AGENT_READINESS_PATHS) {
      const expected = agentReadinessDocument(path);
      const getRes = await fetch(srv.url + path);
      assert.equal(getRes.status, 200, path);
      assert.equal(await getRes.text(), expected.text, path);
      assert.equal(getRes.headers.get("content-type"), expected.type, path);
      assert.equal(getRes.headers.get("access-control-allow-origin"), "*", path);
      for (const [k, v] of Object.entries(UI_SECURITY)) assert.equal(getRes.headers.get(k), v, `${path} ${k}`);
      if (path === "/auth.md") assert.equal(getRes.headers.get("link"), AGENT_LINK_HEADER);

      const headRes = await fetch(srv.url + path, { method: "HEAD" });
      assert.equal(headRes.status, 200, `HEAD ${path}`);
      assert.equal(await headRes.text(), "", `HEAD ${path}`);

      const postRes = await fetch(srv.url + path, { method: "POST" });
      assert.equal(postRes.status, 405, `POST ${path}`);
      assert.equal((await postRes.json()).code, "METHOD_NOT_ALLOWED");
    }

    // 2. Dynamic /sitemap.xml
    const smRes = await fetch(srv.url + "/sitemap.xml");
    assert.equal(smRes.status, 200);
    assert.equal(smRes.headers.get("content-type"), "application/xml; charset=utf-8");
    assert.equal(smRes.headers.get("access-control-allow-origin"), "*");
    const smXml = await smRes.text();
    assert.ok(smXml.includes("<loc>https://poadomains.link/</loc>"));
    assert.ok(smXml.includes("<loc>https://poadomains.link/terms</loc>"));
    assert.ok(!smXml.includes("hiddenname"), "withheld name must never appear in sitemap.xml");
    assert.equal((await fetch(srv.url + "/sitemap.xml", { method: "HEAD" })).status, 200);
    assert.equal((await fetch(srv.url + "/sitemap.xml", { method: "POST" })).status, 405);

    // 3. Browser Accept gets HTML with Link + Vary: Accept and NO wildcard CORS
    const validOwnerPath = "/p/poa1GzJQJ2zsUkG698fdUHn3azHVU5fNxH4ZX6x8HrSLQKz8";
    for (const path of ["/", "/terms", "/d/alpha", validOwnerPath]) {
      const htmlRes = await fetch(srv.url + path, {
        headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      });
      assert.equal(htmlRes.status, 200, path);
      assert.match(htmlRes.headers.get("content-type"), /text\/html/);
      assert.equal(htmlRes.headers.get("access-control-allow-origin"), null);
      assert.equal(htmlRes.headers.get("link"), AGENT_LINK_HEADER);
      assert.equal(htmlRes.headers.get("vary"), "Accept");
      assert.match(await htmlRes.text(), /<!doctype html>/i);

      const headHtml = await fetch(srv.url + path, {
        method: "HEAD",
        headers: { accept: "text/html" },
      });
      assert.equal(headHtml.status, 200, `HEAD HTML ${path}`);
      assert.equal(await headHtml.text(), "");
    }
    // Nonexistent owner slug returns HTTP 404 + noindex (still serving the SPA HTML shell for browsers)
    const missingOwnerRes = await fetch(srv.url + "/p/owner", {
      headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    });
    assert.equal(missingOwnerRes.status, 404);
    const missingOwnerHtml = await missingOwnerRes.text();
    assert.match(missingOwnerHtml, /<!doctype html>/i);
    assert.match(missingOwnerHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.doesNotMatch(missingOwnerHtml, /property="og:|name="twitter:/);

    // 4. Agent Accept: text/markdown gets Markdown + x-markdown-tokens + Vary: Accept + Link + CORS
    const mdHome = await fetch(srv.url + "/", { headers: { accept: "text/markdown, text/html;q=0.9" } });
    assert.equal(mdHome.status, 200);
    assert.equal(mdHome.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(mdHome.headers.get("vary"), "Accept");
    assert.equal(mdHome.headers.get("link"), AGENT_LINK_HEADER);
    assert.equal(mdHome.headers.get("access-control-allow-origin"), "*");
    const homeBody = await mdHome.text();
    assert.equal(Number(mdHome.headers.get("x-markdown-tokens")), estimateMarkdownTokens(homeBody));
    assert.match(homeBody, /^# PoA Domains/m);

    const mdTerms = await fetch(srv.url + "/terms", { headers: { accept: "text/markdown" } });
    assert.equal(mdTerms.status, 200);
    assert.match(await mdTerms.text(), /^# Terms & Conditions/m);

    const mdDomain = await fetch(srv.url + "/d/alpha", { headers: { accept: "text/markdown" } });
    assert.equal(mdDomain.status, 200);
    assert.match(await mdDomain.text(), /# alpha — PoA Domain/);

    const mdReserved = await fetch(srv.url + "/d/poa", { headers: { accept: "text/markdown" } });
    assert.equal(mdReserved.status, 200);
    const mdReservedText = await mdReserved.text();
    assert.match(mdReservedText, /^# poa — Reserved/m);
    assert.match(mdReservedText, /Reserved root domain/);
    const resPoa = await (await fetch(srv.url + "/v1/resolve?name=poa")).json();
    assert.equal(resPoa.reserved, true);
    const resAlpha = await (await fetch(srv.url + "/v1/resolve?name=alpha")).json();
    assert.equal(resAlpha.reserved, false);

    const mdOwner = await fetch(srv.url + "/p/alpha", { headers: { accept: "text/markdown" } });
    assert.equal(mdOwner.status, 200);
    assert.match(await mdOwner.text(), /PoA Domains Owner/);

    const mdPrincipal = await fetch(srv.url + "/p/poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf", {
      headers: { accept: "text/markdown" },
    });
    assert.equal(mdPrincipal.status, 200);
    assert.match(await mdPrincipal.text(), /poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf/);

    const mdHead = await fetch(srv.url + "/", { method: "HEAD", headers: { accept: "text/markdown" } });
    assert.equal(mdHead.status, 200);
    assert.equal(await mdHead.text(), "");
    assert.equal(mdHead.headers.get("content-type"), "text/markdown; charset=utf-8");
  } finally {
    await srv.close();
  }
});

test("Cloudflare Worker agent-readiness HTTP adapter covers static docs, sitemap fallback, Markdown, HTML redirects, and escrow snapshots", async () => {
  const security = { "cache-control": "no-store", ...UI_SECURITY };
  const fail = (status, body) => Response.json(body, { status });
  const ownerA = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const sampleState = {
    state: {
      primaryNames: { [ownerA]: "alpha" },
      names: { alpha: { name: "alpha", activeId: "a".repeat(64) } },
      deeds: { ["a".repeat(64)]: { id: "a".repeat(64), name: "alpha", owner: ownerA, parentId: null, version: 1, retired: false } },
    },
  };

  // Static docs: GET, HEAD, 405, auth.md Link header, and non-matching path -> null
  assert.equal(
    await handleAgentReadinessStatic(new Request("https://poadomains.link/unrelated"), new URL("https://poadomains.link/unrelated"), {
      security,
      fail,
      readState: async () => sampleState,
    }),
    null,
  );
  const robots = await handleAgentReadinessStatic(new Request("https://poadomains.link/robots.txt"), new URL("https://poadomains.link/robots.txt"), {
    security,
    fail,
    readState: async () => sampleState,
  });
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Content-Signal/);
  const headAuth = await handleAgentReadinessStatic(new Request("https://poadomains.link/auth.md", { method: "HEAD" }), new URL("https://poadomains.link/auth.md"), {
    security,
    fail,
    readState: async () => sampleState,
  });
  assert.equal(headAuth.status, 200);
  assert.equal(headAuth.headers.get("link"), AGENT_LINK_HEADER);
  assert.equal(await headAuth.text(), "");
  const postRobots = await handleAgentReadinessStatic(new Request("https://poadomains.link/robots.txt", { method: "POST" }), new URL("https://poadomains.link/robots.txt"), {
    security,
    fail,
    readState: async () => sampleState,
  });
  assert.equal(postRobots.status, 405);

  // Sitemap: GET with live names, HEAD, POST 405, and fail-closed on state error
  const smOk = await handleAgentReadinessStatic(new Request("https://poadomains.link/sitemap.xml"), new URL("https://poadomains.link/sitemap.xml"), {
    security,
    fail,
    readState: async () => sampleState,
  });
  assert.ok((await smOk.text()).includes("/d/alpha"));
  const smHead = await handleAgentReadinessStatic(new Request("https://poadomains.link/sitemap.xml", { method: "HEAD" }), new URL("https://poadomains.link/sitemap.xml"), {
    security,
    fail,
    readState: async () => { throw Error("DO_DOWN"); },
  });
  assert.equal(smHead.status, 200);
  assert.equal(await smHead.text(), "");
  const smFallback = await handleAgentReadinessStatic(new Request("https://poadomains.link/sitemap.xml"), new URL("https://poadomains.link/sitemap.xml"), {
    security,
    fail,
    readState: async () => { throw Error("DO_DOWN"); },
  });
  assert.ok((await smFallback.text()).includes("<loc>https://poadomains.link/</loc>"));
  assert.equal(
    (await handleAgentReadinessStatic(new Request("https://poadomains.link/sitemap.xml", { method: "POST" }), new URL("https://poadomains.link/sitemap.xml"), {
      security,
      fail,
      readState: async () => sampleState,
    })).status,
    405,
  );

  // Escrow snapshot helper: disabled, array payload, { items } payload, non-200, and owner kind ("p")
  assert.equal(await readEscrowSnapshot(false, "https://poadomains.link", "alpha", "d", async () => { throw Error("unused"); }), null);
  const snapItems = await readEscrowSnapshot(true, "https://poadomains.link", "alpha", "d", async (req) =>
    req.url.includes("subnames")
      ? Response.json({ items: [{ parent: "alpha", status: "OPEN", price: "10.000000", seller: ownerA }] })
      : Response.json([{ name: "alpha", kind: "fixed", status: "OPEN", price: "99.000000", seller: ownerA }]),
  );
  assert.equal(snapItems.market.length, 1);
  assert.equal(snapItems.subnames.length, 1);
  const snapOwner = await readEscrowSnapshot(true, "https://poadomains.link", ownerA, "p", async () =>
    Response.json({ notItems: true }, { status: 503 }),
  );
  assert.deepEqual(snapOwner, { market: [], subnames: [] });
  const snapObj = await readEscrowSnapshot(true, "https://poadomains.link", ownerA, "p", async () =>
    Response.json({ other: 1 }),
  );
  assert.deepEqual(snapObj, { market: [], subnames: [] });

  // Negotiable pages: non-matching path -> null, / and /terms HTML+Markdown+HEAD
  const baseDeps = {
    security,
    fetchAsset: async () => new Response("<html>ok</html>", { headers: { "content-type": "text/html" } }),
    readState: async () => sampleState,
    readName: async () => ({ status: 200, body: { deed: sampleState.state.deeds["a".repeat(64)] } }),
    readEscrow: async () => snapItems,
  };
  assert.equal(await handleNegotiablePage(new Request("https://poadomains.link/app.js"), new URL("https://poadomains.link/app.js"), baseDeps), null);
  const homeHtml = await handleNegotiablePage(new Request("https://poadomains.link/"), new URL("https://poadomains.link/"), baseDeps);
  assert.equal(homeHtml.headers.get("link"), AGENT_LINK_HEADER);
  assert.equal(homeHtml.headers.get("vary"), "Accept");
  const headHomeHtml = await handleNegotiablePage(new Request("https://poadomains.link/", { method: "HEAD" }), new URL("https://poadomains.link/"), baseDeps);
  assert.equal(await headHomeHtml.text(), "");
  const homeMd = await handleNegotiablePage(new Request("https://poadomains.link/", { headers: { accept: "text/markdown" } }), new URL("https://poadomains.link/"), baseDeps);
  assert.match(await homeMd.text(), /^# PoA Domains/m);
  const termsMd = await handleNegotiablePage(new Request("https://poadomains.link/terms", { method: "HEAD", headers: { accept: "text/markdown" } }), new URL("https://poadomains.link/terms"), baseDeps);
  assert.equal(await termsMd.text(), "");

  // Deep links: Markdown (/d/<name>, /p/<owner>, malformed %ZZ, failing backends) + HTML (direct & 307 redirect & HEAD)
  const dMd = await handleNegotiablePage(new Request("https://poadomains.link/d/alpha", { headers: { accept: "text/markdown" } }), new URL("https://poadomains.link/d/alpha"), baseDeps);
  const dMdText = await dMd.text();
  assert.match(dMdText, /POA Fixed-Price Sale \(OPEN\) — `99\.000000 POA`/);
  assert.match(dMdText, /Subdomain registration open.*10\.000000 POA/);
  const pMd = await handleNegotiablePage(new Request(`https://poadomains.link/p/${ownerA}`, { headers: { accept: "text/markdown" } }), new URL(`https://poadomains.link/p/${ownerA}`), baseDeps);
  assert.match(await pMd.text(), /Public Held Domains \(1\)/);
  const failDeps = {
    ...baseDeps,
    readState: async () => { throw Error("boom"); },
    readName: async () => { throw Error("boom"); },
    readEscrow: async () => { throw Error("boom"); },
  };
  const badPct = await handleNegotiablePage(new Request("https://poadomains.link/d/%E0%A4%A", { headers: { accept: "text/markdown" } }), new URL("https://poadomains.link/d/%E0%A4%A"), failDeps);
  assert.equal(badPct.status, 200);
  const noEscrowDeps = { ...baseDeps, readEscrow: undefined };
  const pNoEscrow = await handleNegotiablePage(new Request("https://poadomains.link/p/alpha", { headers: { accept: "text/markdown" } }), new URL("https://poadomains.link/p/alpha"), noEscrowDeps);
  assert.equal(pNoEscrow.status, 200);

  let redirectOnce = true;
  const redirectDeps = {
    ...baseDeps,
    fetchAsset: async () => {
      if (redirectOnce) {
        redirectOnce = false;
        return new Response(null, { status: 307, headers: { Location: "/index.html" } });
      }
      return new Response("<html>redirected shell</html>", { headers: { "content-type": "text/html" } });
    },
  };
  const dHtml = await handleNegotiablePage(new Request("https://poadomains.link/d/alpha"), new URL("https://poadomains.link/d/alpha"), redirectDeps);
  assert.equal(dHtml.status, 200);
  assert.equal(await dHtml.text(), "<html>redirected shell</html>");
  assert.equal(dHtml.headers.get("link"), AGENT_LINK_HEADER);
  const dHtmlHead = await handleNegotiablePage(new Request("https://poadomains.link/d/alpha", { method: "HEAD" }), new URL("https://poadomains.link/d/alpha"), {
    ...baseDeps,
    fetchAsset: async () => new Response(null, { status: 302 }),
  });
  assert.equal(dHtmlHead.status, 200);
  assert.equal(await dHtmlHead.text(), "");
});



test("auth.md carries an auth.md H1 and Pages mirror copies stay read-only with absolute Worker URLs", () => {
  const worker = agentReadinessDocuments();
  assert.match(worker["/auth.md"].text.split("\n")[0], /^# auth\.md\b/);
  const mirror = pagesMirrorAgentReadinessDocuments();
  assert.deepEqual(Object.keys(mirror).sort(), [...PAGES_MIRROR_DOC_PATHS].sort());
  for (const [path, doc] of Object.entries(mirror)) {
    assert.equal(readFileSync("web" + path, "utf8"), doc.text, "Pages mirror drift: " + path);
    assert.doesNotMatch(doc.text, /oauth-protected-resource|authorization_endpoint|token_endpoint|x402|BEGIN [A-Z ]*PRIVATE KEY|maximusmaximus\.github\.io\/poa-domains\/(mcp|v1)/i);
  }
  assert.match(mirror["/auth.md"].text, /^# auth\.md[^\n]*\n\n> Read-only mirror of https:\/\/poadomains\.link\/auth\.md/);
  assert.match(mirror["/auth.md"].text, /serves no API, MCP, or write endpoints/);
  assert.equal(mirror["/.well-known/api-catalog"].text, worker["/.well-known/api-catalog"].text);
  assert.equal(mirror["/.well-known/mcp/server-card.json"].text, worker["/.well-known/mcp/server-card.json"].text);
  const index = JSON.parse(mirror["/.well-known/agent-skills/index.json"].text);
  const live = agentSkillsIndexDocument();
  assert.equal(index.skills.length, live.skills.length);
  for (const [i, skill] of index.skills.entries()) {
    assert.equal(skill.url, "https://poadomains.link" + live.skills[i].url);
    assert.equal(skill.digest, live.skills[i].digest);
    const body = worker[live.skills[i].url].text;
    assert.equal(skill.digest, "sha256:" + createHash("sha256").update(body, "utf8").digest("hex"));
  }
  const lookup = worker["/.well-known/agent-skills/poa-domain-lookup/SKILL.md"].text;
  for (const ref of ["https://poadomains.link/.well-known/mcp/server-card.json", "https://poadomains.link/.well-known/agent-skills/index.json", "Accept: text/markdown"])
    assert.ok(lookup.includes(ref), ref);
});
