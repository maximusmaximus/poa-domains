// GET-only loopback regression test for POA-mode cart copy, clipboard fallbacks, and modal navigation.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { uiHarness } from "./fixtures/ui-harness.mjs";
import { auditedEngine, get } from "./fixtures/audited-engine.mjs";
import { nativePrincipal } from "../dist/src/auth.js";
import { rightsHash as computeRightsHash } from "../dist/src/model.js";
import { buildProfileWitness } from "../dist/src/profile.js";
import { TERMS_DOMAIN, TERMS_HASH, TERMS_VERSION, signTermsAgreement } from "../dist/src/terms.js";

const browser = await chromium.launch({ headless: true });
const h = await uiHarness("mainnet");
const poaEng = auditedEngine();
h.cap = get(poaEng, "/v1/capabilities", { include: "emoji" }).data;
h.payload = get(poaEng, "/v1/state").data;

try {
  // 1. Granted real browser clipboard permissions in POA-only mode (matches poadomains.link)
  const ctxGranted = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctxGranted.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const page = await ctxGranted.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://**", (r) => r.abort());
  await page.goto(h.url + "/?q=freshpoaname");
  await page.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await page.locator("#termsAgreeBtn").click();
  await expect(page.locator("#cartExpectations")).toBeHidden();
  await expect(page.locator("#searchResult")).toContainText("Available");
  await expect(page.locator("#searchResult")).toContainText("100 POA");
  await expect(page.locator("#info-searchResult")).toContainText("reaches PoA finality");
  await page.locator("#addToCartBtn").click();
  await expect(page.locator("#copyCartPrompt")).toBeEnabled();
  // "What happens after your agent sends POA" lives inside Cart's ℹ️ popover, not inline on the page
  await expect(page.locator("#cartExpectations")).toBeHidden();
  assert.ok(!(await page.locator("#cartAnchor").innerText()).includes("What happens after your agent sends POA"));
  await page.locator("#help-cartAnchor").click();
  await expect(page.locator("#info-cartAnchor #cartExpectations")).toBeVisible();
  await expect(page.locator("#info-cartAnchor #cartExpectLead")).toContainText("1 name (100 POA total)");
  await expect(page.locator("#info-cartAnchor #cartExpectations")).toContainText("Instant permanent mint");
  await expect(page.locator("#info-cartAnchor #cartExpectations")).toContainText("Verify ownership right away");
  await page.keyboard.press("Escape");
  await expect(page.locator("#cartExpectations")).toBeHidden();
  const expectedPrompt = await page.locator("#cartPrompt").textContent();
  assert.match(expectedPrompt, /poa-domains\.poa-checkout\.v1/);

  await page.locator("#copyCartPrompt").click();
  await expect(page.locator("#cartStatus")).toHaveText("✅ Copied");
  await expect(page.locator("#copyCartPrompt")).toHaveText("✅");
  const clipInline = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipInline.replace(/\r\n/g, "\n"), expectedPrompt);

  // Open floating cart modal (visible off the Find tab), copy checkout prompt, verify clipboard, then click a link inside modal
  await page.locator("#advancedLink").click();
  await page.locator("#floatingCartBtn").click();
  await expect(page.locator("#floatingCartPanel")).toBeVisible();
  // Floating cart expectations also live inside its ℹ️ popover, not inline
  await expect(page.locator("#floatingCartExpectations")).toBeHidden();
  await page.locator("#help-floatingCartPanel").click();
  await expect(page.locator("#info-floatingCartPanel #floatingCartExpectations")).toBeVisible();
  await expect(page.locator("#info-floatingCartPanel #floatingCartExpectations")).toContainText("mints permanently to your address immediately");
  await page.keyboard.press("Escape");
  await expect(page.locator("#floatingCartExpectations")).toBeHidden();
  await page.locator("#copyCheckoutBtn").click();
  await expect(page.locator("#floatingCartStatus")).toHaveText("✅ Request copied — nothing sent");
  const clipFloating = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipFloating.replace(/\r\n/g, "\n"), expectedPrompt);

  // Clicking domain link inside floating modal closes the modal & un-inerts main content
  await page.locator('#floatingCartList a[href="/d/freshpoaname"]').click();
  await expect(page.locator("#floatingCartPanel")).toBeHidden();
  assert.equal(await page.evaluate(() => document.getElementById("domainMain").inert), false);
  // Clicking the footer Advanced link from a domain page opens Advanced Handoff at /?tab=handoff
  await page.locator("#advancedLink").click();
  await expect(page.locator("#handoffSection")).toBeVisible();
  await expect(page.locator("#domainMain")).toBeHidden();
  await expect(page.locator("#advancedLink")).toHaveAttribute("aria-current", "page");
  const advUrl = new URL(page.url());
  assert.equal(advUrl.pathname, "/");
  assert.equal(advUrl.searchParams.get("tab"), "handoff");
  await page.locator("#floatingCartBtn").click();
  await page.locator("#floatingCartClear").click();
  await expect(page.locator("#floatingCartStatus")).toHaveText("");
  await page.locator("#floatingCartClose").click();

  // Advanced handoff copy button gives visible feedback
  await page.locator("#advancedLink").click();
  await page.locator("#advancedHandoff > summary").click();
  await page.locator("#action").selectOption("transfer");
  await page.locator("#signer").fill("poa1" + "1".repeat(32));
  await page.locator("#requestId").fill("req-copy-test-1");
  await page.locator("#nonce").fill("1");
  await page.locator("#notBefore").fill("0");
  await page.locator("#deadline").fill("9999999999");
  await page.locator("#maxTotal").fill("0");
  await page.locator("#maxNetworkFee").fill("0");
  await page.locator("#params").fill(JSON.stringify({ name: "freshpoaname", expectedDeedId: "a".repeat(64), expectedVersion: 1, recipient: "poa1" + "2".repeat(32) }));
  await page.locator('#handoff button[type="submit"]').click();
  await expect(page.locator("#copy")).toBeEnabled();
  await page.locator("#copy").click();
  await expect(page.locator("#handoffCopyStatus")).toHaveText("✅ Copied");

  assert.deepEqual(errors, []);
  await ctxGranted.close();

  // 2. Fallback when navigator.clipboard is undefined (non-HTTPS / restricted context) -> execCommand fallback
  const ctxNoClip = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageNoClip = await ctxNoClip.newPage();
  const errorsNoClip = [];
  pageNoClip.on("pageerror", (e) => errorsNoClip.push(e.message));
  await pageNoClip.route("https://**", (r) => r.abort());
  await pageNoClip.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const origExec = document.execCommand.bind(document);
    window.__execCopies = [];
    document.execCommand = (cmd, ...rest) => {
      if (cmd === "copy" && document.activeElement && "value" in document.activeElement) {
        window.__execCopies.push(document.activeElement.value);
        return true;
      }
      return origExec(cmd, ...rest);
    };
  });
  await pageNoClip.goto(h.url + "/?q=freshpoaname");
  await pageNoClip.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageNoClip.locator("#termsAgreeBtn").click();
  await pageNoClip.locator("#addToCartBtn").click();
  await expect(pageNoClip.locator("#copyCartPrompt")).toBeEnabled();
  const fallbackPrompt = await pageNoClip.locator("#cartPrompt").textContent();
  await pageNoClip.locator("#copyCartPrompt").click();
  await expect(pageNoClip.locator("#cartStatus")).toHaveText("✅ Copied");
  await pageNoClip.locator("#advancedLink").click();
  await pageNoClip.locator("#floatingCartBtn").click();
  await pageNoClip.locator("#copyCheckoutBtn").click();
  await expect(pageNoClip.locator("#floatingCartStatus")).toHaveText("✅ Request copied — nothing sent");
  assert.deepEqual(await pageNoClip.evaluate(() => window.__execCopies), [fallbackPrompt, fallbackPrompt]);
  assert.deepEqual(errorsNoClip, []);
  await ctxNoClip.close();

  // 3. Manual-select fallback when both navigator.clipboard and execCommand fail
  const ctxManual = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageManual = await ctxManual.newPage();
  const errorsManual = [];
  pageManual.on("pageerror", (e) => errorsManual.push(e.message));
  await pageManual.route("https://**", (r) => r.abort());
  await pageManual.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async () => { throw new Error("blocked"); } },
      configurable: true,
    });
    document.execCommand = () => false;
  });
  await pageManual.goto(h.url + "/?q=freshpoaname");
  await pageManual.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageManual.locator("#termsAgreeBtn").click();
  await pageManual.locator("#addToCartBtn").click();
  await expect(pageManual.locator("#copyCartPrompt")).toBeEnabled();
  await pageManual.locator("#copyCartPrompt").click();
  await expect(pageManual.locator("#cartStatus")).toHaveText("📋 Press Ctrl/Cmd+C to copy the selected prompt.");
  assert.equal(
    (await pageManual.evaluate(() => window.getSelection().toString())).trim(),
    (await pageManual.locator("#cartPrompt").textContent()).trim(),
  );
  await pageManual.locator("#advancedLink").click();
  await pageManual.locator("#floatingCartBtn").click();
  await pageManual.locator("#copyCheckoutBtn").click();
  await expect(pageManual.locator("#floatingCartPrompt")).toBeVisible();
  await expect(pageManual.locator("#floatingCartStatus")).toHaveText("📋 Press Ctrl/Cmd+C to copy the selected request.");
  assert.equal(
    (await pageManual.evaluate(() => window.getSelection().toString())).trim(),
    (await pageManual.locator("#floatingCartPrompt").textContent()).trim(),
  );
  assert.deepEqual(errorsManual, []);
  await ctxManual.close();

  // 4. Live POA checkout escrow readiness banner in cart & floating cart (held vs open)
  h.cap = { ...h.cap, escrow: { enabled: true, capabilities: "/v1/escrow/capabilities" } };
  h.escrowCap = {
    enabled: true,
    paused: false,
    held: true,
    holdReason: "ASSET_LIABILITY_MISMATCH",
    freshness: { held: true, code: "ESCROW_NODE_TIMEOUT", reason: "The public network read timed out." },
    address: "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf",
    limits: { perTransaction: "250000.000000", daily: "1000000.000000" },
    serverTime: Date.now(),
  };
  const ctxEscrow = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const pageEscrow = await ctxEscrow.newPage();
  const errorsEscrow = [];
  pageEscrow.on("pageerror", (e) => errorsEscrow.push(e.message));
  await pageEscrow.route("https://**", (r) => r.abort());
  await pageEscrow.goto(h.url + "/?q=freshpoaname");
  await pageEscrow.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageEscrow.locator("#termsAgreeBtn").click();
  await expect(pageEscrow.locator("#cartEscrowStatus")).toBeVisible();
  await expect(pageEscrow.locator("#cartEscrowStatus .cart-escrow-title")).toHaveText("⏸️ POA checkout paused");
  await expect(pageEscrow.locator("#cartEscrowStatus")).toContainText("Reconciliation hold awaiting operator review");
  await expect(pageEscrow.locator("#cartEscrowStatus")).toContainText("Public PoA network read timed out");
  await expect(pageEscrow.locator("#cartEscrowStatus")).not.toContainText("Network freshness or verification is held");
  await pageEscrow.locator("#help-cartEscrowStatus-info").click();
  await expect(pageEscrow.locator("#info-cartEscrowStatus-info")).toBeVisible();
  await expect(pageEscrow.locator("#info-cartEscrowStatus-info")).toContainText("Reconciliation hold awaiting operator review");
  await pageEscrow.keyboard.press("Escape");

  // Layout stability: network & escrow status transitions (including registryError) cause 0px vertical bounce
  const snapRects = () => pageEscrow.evaluate(() => {
    window.scrollTo(0, 0);
    const pick = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10 };
    };
    return {
      bar: pick("#networkStatusBar"),
      ticker: pick("#recentActions"),
      tabs: pick("#sectionTabs"),
      search: pick("#searchInput"),
      cart: pick("#cartAnchor"),
      escrow: pick("#cartEscrowStatus"),
      footer: pick("#siteFooter"),
    };
  });
  const assertNoBounce = (base, next, label) => {
    for (const k of Object.keys(base)) {
      assert.ok(
        Math.abs(next[k].top - base[k].top) < 1 && Math.abs(next[k].height - base[k].height) < 1,
        `Vertical layout shift on ${k} during ${label}: base=${JSON.stringify(base[k])} next=${JSON.stringify(next[k])}`,
      );
    }
  };
  const baseRects = await snapRects();
  for (const [label, netState] of [
    ["degraded", { level: "degraded", hold: false, message: "🟡 PoA network Slow", livePoA: false }],
    ["down", { level: "down", hold: true, message: "🔴 PoA network Down — actions held", livePoA: false }],
    ["down-stale", { level: "down", hold: false, lastKnown: true, stale: true, ageMs: 420000, message: "🔴 PoA network Down — stale", livePoA: false }],
    ["checking", { level: "checking", hold: false, message: "⚪ Checking PoA network…", livePoA: false }],
    ["online", { level: "online", hold: false, message: "🟢 PoA network Online", livePoA: false }],
  ]) {
    h.networkStatus = netState;
    await pageEscrow.evaluate(async () => {
      const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
      await (await import("/ui-poll.js" + q)).refreshNetworkStatus();
    });
    assertNoBounce(baseRects, await snapRects(), `network:${label}`);
  }
  // Transient registry poll error floats cleanly without pushing the page down
  h.stateStatus = 500;
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshRegistry();
  });
  await expect(pageEscrow.locator("#registryError")).toBeVisible();
  assertNoBounce(baseRects, await snapRects(), "registryError");
  h.stateStatus = 200;
  await pageEscrow.locator("#registryRetry").click();
  await expect(pageEscrow.locator("#registryError")).toBeHidden();
  assertNoBounce(baseRects, await snapRects(), "registryRecover");

  // Switching escrow status between paused and open causes 0px vertical bounce
  h.escrowCap = { ...h.escrowCap, held: false, holdReason: null, freshness: { held: false, code: null, reason: null } };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshEscrowCaps();
  });
  await expect(pageEscrow.locator("#cartEscrowStatus")).toContainText("🟢 POA checkout open");
  assertNoBounce(baseRects, await snapRects(), "escrow:open");
  h.escrowCap = {
    ...h.escrowCap,
    held: true,
    holdReason: "ASSET_LIABILITY_MISMATCH",
    freshness: { held: true, code: "ESCROW_NODE_TIMEOUT", reason: "The public network read timed out." },
  };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshEscrowCaps();
  });
  assertNoBounce(baseRects, await snapRects(), "escrow:held-again");
  h.networkStatus = undefined;

  await pageEscrow.locator("#addToCartBtn").click();
  await pageEscrow.locator("#advancedLink").click();
  await pageEscrow.locator("#floatingCartBtn").click();
  await expect(pageEscrow.locator("#floatingCartEscrowStatus")).toBeVisible();
  await expect(pageEscrow.locator("#floatingCartEscrowStatus")).toContainText("wait to send POA until checkout reopens");
  // Floating cart panel also stays vertically stationary across network & escrow transitions
  const snapFloat = () => pageEscrow.evaluate(() => {
    const pick = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10 };
    };
    return {
      panel: pick("#floatingCartPanel"),
      escrow: pick("#floatingCartEscrowStatus"),
      meta: pick("#floatingHandoffMeta"),
      prompt: pick("#floatingCartPrompt"),
      status: pick("#floatingCartStatus"),
    };
  });
  const baseFloat = await snapFloat();
  h.networkStatus = { level: "down", hold: true, message: "🔴 PoA network Down — actions held", livePoA: false };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshNetworkStatus();
  });
  await expect(pageEscrow.locator("#floatingCartStatus")).toContainText("Held until the PoA network is back");
  await expect(pageEscrow.locator("#copyCheckoutBtn")).toBeEnabled();
  await expect(pageEscrow.locator("#copyCartPrompt")).toBeEnabled();
  assertNoBounce(baseFloat, await snapFloat(), "floating:network-down");
  h.networkStatus = { level: "online", hold: false, message: "🟢 PoA network Online", livePoA: false };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshNetworkStatus();
  });
  await expect(pageEscrow.locator("#floatingCartStatus")).toHaveText("");
  assertNoBounce(baseFloat, await snapFloat(), "floating:network-online");
  h.networkStatus = undefined;
  // Escrow paused (ESCROW_PROTOCOL_CHANGED) + Wait Time telemetry: copy still works and includes auto-unpause + telemetry check-back stat.
  h.escrowMarket = {
    items: [],
    telemetry: {
      waitTime: {
        averageMs: 20 * 60_000,
        averageMinutes: 20,
        purchaseAverageMs: 5 * 60_000,
        purchaseAverageMinutes: 5,
        purchaseSamples: 6,
        saleAverageMs: 35 * 60_000,
        saleAverageMinutes: 35,
        saleSamples: 6,
        totalSamples: 12,
        windowPerType: 50,
      },
    },
    serverTime: Date.now(),
  };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    await (await import("/ui-poll.js" + q)).refreshEscrowMarket();
  });
  await expect(pageEscrow.locator("#copyCheckoutBtn")).toBeEnabled();
  await pageEscrow.locator("#copyCheckoutBtn").click();
  const pausedCopied = await pageEscrow.locator("#floatingCartPrompt").innerText();
  assert.match(pausedCopied, /CHECKOUT TEMPORARILY PAUSED/);
  assert.match(pausedCopied, /run the steps below automatically/);
  assert.match(pausedCopied, /Latest Wait Time is 20 Minutes/);
  assert.match(pausedCopied, /Purchases: 5 min \(6\)/);
  assert.match(pausedCopied, /Sales: 35 min \(6\)/);
  assert.match(pausedCopied, /Check back in ~5 min/);
  h.escrowMarket = undefined;
  await pageEscrow.locator("#floatingCartClose").click();

  // Manage domains (#escrowHeld) and /d/<name> (#escrowDomain) stay stationary across escrow hold toggles
  await pageEscrow.locator("#tabEscrow").click();
  await expect(pageEscrow.locator("#escrowHeld")).toBeVisible();
  const snapEscrowTab = () => pageEscrow.evaluate(() => {
    window.scrollTo(0, 0);
    const pick = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10 };
    };
    return { held: pick("#escrowHeld"), footer: pick("#siteFooter") };
  });
  const baseEscrowTab = await snapEscrowTab();
  h.escrowCap = { ...h.escrowCap, held: false, holdReason: null, freshness: { held: false, code: null, reason: null } };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    const { ui } = await import("/ui-state.js" + q);
    await ui.escrowUI?.refresh?.();
  });
  await expect(pageEscrow.locator("#escrowHeld")).toContainText("🟢 POA payments open");
  assertNoBounce(baseEscrowTab, await snapEscrowTab(), "escrowTab:open");
  h.escrowCap = {
    ...h.escrowCap,
    held: true,
    holdReason: "Network freshness or verification is held. The public network read timed out. Payments stay held.",
    freshness: { held: true, code: "ESCROW_NODE_TIMEOUT", reason: "The public network read timed out." },
  };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    const { ui } = await import("/ui-state.js" + q);
    await ui.escrowUI?.refresh?.();
  });
  await expect(pageEscrow.locator("#escrowHeld")).toContainText("⏸️");
  assertNoBounce(baseEscrowTab, await snapEscrowTab(), "escrowTab:held");

  await pageEscrow.goto(`${h.url}/d/alpha`);
  await pageEscrow.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageEscrow.locator("#escrowDomain > h3")).toHaveText("🪙 Escrow Sales & Auctions");
  await expect(pageEscrow.locator("#escrowDomain")).toContainText(/Not currently listed for POA escrow|POA payments held/);
  const snapDomain = () => pageEscrow.evaluate(() => {
    window.scrollTo(0, 0);
    const pick = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top * 10) / 10, height: Math.round(r.height * 10) / 10 };
    };
    return { domainEscrow: pick("#escrowDomain"), footer: pick("#siteFooter") };
  });
  const baseDomain = await snapDomain();
  h.escrowCap = { ...h.escrowCap, held: false, holdReason: null, freshness: { held: false, code: null, reason: null } };
  await pageEscrow.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    const { ui } = await import("/ui-state.js" + q);
    await ui.escrowUI?.refresh?.();
  });
  await expect(pageEscrow.locator("#escrowDomain")).toContainText("Custodial payments");
  assertNoBounce(baseDomain, await snapDomain(), "domain:escrow-open");
  await pageEscrow.goto(h.url);
  await pageEscrow.waitForFunction(() => document.body.dataset.registryStatus === "ready");

  // Verbose freshness hold boilerplate is collapsed to one crisp reason with no duplication
  h.escrowCap = {
    ...h.escrowCap,
    held: true,
    holdReason: "Network freshness or verification is held. The network reading is stale or inconsistent. Payments stay held.",
    freshness: {
      held: true,
      code: "ESCROW_STALE",
      reason: "Network freshness or verification is held. The network reading is stale or inconsistent. Payments stay held.",
    },
  };
  await pageEscrow.reload();
  await pageEscrow.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageEscrow.locator("#cartEscrowStatus .cart-escrow-title")).toHaveText("⏸️ POA checkout paused");
  await expect(pageEscrow.locator("#cartEscrowStatus .cart-escrow-reason")).toHaveText("PoA network status is stale.");
  await expect(pageEscrow.locator("#cartEscrowStatus")).not.toContainText("Network freshness or verification is held");
  await expect(pageEscrow.locator("#cartEscrowStatus")).not.toContainText("Payments stay held");

  h.escrowCap = {
    ...h.escrowCap,
    held: false,
    holdReason: null,
    freshness: { held: false, code: null, reason: null },
  };
  await pageEscrow.reload();
  await pageEscrow.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageEscrow.locator("#cartEscrowStatus")).toContainText("🟢 POA checkout open");
  assert.deepEqual(errorsEscrow, []);
  await ctxEscrow.close();

  // 5. Shortened PoA address display (first 5 + "..." + last 4) + copy icon across views & escrow
  const sampleOwner = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const sampleEscrow = "poa1K9mN3pQ7rS2tU5vW8xY4zA6bC1dE3fG5hJ7kL9mN2p";
  const sampleDeedId = "a".repeat(64);
  const sampleReceiptId = "b".repeat(64);
  const sampleAuctionId = "c".repeat(64);
  h.payload.state.names.addrcheck = { name: "addrcheck", generation: 1, activeId: sampleDeedId, auctionId: null, version: 1 };
  h.payload.state.deeds[sampleDeedId] = {
    id: sampleDeedId,
    name: "addrcheck",
    parentId: null,
    generation: 1,
    owner: sampleOwner,
    version: 1,
    ownerVersion: 1,
    rights: { kind: "permanent" },
    records: [{ type: "poa", address: sampleOwner }],
    metadata: [{ cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }],
  };
  h.payload.state.balances[sampleOwner] = { POA: "500" };
  h.payload.state.receipts[sampleReceiptId] = {
    intentId: sampleReceiptId,
    requestId: "req-addr-check",
    sequence: 99,
    time: h.payload.state.time,
    status: "succeeded",
    signer: sampleOwner,
    result: { deedId: sampleDeedId },
  };
  h.payload.state.auctions[sampleAuctionId] = {
    id: sampleAuctionId,
    name: "addrcheck",
    status: "cancelled",
    reserve: "100",
    asset: "POA",
    openAt: h.payload.state.time - 100,
    window: 60,
    quiet: 60,
    high: null,
    version: 1,
  };
  h.payload.state.credits.addrcheck = { amount: "25", payer: sampleOwner, auctionId: sampleAuctionId, asset: "POA", version: 1 };
  h.escrowCap = { ...h.escrowCap, address: sampleEscrow };

  const ctxAddr = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctxAddr.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pageAddr = await ctxAddr.newPage();
  const errorsAddr = [];
  pageAddr.on("pageerror", (e) => errorsAddr.push(e.message));
  await pageAddr.route("https://**", (r) => r.abort());
  await pageAddr.goto(h.url + "/?q=addrcheck");
  await pageAddr.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageAddr.locator("#termsAgreeBtn").click();

  // Search result shows shortened owner + copy icon that copies full owner address
  await expect(pageAddr.locator("#searchResult .poa-addr-text")).toHaveText("poa1j...piRf");
  assert.equal((await pageAddr.locator("#searchResult").innerText()).includes(sampleOwner), false);
  await pageAddr.locator("#searchResult .poa-copy-btn").click();
  assert.equal(await pageAddr.evaluate(() => navigator.clipboard.readText()), sampleOwner);
  await expect(pageAddr.locator("#searchResult .poa-copy-btn")).toHaveClass(/is-copied/);

  // Explore tab: Names, Record, History, Balances all shorten & copy full address
  await pageAddr.locator("#tabExplore").click();
  for (const [tabSel, sel] of [["#exploreTabNames", "#names"], ["#exploreTabHistory", "#history"], ["#exploreTabBalances", "#balances"]]) {
    await pageAddr.locator(tabSel).click();
    const text = await pageAddr.locator(sel).innerText();
    assert.equal(text.includes(sampleOwner), false, `${sel} must not show unshortened PoA address`);
    assert.ok(text.includes("poa1j...piRf"), `${sel} must show shortened PoA address`);
    const btn = pageAddr.locator(`${sel} .poa-copy-btn`).first();
    await btn.click();
    assert.equal(await pageAddr.evaluate(() => navigator.clipboard.readText()), sampleOwner);
  }

  // Escrow tab: #escrowLimits shortens escrow address (no site actions -> POAScan in new window) + copies full address
  await pageAddr.locator("#tabEscrow").click();
  const escrowLimitsLink = pageAddr.locator("#escrowLimits a.poa-addr-text");
  await expect(escrowLimitsLink).toHaveText("poa1K...mN2p");
  await expect(escrowLimitsLink).toHaveAttribute("href", `https://poascan.io/address/${sampleEscrow}`);
  await expect(escrowLimitsLink).toHaveAttribute("target", "_blank");
  await expect(escrowLimitsLink).toHaveAttribute("rel", "noopener noreferrer");
  assert.equal((await pageAddr.locator("#escrowLimits").innerText()).includes(sampleEscrow), false);
  await pageAddr.locator("#escrowLimits .poa-copy-btn").click();
  assert.equal(await pageAddr.evaluate(() => navigator.clipboard.readText()), sampleEscrow);

  // Domain page -> Owner profile page shorten & copy full address; on Owner profile, abbreviated address links to POAScan in a new window
  await pageAddr.goto(h.url + "/d/addrcheck");
  await pageAddr.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageAddr.locator("#domainOwner a.poa-addr-text")).toHaveText("poa1j...piRf");
  await expect(pageAddr.locator("#domainOwner a.poa-addr-text")).toHaveAttribute("href", `/p/${sampleOwner}`);
  await pageAddr.locator("#domainOwner .poa-copy-btn").click();
  assert.equal(await pageAddr.evaluate(() => navigator.clipboard.readText()), sampleOwner);
  await pageAddr.locator("#domainOwner a.poa-addr-text").click();
  await expect(pageAddr.locator("#ownerMain")).toBeVisible();
  const ownerPageAddrLink = pageAddr.locator("#ownerPrincipal a.poa-addr-text");
  await expect(ownerPageAddrLink).toHaveText("poa1j...piRf");
  await expect(ownerPageAddrLink).toHaveAttribute("href", `https://poascan.io/address/${sampleOwner}`);
  await expect(ownerPageAddrLink).toHaveAttribute("target", "_blank");
  await expect(ownerPageAddrLink).toHaveAttribute("rel", "noopener noreferrer");
  assert.equal((await pageAddr.locator("#ownerPrincipal").innerText()).includes(sampleOwner), false);
  await pageAddr.locator("#ownerPrincipal .poa-copy-btn").click();
  assert.equal(await pageAddr.evaluate(() => navigator.clipboard.readText()), sampleOwner);

  assert.deepEqual(errorsAddr, []);
  await ctxAddr.close();

  // 6. Search autofill/dropdown + auto-add, clean cart items, cart-owned prefill,
  //    Manage this domain button, Profile v1 editor + avatar upload + /d/<name> view,
  //    and reorganized Escrow Signed Request steps + ℹ️ help icons.
  const ctxUx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctxUx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pageUx = await ctxUx.newPage();
  const errorsUx = [];
  pageUx.on("pageerror", (e) => errorsUx.push(e.message));
  await pageUx.route("https://**", (r) => r.abort());
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAIAAAA8r+mnAAAAIklEQVR4nGNg+M/A8J+BgYGBkYGBgYmBgYGBiYGBgQEAQhgBA9N0j98AAAAASUVORK5CYII=",
    "base64",
  );
  const mockAvatarCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  await pageUx.route("**/v1/media/upload", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cid: mockAvatarCid,
        uri: `ipfs://${mockAvatarCid}`,
        mediaUrl: `/v1/media/${mockAvatarCid}`,
        contentType: "image/png",
        bytes: samplePng.length,
        r2Stored: true,
        ipfsPinned: true,
      }),
    });
  });
  await pageUx.route(`**/v1/media/${mockAvatarCid}`, async (route) => {
    await route.fulfill({ status: 200, contentType: "image/png", body: samplePng });
  });
  await pageUx.route("**/v1/media/domain/moon", async (route) => {
    await route.fulfill({ status: 200, contentType: "image/png", body: samplePng });
  });

  await pageUx.goto(h.url + "/");
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageUx.locator("#termsAgreeBtn").click();

  // (a) Autofill + dropdown + click auto-adds to cart
  await pageUx.locator("#searchInput").fill("agen");
  await expect(pageUx.locator("#searchAutofill")).toHaveText("agent ⇥");
  await expect(pageUx.locator("#searchSuggestions")).toBeVisible();
  await pageUx.locator("#searchSuggestions [role='option']", { hasText: "agent" }).first().click();
  await expect(pageUx.locator("#cartCount")).toHaveText("1");
  await expect(pageUx.locator("#cartList")).toContainText("agent");

  // (b) Clean POA cart item copy (no "Buy with POA · standard root", no "Buy \"agent\" for 100 POA with POA checkout.")
  const inlineCartText = await pageUx.locator("#cartList").innerText();
  assert.ok(inlineCartText.includes("🪙 100 POA · Standard root"), inlineCartText);
  assert.equal(inlineCartText.includes("Buy with POA"), false, inlineCartText);
  assert.equal(inlineCartText.includes("with POA checkout."), false, inlineCartText);

  // Check button also auto-adds in POA-only mode
  await pageUx.locator("#searchInput").fill("lunar");
  await pageUx.locator("#searchBtn").click();
  await expect(pageUx.locator("#cartCount")).toHaveText("2");

  // Floating cart also uses clean price + type copy
  await pageUx.locator("#advancedLink").click();
  await pageUx.locator("#floatingCartBtn").click();
  const floatCartText = await pageUx.locator("#floatingCartList").innerText();
  assert.ok(floatCartText.includes("🪙 100 POA · Standard root"), floatCartText);
  assert.equal(floatCartText.includes("Buy with POA"), false, floatCartText);
  await pageUx.locator("#floatingCartClose").click();

  // (c) Settled cart items identify owner, prefill Manage domains, and drive the live
  //     Manage domains inventory badge (increases on acquisition, decreases on sale/transfer).
  await expect(pageUx.locator("#managedDomainsBadge")).toBeHidden();
  await expect(pageUx.locator("#listingsCountBadge")).toBeHidden();
  const buyerOwner = "poa1Buyer9mN3pQ7rS2tU5vW8xY4zA6bC1dE3fG5hJ7kL9mN";
  const otherOwner = "poa1Other2aB4cD6eF8gH1jK3mN5pQ7rS9tU2vW4xY6zA8b";
  const agentDeedId = "d".repeat(64);
  const lunarDeedId = "e".repeat(64);
  const solarDeedId = "9".repeat(64);
  const rightsHash = "f".repeat(64);
  // Partial settlement first (1 of 2 cart items settled) -> badge lights up with 🌱1
  h.payload.state.names.agent = { name: "agent", generation: 1, activeId: agentDeedId, auctionId: null, version: 1 };
  h.payload.state.deeds[agentDeedId] = {
    id: agentDeedId, name: "agent", parentId: null, generation: 1, owner: buyerOwner,
    version: 1, ownerVersion: 1, rights: { kind: "permanent" }, rightsHash, records: [],
    metadata: [{ cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }],
  };
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#managedDomainsBadge")).toBeVisible();
  await expect(pageUx.locator("#managedDomainsBadge")).toHaveText("🌱1");
  await expect(pageUx.locator("#cartCount")).toHaveText("1");
  await pageUx.locator("#floatingCartBtn").click();
  await expect(pageUx.locator("#floatingCartNotice")).toBeVisible();
  await expect(pageUx.locator("#floatingCartNotice")).toContainText("Purchased & auto-cleared from cart (agent)");
  await pageUx.locator("#floatingCartCloseBottom").click();
  await expect(pageUx.locator("#floatingCartPanel")).toBeHidden();
  const manageBadgeGeom = await pageUx.evaluate(() => {
    const tab = document.getElementById("tabEscrow").getBoundingClientRect();
    const badge = document.getElementById("managedDomainsBadge").getBoundingClientRect();
    const fontSize = parseFloat(getComputedStyle(document.getElementById("managedDomainsBadge")).fontSize);
    return {
      dots: document.querySelectorAll(".tab-dot").length,
      inRightHalf: (badge.left + badge.right) / 2 > (tab.left + tab.right) / 2,
      inTopHalf: (badge.top + badge.bottom) / 2 < (tab.top + tab.bottom) / 2,
      insideTab: badge.left >= tab.left - 1 && badge.right <= tab.right + 1 && badge.top >= tab.top - 1 && badge.bottom <= tab.bottom + 1,
      fontSize,
      height: badge.height,
    };
  });
  assert.equal(manageBadgeGeom.dots, 0);
  assert.ok(manageBadgeGeom.inRightHalf && manageBadgeGeom.inTopHalf && manageBadgeGeom.insideTab && manageBadgeGeom.fontSize >= 12 && manageBadgeGeom.height >= 20, JSON.stringify(manageBadgeGeom));

  // Full settlement (both cart items settled) -> badge ticks up to 🌱2, cart auto-clears to 0, and shows all-registered banner
  h.payload.state.names.lunar = { name: "lunar", generation: 1, activeId: lunarDeedId, auctionId: null, version: 1 };
  h.payload.state.deeds[lunarDeedId] = {
    id: lunarDeedId, name: "lunar", parentId: null, generation: 1, owner: buyerOwner,
    version: 1, ownerVersion: 1, rights: { kind: "permanent" }, rightsHash, records: [],
    metadata: [{ cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }],
  };
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageUx.locator("#tabFind").click();
  await expect(pageUx.locator("#cartCount")).toHaveText("0");
  await expect(pageUx.locator("#cartOwnedNotice")).toBeVisible();
  await expect(pageUx.locator("#cartOwnedNotice")).toContainText("All names in your cart are now registered and auto-cleared (agent, lunar)");
  assert.equal(await pageUx.locator("#manageOwner").inputValue(), buyerOwner);
  await expect(pageUx.locator("#managedDomainsBadge")).toHaveText("🌱2");

  // Acquiring a 3rd domain increases the badge to 🌱3; losing domains decreases it to 🌱1 and hides at 0
  h.payload.state.names.solar = { name: "solar", generation: 1, activeId: solarDeedId, auctionId: null, version: 1 };
  h.payload.state.deeds[solarDeedId] = {
    id: solarDeedId, name: "solar", parentId: null, generation: 1, owner: buyerOwner,
    version: 1, ownerVersion: 1, rights: { kind: "permanent" }, rightsHash, records: [],
    metadata: [{ cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }],
  };
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#managedDomainsBadge")).toHaveText("🌱3");

  // Transfer 2 domains away -> badge decreases to 🌱1
  h.payload.state.deeds[solarDeedId].owner = otherOwner;
  h.payload.state.deeds[lunarDeedId].owner = otherOwner;
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#managedDomainsBadge")).toHaveText("🌱1");

  // Transfer final domain away -> badge hides (0 owned), then restore buyerOwner for remaining checks
  h.payload.state.deeds[agentDeedId].owner = otherOwner;
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#managedDomainsBadge")).toBeHidden();
  await expect(pageUx.locator("#listingsCountBadge")).toBeHidden();

  delete h.payload.state.names.solar;
  delete h.payload.state.deeds[solarDeedId];
  h.payload.state.deeds[agentDeedId].owner = buyerOwner;
  h.payload.state.deeds[lunarDeedId].owner = buyerOwner;
  await pageUx.reload();
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageUx.locator("#tabFind").click();
  await expect(pageUx.locator("#managedDomainsBadge")).toHaveText("🌱2");

  // (d) Gear-only manage icon button on sold search result navigates to Manage domains & opens profile editor
  await pageUx.locator("#searchInput").fill("agent");
  await pageUx.locator("#searchBtn").click();
  await expect(pageUx.locator("#searchResult")).not.toContainText("Manage this domain");
  const searchManageGear = pageUx.locator('#searchResult button.manage-domain-gear[aria-label="Manage agent"]');
  await expect(searchManageGear).toHaveText("⚙️");
  await searchManageGear.click();
  await expect(pageUx.locator("#escrowSection")).toBeVisible();
  await expect(pageUx.locator("#manageOwnerNotice")).toBeVisible();
  const agentCard = pageUx.locator('#manageNames article[data-domain-name="agent"]');
  await expect(agentCard).toBeVisible();
  await expect(agentCard.locator("details.profile-editor")).toHaveAttribute("open", "");
  await expect(agentCard.locator("details.profile-editor summary")).toHaveText("🪪 Public profile");
  await expect(agentCard.locator(".profile-public-notice")).toContainText("public");
  assert.equal(/(IPFS|R2)/.test(await agentCard.locator(".profile-public-notice").innerText()), false);
  await expect(agentCard.locator(".profile-upload-row button")).toHaveText("📤 Upload");

  // (e) Profile v1 editor: EIP-55 checksum fix, BTC mainnet, bio, image upload,
  //     square header avatar live update, and live Agent prompt window with familiar buttons
  await expect(pageUx.locator("#managePromptPanel")).toBeVisible();
  const initialHeaderAvatarBox = await agentCard.locator("h3 .domain-header-avatar").boundingBox();
  assert.ok(initialHeaderAvatarBox && Math.abs(initialHeaderAvatarBox.width - initialHeaderAvatarBox.height) < 1, "Manage header avatar must be square");
  assert.equal(await pageUx.locator("#escrowPayer").inputValue(), buyerOwner);
  await expect(agentCard.locator('button[aria-label="Sell: agent"]')).toBeVisible();
  await expect(agentCard.locator('button[aria-label="Sell: agent"]')).toHaveText("🏷️ Sell");
  await expect(agentCard.locator('button[aria-label="Auction: agent"]')).toBeVisible();
  await expect(agentCard.locator('button[aria-label="Auction: agent"]')).toHaveText("🔨 Auction");
  await agentCard.locator('input[data-profile-field="btc"]').fill("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
  await agentCard.locator('input[data-profile-field="eth"]').fill("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed");
  await expect(agentCard.locator(".profile-eth-fix")).toBeVisible();
  await agentCard.locator(".profile-eth-fix button").click();
  assert.equal(
    await agentCard.locator('input[data-profile-field="eth"]').inputValue(),
    "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  );
  await agentCard.locator('textarea[data-profile-field="description"]').fill("Agent bio https://minepoa.com <script>alert(1)</script>");
  // Live Agent Prompt window updates automatically from fields interacted with above (before clicking Copy!)
  await expect(pageUx.locator("#managePrompt")).toContainText("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  await expect(pageUx.locator("#managePrompt")).toContainText("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
  await expect(pageUx.locator("#copyManagePrompt")).toBeEnabled();
  await expect(pageUx.locator("#downloadManageJSON")).toBeEnabled();
  await expect(pageUx.locator("#clearManagePrompt")).toBeEnabled();
  await agentCard.locator('input[type="file"]').setInputFiles({
    name: "avatar.png",
    mimeType: "image/png",
    buffer: samplePng,
  });
  await expect(agentCard.locator(".profile-upload-row")).toContainText("Image uploaded");
  assert.equal(await agentCard.locator('input[data-profile-field="image"]').inputValue(), `ipfs://${mockAvatarCid}`);
  await expect(agentCard.locator("h3 .domain-header-avatar img")).toHaveAttribute("src", `/v1/media/${mockAvatarCid}`);
  await expect(pageUx.locator("#managePrompt")).toContainText(`ipfs://${mockAvatarCid}`);
  await agentCard.getByRole("button", { name: /Copy profile prompt for my agent/ }).click();
  const profilePrompt = await pageUx.locator("#managePrompt").textContent();
  assert.match(profilePrompt, /poa-domains\.profile\.v1/);
  assert.match(profilePrompt, /setMetadata/);
  assert.match(profilePrompt, /0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed/);
  assert.match(profilePrompt, /bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4/);
  assert.equal((await pageUx.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"), profilePrompt);

  // Familiar Clear button clears the preview window & disables Copy/Download
  await pageUx.locator("#clearManagePrompt").click();
  await expect(pageUx.locator("#copyManagePrompt")).toBeDisabled();
  await expect(pageUx.locator("#downloadManageJSON")).toBeDisabled();

  // Clicking "Auction" on an available held domain populates My POA with auto-filled POA address,
  // domain name, active "open" auction command, and live updates when amount changes!
  await pageUx.locator('#manageNames button[aria-label="Auction: lunar"]').click();
  assert.equal(await pageUx.locator("#escrowPayer").inputValue(), buyerOwner);
  assert.equal(await pageUx.locator("#escrowName").inputValue(), "lunar");
  await expect(pageUx.locator("#escrowPrompt")).toContainText('"action": "open"');
  await expect(pageUx.locator("#escrowPrompt")).toContainText('"name": "lunar"');
  await expect(pageUx.locator("#escrowPrompt")).toContainText("Sale & auction notice");
  await expect(pageUx.locator("#downloadEscrowJSON")).toBeEnabled();
  await expect(pageUx.locator("#clearEscrowPrompt")).toBeEnabled();
  await pageUx.locator("#escrowAmount").fill("325");
  await expect(pageUx.locator("#escrowPrompt")).toContainText('"reserve": "325.000000"');
  await pageUx.locator("#clearEscrowPrompt").click();
  await expect(pageUx.locator("#downloadEscrowJSON")).toBeDisabled();
  await expect(pageUx.locator("#clearEscrowPrompt")).toBeDisabled();

  // (f) Reorganized Escrow Signed Request workflow with steps + ℹ️ popovers & clean Manage domains (no inline parentheses)
  await expect(pageUx.locator('#escrowPayments .escrow-step[data-step="1"] h3')).toContainText("1. Pick an action");
  await expect(pageUx.locator('#escrowPayments .escrow-step[data-step="2"] h3')).toContainText("2. Copy the prompt to your agent");
  await expect(pageUx.locator('#escrowPayments .escrow-step[data-step="3"] h3')).toContainText("3. Paste & submit");
  assert.equal((await pageUx.locator("#escrowPayments").innerText()).includes("Signed request — public command and signature only"), false);
  for (const sel of [
    "#manageOwnerLabelRow label",
    "#manageOwnerNotice > span:first-child",
    '#manageNames article[data-domain-name="agent"] .profile-form label',
    "#escrowPayments .escrow-grid label",
    "#escrowBalanceNote > span:first-child",
  ]) {
    const texts = await pageUx.locator(sel).allInnerTexts();
    assert.ok(texts.length > 0, `Expected visible elements for ${sel}`);
    for (const t of texts) {
      assert.equal(/[()]/.test(t), false, `Parenthetical text should live in ℹ️ popover, not ${sel}: ${t}`);
    }
  }
  // Pre-listing warning lives in ℹ️ info popovers, not as inline banners on unlisted cards / Step 1
  await expect(pageUx.locator('#manageNames article[data-domain-name="agent"] .sale-fields-warning')).toHaveCount(0);
  await expect(pageUx.locator("#escrowListingFieldWarning")).toHaveCount(0);
  await expect(pageUx.locator("#manageOwnerNotice .inline-info, #help-manage-owner-notice")).toHaveCount(0);
  await pageUx.locator("#help-manage-owner-field").click();
  await expect(pageUx.locator("#info-manage-owner-field")).toBeVisible();
  await expect(pageUx.locator("#info-manage-owner-field")).toContainText("Prefilled from a settled name in your cart.");
  await pageUx.keyboard.press("Escape");
  await pageUx.locator("#help-escrow-name-field").click();
  await expect(pageUx.locator("#info-escrow-name-field")).toBeVisible();
  await expect(pageUx.locator("#info-escrow-name-field")).toContainText("POA listing");
  await pageUx.keyboard.press("Escape");
  await pageUx.locator("#help-escrow-balance-info").click();
  await expect(pageUx.locator("#info-escrow-balance-info")).toBeVisible();
  await pageUx.keyboard.press("Escape");
  await pageUx.locator("#help-escrow-step-3").click();
  await expect(pageUx.locator("#info-escrow-step-3")).toBeVisible();
  await pageUx.keyboard.press("Escape");

  // (g) Committed profile v1 renders safely on /d/agent (avatar + bio as plain text + Manage button)
  const committedDoc = {
    schema: "poa-domains.profile.v1",
    version: 1,
    name: "agent",
    rightsHash,
    poa: buyerOwner,
    btc: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    eth: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    description: "Agent bio https://minepoa.com <script>alert(1)</script>",
    image: `ipfs://${mockAvatarCid}`,
  };
  h.payload.state.deeds[agentDeedId].metadata = [{ cid: mockAvatarCid, document: committedDoc }];
  await pageUx.goto(h.url + "/d/agent?q=agent");
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#domainStatus")).toBeHidden();
  await expect(pageUx.locator("#domainOwner")).not.toContainText("Permanent registry rights");
  await expect(pageUx.locator("#domainOwner")).not.toContainText("not proof of native-chain ownership");
  await expect(pageUx.locator("#domainCopyLink")).toBeVisible();
  await expect(pageUx.locator("#domainCopyLink")).toHaveText("🔗");
  await expect(pageUx.locator("#domainCopyLink")).toHaveAttribute("aria-label", "Copy link for agent");
  await pageUx.locator("#domainCopyLink").click();
  assert.equal(await pageUx.evaluate(() => navigator.clipboard.readText()), `${h.url}/d/agent`);
  await expect(pageUx.locator("#domainProfile")).toBeVisible();
  await expect(pageUx.locator("#domainProfile")).not.toContainText("Public profile");
  await expect(pageUx.locator("#domainTitle .domain-header-avatar img")).toHaveAttribute("src", `/v1/media/${mockAvatarCid}`);
  const domainHeaderAvatarBox = await pageUx.locator("#domainTitle .domain-header-avatar").boundingBox();
  assert.ok(domainHeaderAvatarBox && Math.abs(domainHeaderAvatarBox.width - domainHeaderAvatarBox.height) < 1, "/d/<name> header avatar must be square");
  assert.equal(await pageUx.locator("#domainProfile img.domain-avatar").count(), 0);
  await expect(pageUx.locator("#domainProfile .domain-profile-bio")).toHaveText("Agent bio https://minepoa.com <script>alert(1)</script>");
  assert.equal(await pageUx.locator("#domainProfile script").count(), 0);
  await expect(pageUx.locator("#domainProfile")).toContainText("0x5aAe...eAed");
  await expect(pageUx.locator("#domainProfile")).toContainText("bc1qw5...f3t4");
  // Avatar link and Content ID are folded inside inline "🧬 More" until unfolded
  await expect(pageUx.locator("#domainProfile details.domain-more > summary")).toHaveText("🧬 More");
  await expect(pageUx.locator("#domainProfile details.domain-more code").first()).toBeHidden();
  await pageUx.locator("#domainProfile details.domain-more > summary").click();
  await expect(pageUx.locator("#domainProfile details.domain-more")).toContainText(`ipfs://${mockAvatarCid}`);
  await expect(pageUx.locator("#domainProfile details.domain-more")).toContainText("Content ID:");
  await pageUx.locator('#domainProfile button[aria-label="Copy ETH address for agent"]').click();
  assert.equal(await pageUx.evaluate(() => navigator.clipboard.readText()), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  await pageUx.locator('#domainProfile button[aria-label="Copy BTC address for agent"]').click();
  assert.equal(await pageUx.evaluate(() => navigator.clipboard.readText()), "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4");
  await expect(pageUx.locator('#domainActions button[aria-label="Manage agent"]')).toBeVisible();

  // (h) Committed https:// avatar renders same-origin on the domain header icon (/v1/media/domain/moon)
  //     and keeps the raw https:// avatar link & Content ID folded under inline "More"
  const moonDeedId = "9".repeat(64);
  const moonDoc = {
    schema: "poa-domains.profile.v1",
    version: 1,
    name: "moon",
    rightsHash,
    poa: buyerOwner,
    btc: null,
    eth: null,
    description: "The moon domain",
    image: "https://pub-fc606df28da84dbabc0f8782d8ab944e.r2.dev/poa-domains/moon.png",
  };
  h.payload.state.names.moon = { name: "moon", key: moonDeedId, generation: 1, activeId: moonDeedId, auctionId: null };
  h.payload.state.deeds[moonDeedId] = {
    id: moonDeedId,
    name: "moon",
    generation: 1,
    owner: buyerOwner,
    parentId: null,
    rights: { kind: "permanent" },
    rightsHash,
    version: 2,
    ownerVersion: 1,
    encumbranceVersion: 1,
    recordsVersion: 1,
    retired: false,
    lock: null,
    records: [],
    metadata: [{ cid: mockAvatarCid, document: moonDoc }],
  };
  await pageUx.goto(h.url + "/d/moon");
  await pageUx.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageUx.locator("#domainStatus")).toBeHidden();
  await expect(pageUx.locator("#domainTitle .domain-header-avatar img")).toHaveAttribute("src", "/v1/media/domain/moon");
  await expect(pageUx.locator("#domainTitle .domain-header-avatar")).toHaveClass(/has-image/);
  await expect(pageUx.locator("#domainProfile .domain-profile-bio")).toHaveText("The moon domain");
  await expect(pageUx.locator("#domainProfile details.domain-more a")).toBeHidden();
  await pageUx.locator("#domainProfile details.domain-more > summary").click();
  await expect(pageUx.locator("#domainProfile details.domain-more a")).toBeVisible();
  await expect(pageUx.locator("#domainProfile details.domain-more a")).toHaveAttribute("href", moonDoc.image);
  delete h.payload.state.names.moon;
  delete h.payload.state.deeds[moonDeedId];

  assert.deepEqual(errorsUx, []);
  await ctxUx.close();

  // 7. Footer Domains Treasury balance + direct wallet links + registered protocol domains
  //    ("escrow" & "treasury") tiled buttons + management profile fields,
  //    and Bug/Feature popup form with prefilled POA address + CAPTCHA + PoW submission.
  const escrowWallet = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
  const treasuryWallet = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const rootRights = computeRightsHash({ kind: "permanent" }, null);
  const addProtocolDeed = (name, poa, description, deedId) => {
    const meta = buildProfileWitness({ name, rightsHash: rootRights, poa, description });
    h.payload.state.names[name] = { name, key: deedId, generation: 1, activeId: deedId, auctionId: null };
    h.payload.state.deeds[deedId] = {
      id: deedId,
      name,
      generation: 1,
      owner: treasuryWallet,
      ownerVersion: 1,
      version: 1,
      parentId: null,
      rights: { kind: "permanent" },
      rightsHash: rootRights,
      expiry: null,
      renewals: 0,
      retired: false,
      metadata: [meta],
      records: [],
      recordsVersion: 0,
      lock: null,
      encumbranceVersion: 0,
    };
  };
  addProtocolDeed(
    "treasury",
    treasuryWallet,
    "Official PoA Domains Treasury wallet. Holds protocol fee revenue and reserved PoA Domains owned by the registry treasury.",
    "e1".repeat(32),
  );
  addProtocolDeed(
    "escrow",
    escrowWallet,
    "Official PoA Domains Escrow wallet. Holds buyer deposits, active POA auction bids, and checkout payouts for PoA Domains.",
    "e2".repeat(32),
  );
  h.treasury = {
    total: "201.000000",
    escrow: { address: escrowWallet, balance: "201.000000", poascanUrl: `https://poascan.io/address/${escrowWallet}` },
    treasury: { address: treasuryWallet, balance: "0.000000", poascanUrl: `https://poascan.io/address/${treasuryWallet}` },
    poascanHomeUrl: "https://poascan.io/",
    checkedAt: Date.now(),
    stale: false,
  };
  const ctxFooter = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctxFooter.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pageFooter = await ctxFooter.newPage();
  const errorsFooter = [];
  pageFooter.on("pageerror", (e) => errorsFooter.push(e.message));
  await pageFooter.route("https://**", (r) => r.abort());

  const submittedFeedback = [];
  const mockChallengeId = "a".repeat(32);
  await pageFooter.route("**/v1/feedback/challenge", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        challengeId: mockChallengeId,
        captchaUrl: `/v1/feedback/captcha/${mockChallengeId}`,
        powSalt: "test-salt-1234",
        powBits: 4,
        minDwellMs: 0,
        expiresAt: Date.now() + 600_000,
        enabled: true,
      }),
    });
  });
  await pageFooter.route(`**/v1/feedback/captcha/${mockChallengeId}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="56"><rect width="180" height="56" fill="#09131a"/><text x="20" y="36" fill="#9cffe0">K7M4P</text></svg>',
    });
  });
  await pageFooter.route("**/v1/feedback", async (route) => {
    const body = route.request().postDataJSON();
    submittedFeedback.push(body);
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        id: "fb123456",
        kind: body.kind,
        issueNumber: 114,
        issueUrl: "https://github.com/maximusmaximus/poa-domains/issues/114",
      }),
    });
  });

  await pageFooter.route("**/v1/escrow/market*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        items: [],
        telemetry: {
          waitTime: {
            averageMs: 20 * 60_000,
            averageMinutes: 20,
            purchaseAverageMs: 5 * 60_000,
            purchaseAverageMinutes: 5,
            purchaseSamples: 6,
            saleAverageMs: 35 * 60_000,
            saleAverageMinutes: 35,
            saleSamples: 6,
            totalSamples: 12,
            windowPerType: 50,
          },
        },
        serverTime: Date.now(),
      }),
    });
  });

  await pageFooter.goto(h.url + "/");
  await pageFooter.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageFooter.locator("#termsAgreeBtn").click();
  await expect(pageFooter.locator("#domainsServedFooter")).toContainText("Domains Served:");
  await expect(pageFooter.locator("#domainsServedFooter")).not.toContainText("Number of");
  await expect(pageFooter.locator("#domainsServedCount")).toHaveText("0️⃣0️⃣0️⃣0️⃣0️⃣5️⃣");
  await expect(pageFooter.locator("#domainsServedSr")).toHaveText("5");
  await expect(pageFooter.locator("#waitTimeFooter")).toContainText("Wait Time:");
  await expect(pageFooter.locator("#waitTimeValue")).toHaveText("2️⃣0️⃣ Minutes");
  await expect(pageFooter.locator("#waitTimeSr")).toHaveText("20 Minutes");
  await expect(pageFooter.locator("#waitTimeFooter")).toHaveAttribute("title", /Purchases: 5 min \(6\).*Sales: 35 min \(6\)/);
  await expect(pageFooter.locator("#siteFooter .footer-divider").first()).toBeVisible();
  await expect(pageFooter.locator("#footerCreditDivider")).toBeVisible();
  const waitBox = await pageFooter.locator("#waitTimeFooter").boundingBox();
  const servedBox = await pageFooter.locator("#domainsServedFooter").boundingBox();
  const divBox = await pageFooter.locator("#siteFooter .footer-divider").first().boundingBox();
  const linksBox = await pageFooter.locator("#siteFooter .footer-links").boundingBox();
  const creditDivBox = await pageFooter.locator("#footerCreditDivider").boundingBox();
  const creditBox = await pageFooter.locator("#siteFooter .footer-credit").boundingBox();
  assert.ok(waitBox && servedBox && divBox && waitBox.y >= servedBox.y + servedBox.height - 1, "Wait Time must sit below Domains Served");
  assert.ok(divBox.y >= waitBox.y + waitBox.height - 1, "Footer divider must sit below Wait Time");
  assert.ok(linksBox && creditDivBox && creditBox && creditDivBox.y >= linksBox.y + linksBox.height - 1 && creditBox.y >= creditDivBox.y + creditDivBox.height - 1, "Footer credit divider must sit between links and made-with credit");
  await expect(pageFooter.locator("#treasuryTotal")).toHaveText("🪙 201 POA");
  await expect(pageFooter.locator("#poascanHomeLink")).toHaveCount(0);
  await expect(pageFooter.locator('#treasuryFooter a[href="https://poascan.io/"]')).toHaveCount(0);
  await expect(pageFooter.locator("#treasuryWallets")).toBeVisible();
  const footerEscrowTile = pageFooter.locator('#treasuryWallets a.domain-tile.is-registered[href="/d/escrow"]');
  const footerTreasuryTile = pageFooter.locator('#treasuryWallets a.domain-tile.is-registered[href="/d/treasury"]');
  await expect(footerEscrowTile).toHaveText("escrow");
  await expect(footerTreasuryTile).toHaveText("treasury");
  const escrowLink = pageFooter.locator(`#treasuryWallets a[href="https://poascan.io/address/${escrowWallet}"]`);
  const treasuryLink = pageFooter.locator(`#treasuryWallets a[href="https://poascan.io/address/${treasuryWallet}"]`);
  await expect(escrowLink).toHaveText("poa1j...piRf");
  await expect(escrowLink).toHaveAttribute("target", "_blank");
  await expect(escrowLink).toHaveAttribute("rel", "noopener noreferrer");
  await expect(treasuryLink).toHaveText("poa1G...UP7N");
  await expect(treasuryLink).toHaveAttribute("target", "_blank");
  await expect(treasuryLink).toHaveAttribute("rel", "noopener noreferrer");
  await expect(pageFooter.locator("#treasuryWallets .treasury-bal")).toHaveCount(0);
  await expect(pageFooter.locator("#treasuryWallets")).not.toContainText("POA");
  await pageFooter.locator("#treasuryWallets .poa-copy-btn").first().click();
  assert.equal(await pageFooter.evaluate(() => navigator.clipboard.readText()), escrowWallet);

  // Registered domain tiled buttons & owned reserved protocol domain resolution:
  // Unregistered available name is NOT styled as a registered tile; owned "escrow" IS a tile.
  await pageFooter.locator("#searchInput").fill("freshavailableword");
  await pageFooter.locator("#searchBtn").click();
  await expect(pageFooter.locator('#searchResult a.domain-link[href="/d/freshavailableword"]')).toBeVisible();
  await expect(pageFooter.locator('#searchResult a.domain-tile[href="/d/freshavailableword"]')).toHaveCount(0);
  await pageFooter.locator("#clearCart").click();
  await pageFooter.locator("#searchInput").fill("google");
  await pageFooter.locator("#searchBtn").click();
  await expect(pageFooter.locator("#searchResult")).toContainText("Reserved");
  await expect(pageFooter.locator('#searchResult a.domain-tile[href="/d/google"]')).toHaveCount(0);
  await pageFooter.locator("#searchInput").fill("escrow");
  await pageFooter.locator("#searchBtn").click();
  await expect(pageFooter.locator("#searchResult")).toContainText("Unavailable");
  await expect(pageFooter.locator("#searchResult")).not.toContainText("OWNED (PERMANENT DEED)");
  await pageFooter.locator("#help-searchResult").click();
  await expect(pageFooter.locator("#info-searchResult")).toContainText("permanent registry deeds");
  await pageFooter.keyboard.press("Escape");
  await expect(pageFooter.locator('#searchResult a.domain-tile.is-registered[href="/d/escrow"]')).toHaveText("escrow");

  // Click the footer [escrow] tiled button -> /d/escrow shows treasury owner (-> /p/...) and escrow POA address
  await footerEscrowTile.click();
  await expect(pageFooter.locator('#domainTitle a.domain-tile.is-registered[href="/d/escrow"]')).toHaveText("escrow");
  await expect(pageFooter.locator("#domainOwner a.poa-addr-text")).toHaveText("poa1G...UP7N");
  await expect(pageFooter.locator("#domainOwner a.poa-addr-text")).toHaveAttribute("href", `/p/${treasuryWallet}`);
  await expect(pageFooter.locator("#domainProfile")).toContainText("Official PoA Domains Escrow wallet");
  // In this fixture escrowWallet also owns addrcheck (has site actions -> links to /p/...)
  await expect(pageFooter.locator("#domainProfile a.poa-addr-text")).toHaveText("poa1j...piRf");
  await expect(pageFooter.locator("#domainProfile a.poa-addr-text")).toHaveAttribute("href", `/p/${escrowWallet}`);
  await expect(pageFooter.locator('#domainActions button[aria-label="Manage escrow"]')).toHaveCount(0);
  await expect(pageFooter.locator("#domainOwnerTools")).toHaveClass(/is-manage-locked/);
  await expect(pageFooter.locator("#poaSellBtn")).toBeDisabled();
  await pageFooter.locator("#domainOwnerLockNotice button").click();
  await expect(pageFooter.locator("#manageOwner")).toBeFocused();
  await pageFooter.locator("#manageOwner").fill(treasuryWallet);
  await pageFooter.locator("#manageLookup").click();
  await expect(pageFooter.locator("#manageWorkspace")).not.toHaveClass(/is-manage-locked/);
  await expect(pageFooter.locator("#manageOwner")).toHaveValue(treasuryWallet);
  await expect(pageFooter.locator('#manageNames a.domain-tile.is-registered[href="/d/escrow"]')).toHaveText("escrow");
  await expect(pageFooter.locator('#manageNames a.domain-tile.is-registered[href="/d/treasury"]')).toHaveText("treasury");
  const escrowManageCard = pageFooter.locator('#manageNames article.card[data-domain-name="escrow"]');
  await escrowManageCard.locator("details.profile-editor summary").click();
  await expect(escrowManageCard.locator('textarea[data-profile-field="description"]')).toHaveValue(/Official PoA Domains Escrow wallet/);
  await expect(escrowManageCard.locator('input[data-profile-field="poa"]')).toHaveValue(escrowWallet);
  const treasuryManageCard = pageFooter.locator('#manageNames article.card[data-domain-name="treasury"]');
  await treasuryManageCard.locator("details.profile-editor summary").click();
  await expect(treasuryManageCard.locator('textarea[data-profile-field="description"]')).toHaveValue(/Official PoA Domains Treasury wallet/);
  await expect(treasuryManageCard.locator('input[data-profile-field="poa"]')).toHaveValue(treasuryWallet);

  // Verify footer Mine POA, Swap POA, Advanced, and Bug/Feature emoji buttons
  await expect(pageFooter.locator("#footerMinePoaLink")).toHaveAttribute("href", "https://minepoa.com/?ref=poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U");
  await expect(pageFooter.locator("#footerMinePoaLink")).toHaveAttribute("target", "_blank");
  await expect(pageFooter.locator("#footerMinePoaLink")).toHaveText("⛏️ Mine POA");
  await expect(pageFooter.locator("#footerSwapPoaLink")).toHaveAttribute("href", "https://poaswap.io/");
  await expect(pageFooter.locator("#footerSwapPoaLink")).toHaveAttribute("target", "_blank");
  await expect(pageFooter.locator("#footerSwapPoaLink")).toHaveText("🔄 Swap POA");
  await expect(pageFooter.locator("#advancedLink")).toHaveText("🛠️ Advanced");
  await expect(pageFooter.locator("#openFeedbackBtn")).toHaveText("🐛 Bug / ✨ Feature");

  // Set user's POA address in Manage domains, then open Bug/Feature modal -> prefilled automatically
  await pageFooter.locator("#tabEscrow").click();
  await pageFooter.locator("#manageOwner").fill(buyerOwner);
  await pageFooter.locator("#openFeedbackBtn").click();
  await expect(pageFooter.locator("#feedbackModal")).toBeVisible();
  assert.equal(await pageFooter.locator("#feedbackPoa").inputValue(), buyerOwner);
  await expect(pageFooter.locator("#feedbackCaptchaImg")).toBeVisible();
  await pageFooter.locator('label[for="feedbackKindFeature"]').click();
  await pageFooter.locator("#feedbackTitle").fill("Add bulk export to CSV");
  await pageFooter.locator("#feedbackDetails").fill("Would love a one-click CSV export of my managed domains.");
  await pageFooter.locator("#feedbackCaptchaAnswer").fill("K7M4P");
  await pageFooter.locator("#feedbackSubmit").click();
  await expect(pageFooter.locator("#feedbackStatus")).toContainText("Submitted to the repository for review");
  await expect(pageFooter.locator('#feedbackStatus a[href="https://github.com/maximusmaximus/poa-domains/issues/114"]')).toBeVisible();
  assert.equal(submittedFeedback.length, 1);
  assert.equal(submittedFeedback[0].kind, "feature");
  assert.equal(submittedFeedback[0].poaAddress, buyerOwner);
  assert.equal(submittedFeedback[0].captchaAnswer, "K7M4P");
  assert.match(submittedFeedback[0].powNonce, /^[0-9]+$/);
  await pageFooter.locator("#feedbackClose").click();
  await expect(pageFooter.locator("#feedbackModal")).toBeHidden();

  assert.deepEqual(errorsFooter, []);
  await ctxFooter.close();

  // 8. First-visit non-dismissible Terms modal + localStorage persistence + signed agent agreement
  const hTerms = await uiHarness("mainnet", { allowTermsAgree: true });
  hTerms.cap = h.cap;
  hTerms.payload = h.payload;
  try {
    const ctxGate = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await ctxGate.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hTerms.url });
    const pageGate = await ctxGate.newPage();
    const errorsGate = [];
    pageGate.on("pageerror", (e) => errorsGate.push(e.message));
    await pageGate.route("https://**", (r) => r.abort());
    await pageGate.goto(hTerms.url + "/");
    await pageGate.waitForFunction(() => document.body.dataset.registryStatus === "ready");

    // Modal is open, shows full-width 10-glyph emoji banner (no "Welcome to PoA Domains"), summary, key warning, Terms link, and NO close button
    await expect(pageGate.locator("#termsGateModal")).toBeVisible();
    await expect(pageGate.locator("#termsGateHeading")).toHaveAttribute("aria-label", "PoA Domains");
    await expect(pageGate.locator("#termsGateHeading")).not.toContainText(/Welcome to PoA Domains/i);
    await expect(pageGate.locator("#termsGateHeading .title-glyph")).toHaveCount(10);
    const gateBannerGeom = await pageGate.evaluate(() => {
      const m = document.querySelector("#termsGateModal");
      const b = document.querySelector("#termsGateHeading").getBoundingClientRect();
      const glyphs = [...document.querySelectorAll("#termsGateHeading .title-glyph")].map((g) => g.getBoundingClientRect());
      return {
        modalClientW: m.clientWidth,
        modalScrollW: m.scrollWidth,
        bannerW: b.width,
        inside: glyphs.every((g) => g.left >= b.left - 1 && g.right <= b.right + 1),
      };
    });
    assert.ok(Math.abs(gateBannerGeom.bannerW - gateBannerGeom.modalClientW) <= 2, `Terms banner must span modal width: ${JSON.stringify(gateBannerGeom)}`);
    assert.ok(gateBannerGeom.modalScrollW <= gateBannerGeom.modalClientW + 1 && gateBannerGeom.inside, `Terms banner glyphs must fit cleanly: ${JSON.stringify(gateBannerGeom)}`);
    await expect(pageGate.locator("#termsGateSummary")).toContainText("permanent names");
    await expect(pageGate.locator("#termsGateSummary")).not.toContainText("not a native");
    await expect(pageGate.locator("#termsNeedPoaBox")).toBeVisible();
    await expect(pageGate.locator("#termsNeedPoaBox")).toContainText("Need POA?");
    await expect(pageGate.locator("#termsMinePoaLink")).toHaveAttribute("href", "https://minepoa.com/?ref=poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U");
    await expect(pageGate.locator("#termsMinePoaLink")).toHaveAttribute("target", "_blank");
    await expect(pageGate.locator("#termsMinePoaLink")).toContainText("1) Mine it");
    await expect(pageGate.locator("#termsMinePoaLink")).toContainText("🔗");
    await expect(pageGate.locator("#termsSwapPoaLink")).toHaveAttribute("href", "https://poaswap.io/");
    await expect(pageGate.locator("#termsSwapPoaLink")).toHaveAttribute("target", "_blank");
    await expect(pageGate.locator("#termsSwapPoaLink")).toContainText("2) Swap to it");
    await expect(pageGate.locator("#termsSwapPoaLink")).toContainText("🔗");
    const needPoaGeom = await pageGate.evaluate(() => {
      const b = document.querySelector("#termsGateHeading").getBoundingClientRect();
      const s = document.querySelector("#termsGateSummary").getBoundingClientRect();
      const n = document.querySelector("#termsNeedPoaBox").getBoundingClientRect();
      return { bannerBottom: b.bottom, summaryRight: s.right, boxTop: n.top, boxLeft: n.left };
    });
    assert.ok(needPoaGeom.boxTop >= needPoaGeom.bannerBottom - 1 && needPoaGeom.boxLeft >= needPoaGeom.summaryRight - 1, `Need POA box must sit on right under banner: ${JSON.stringify(needPoaGeom)}`);
    await expect(pageGate.locator("#termsGateWarning")).toContainText("Never enter private keys");
    await expect(pageGate.locator("#termsGateLink")).toHaveAttribute("href", "/terms");
    await expect(pageGate.locator("#termsGateLink")).toHaveAttribute("target", "_blank");
    assert.equal(await pageGate.locator("#termsGateModal button", { hasText: /close|dismiss/i }).count(), 0);
    assert.equal(await pageGate.locator("#homeMain").evaluate((n) => n.inert), true);

    // Pressing Escape or clicking backdrop MUST NOT dismiss the modal
    await pageGate.keyboard.press("Escape");
    await expect(pageGate.locator("#termsGateModal")).toBeVisible();
    await pageGate.locator("#termsGateBackdrop").click({ position: { x: 8, y: 8 }, force: true });
    await expect(pageGate.locator("#termsGateModal")).toBeVisible();

    // Clicking I Agree dismisses modal, un-inerts page, and persists across reload
    await pageGate.locator("#termsAgreeBtn").click();
    await expect(pageGate.locator("#termsGateModal")).toBeHidden();
    assert.equal(await pageGate.locator("#homeMain").evaluate((n) => n.inert), false);
    await pageGate.reload();
    await pageGate.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageGate.locator("#termsGateModal")).toBeHidden();

    // Fresh visit: simplified AI agent attestation row copies agent link/prompt (no confusing input fields),
    // and direct Ed25519 POST /v1/terms/agree records agent attestation.
    await pageGate.evaluate(() => localStorage.clear());
    await pageGate.reload();
    await pageGate.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageGate.locator("#termsGateModal")).toBeVisible();
    await expect(pageGate.locator("#termsAgentRow")).toBeVisible();
    await expect(pageGate.locator("#termsAgentRow")).toContainText("AI agent attestation");
    await expect(pageGate.locator("#termsAgentCopyBtn")).toBeVisible();
    assert.equal(await pageGate.locator("#termsAgentDetails, #termsAgentActor, #termsAgentPacket, #termsAgentSubmitBtn").count(), 0);

    await pageGate.locator("#termsAgentCopyBtn").click();
    const copiedTermsPrompt = await pageGate.evaluate(() => navigator.clipboard.readText());
    assert.ok(
      copiedTermsPrompt.includes(TERMS_VERSION) &&
      copiedTermsPrompt.includes(TERMS_HASH) &&
      copiedTermsPrompt.includes("/terms") &&
      copiedTermsPrompt.includes("/v1/terms/agree"),
      `Copied AI agent attestation prompt missing expected metadata: ${copiedTermsPrompt}`,
    );
    await expect(pageGate.locator("#termsAgentStatus")).toContainText("Copied");

    const { privateKey: agentKey } = generateKeyPairSync("ed25519");
    const agentActor = nativePrincipal(agentKey);
    const signedPacket = signTermsAgreement(
      {
        domain: TERMS_DOMAIN,
        chainId: "poa-mainnet-1",
        actor: agentActor,
        termsVersion: TERMS_VERSION,
        termsHash: TERMS_HASH,
        agreed: true,
        agreedAt: Math.floor(Date.now() / 1000),
      },
      agentKey,
    );
    const agreeRes = await fetch(`${hTerms.url}/v1/terms/agree`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signedPacket),
    });
    assert.equal(agreeRes.status, 201);
    const statusCheck = await (await fetch(`${hTerms.url}/v1/terms/status?actor=${encodeURIComponent(agentActor)}`)).json();
    assert.equal(statusCheck.agreed, true);
    assert.deepEqual(errorsGate, []);
    await ctxGate.close();
  } finally {
    await hTerms.close();
  }

  // 9. POA Auctions: first-bid starts timer, live auctions icon count badge, top scroll bar "Auction started",
  //    cart highest-bid ceiling, outbid indicators in cart & auctions page, and nuanced auction copy prompt.
  const aucQueuedId = "1".repeat(64);
  const aucLiveId = "2".repeat(64);
  const sellerAddr = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const bidder1 = "poa1An2SNaVU6NYV7RBCFKnpjXra91BzPs8qm45qh2u8EeSL";
  const bidder2 = "poa1BMrTXjLwLQoxzPQGK3nfdLD9RnVsHdLHU4ikFdyYW1pb";
  const nowAuctionMs = Date.now();
  h.cap = { ...h.cap, escrow: { enabled: true } };
  h.escrowCap = { enabled: true, paused: false, held: false, address: escrowWallet, limits: { perTransaction: "250000.000000", daily: "1000000.000000" }, serverTime: nowAuctionMs };
  h.escrowMarket = {
    serverTime: nowAuctionMs,
    items: [
      {
        id: aucQueuedId, name: "vault", seller: sellerAddr, kind: "auction",
        price: "100.000000", minimumNextBid: "100.000000", status: "OPEN",
        closes: 0, window: 3600000, quiet: 3600000, createdAt: nowAuctionMs - 60000,
        startedAt: null, awaitingFirstBid: true, high: null, bidders: [], settlement: null,
        history: [{ event: "Auction queued; timer starts on first bid", at: nowAuctionMs - 60000 }],
      },
      {
        id: aucLiveId, name: "comet", seller: sellerAddr, kind: "auction",
        price: "100.000000", minimumNextBid: "220.000001", status: "OPEN",
        closes: nowAuctionMs + 3600000, window: 3600000, quiet: 3600000, createdAt: nowAuctionMs - 120000,
        startedAt: nowAuctionMs - 30000, awaitingFirstBid: false,
        high: { payer: bidder1, amount: "200.000000" }, bidders: [bidder1], settlement: null,
        history: [
          { event: "Auction queued; timer starts on first bid", at: nowAuctionMs - 120000 },
          { event: "Auction started (first bid)", at: nowAuctionMs - 30000, amount: "200.000000", payer: bidder1 },
        ],
      },
    ],
  };
  const ctxAuc = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctxAuc.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pageAuc = await ctxAuc.newPage();
  const errorsAuc = [];
  pageAuc.on("pageerror", (e) => errorsAuc.push(e.message));
  await pageAuc.route("https://**", (r) => r.abort());
  await pageAuc.goto(h.url);
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageAuc.locator("#termsAgreeBtn").click();

  // Top Auctions tab badge shows live/waiting counts from home ("1/1": 1 live "comet", 1 waiting "vault")
  await expect(pageAuc.locator("#liveAuctionsBadge")).toBeVisible();
  await expect(pageAuc.locator("#liveAuctionsBadge")).toHaveText("1/1");
  await expect(pageAuc.locator("#liveAuctionsBadge")).toHaveAttribute("title", "1 live auction / 1 waiting to be auctioned");
  for (const [vw, minFont, minH] of [[1280, 12, 20], [390, 10, 16]]) {
    await pageAuc.setViewportSize({ width: vw, height: 860 });
    const g = await pageAuc.evaluate(() => {
      const tab = document.getElementById("tabAuctions").getBoundingClientRect();
      const badge = document.getElementById("liveAuctionsBadge").getBoundingClientRect();
      const fontSize = parseFloat(getComputedStyle(document.getElementById("liveAuctionsBadge")).fontSize);
      return {
        dots: document.querySelectorAll(".tab-dot").length,
        inRightHalf: (badge.left + badge.right) / 2 > (tab.left + tab.right) / 2,
        inTopHalf: (badge.top + badge.bottom) / 2 < (tab.top + tab.bottom) / 2,
        insideTab: badge.left >= tab.left - 1 && badge.right <= tab.right + 1 && badge.top >= tab.top - 1 && badge.bottom <= tab.bottom + 1,
        fontSize,
        height: badge.height,
      };
    });
    assert.equal(g.dots, 0);
    assert.ok(g.inRightHalf && g.inTopHalf && g.insideTab && g.fontSize >= minFont && g.height >= minH, `vw=${vw} ` + JSON.stringify(g));
  }
  await pageAuc.setViewportSize({ width: 1280, height: 860 });
  // Top scroll bar announces "comet" started and does NOT announce queued "vault"
  const tickerInitial = await pageAuc.locator("#liveTickerTrack").innerText();
  assert.ok(tickerInitial.includes("Auction started") && tickerInitial.includes("COMET"), tickerInitial);
  assert.equal(tickerInitial.includes("VAULT"), false, tickerInitial);

  // Search for a POA auction domain ("comet") -> auto-adds to cart, clearly warns it's Live Auction,
  // and explains all auction nuances inside both the Search card ℹ️ icon and Cart item ℹ️ icon!
  await pageAuc.locator("#searchInput").fill("comet");
  await pageAuc.locator("#searchBtn").click();
  await expect(pageAuc.locator("#searchResult")).toContainText("Live Auction");
  await expect(pageAuc.locator("#searchResult")).toContainText("Added to cart as an auction bid");
  await expect(pageAuc.locator("#cartCount")).toHaveText("1");
  await expect(pageAuc.locator('#cartList input[aria-label="Highest bid in POA for comet"]')).toHaveValue("220.000001");
  await pageAuc.locator("#help-searchResult").click();
  await expect(pageAuc.locator("#info-searchResult")).toBeVisible();
  await expect(pageAuc.locator("#info-searchResult")).toContainText("First-bid start");
  await expect(pageAuc.locator("#info-searchResult")).toContainText("Strict >10% increment");
  await expect(pageAuc.locator("#info-searchResult")).toContainText("Anti-sniping extension");
  await expect(pageAuc.locator("#info-searchResult")).toContainText("available escrow balance");
  await expect(pageAuc.locator("#info-searchResult")).toContainText("original sending wallet");
  await pageAuc.keyboard.press("Escape");
  await pageAuc.locator("#cartList .cart-item .module-info").click();
  await expect(pageAuc.locator("#cartList .cart-item .info-popover")).toContainText("unsigned POA auction bid");
  await expect(pageAuc.locator("#cartList .cart-item .info-popover")).toContainText("anti-sniping quiet window");
  await pageAuc.keyboard.press("Escape");
  // Raise bid via search card and confirm re-searching "comet" preserves the higher custom cap
  await pageAuc.locator('#searchResult input[aria-label="Highest bid in POA for comet"]').fill("260");
  await pageAuc.locator("#addToCartBtn").click();
  await expect(pageAuc.locator('#cartList input[aria-label="Highest bid in POA for comet"]')).toHaveValue("260");
  await pageAuc.locator("#searchBtn").click();
  await expect(pageAuc.locator('#cartList input[aria-label="Highest bid in POA for comet"]')).toHaveValue("260");
  await pageAuc.locator("#clearCart").click();
  await expect(pageAuc.locator("#cartCount")).toHaveText("0");

  // Auctions tab: Current shows live "comet" with countdown timer, Upcoming shows queued "vault" ("Starts on first bid")
  await pageAuc.locator("#tabAuctions").click();
  await expect(pageAuc.locator("#auctionsStartNote")).toBeVisible();
  await expect(pageAuc.locator("#auctionsStartNote")).toContainText("An auction starts with the first bid");
  await expect(pageAuc.locator("#auctionTabCurrent")).toHaveAttribute("aria-selected", "true");
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"]`)).toBeVisible();
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"]`)).toContainText("Live auction");
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"] .auction-countdown`)).toContainText("left");
  await pageAuc.locator("#auctionTabUpcoming").click();
  const vaultCard = pageAuc.locator(`#auctions article[data-auction-id="${aucQueuedId}"]`);
  await expect(vaultCard).toBeVisible();
  await expect(vaultCard).toContainText("Starts on first bid");
  await vaultCard.locator("input").fill("150");
  await vaultCard.getByRole("button", { name: /Add vault auction bid to cart/ }).click();

  // Back to Current tab: add "comet" with highest bid 300 POA
  await pageAuc.locator("#auctionTabCurrent").click();
  const cometCard = pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"]`);
  await cometCard.locator("input").fill("300");
  await cometCard.getByRole("button", { name: /Add comet auction bid to cart/ }).click();

  // Switch to Find/Cart: verify highest bid inputs, ceiling total, auction expectations & copied prompt nuances
  await pageAuc.locator("#tabFind").click();
  await expect(pageAuc.locator("#cartCount")).toHaveText("2");
  await expect(pageAuc.locator("#cartExpectations")).toBeHidden();
  await pageAuc.locator("#help-cartAnchor").click();
  await expect(pageAuc.locator("#info-cartAnchor #cartExpectations")).toBeVisible();
  await expect(pageAuc.locator("#info-cartAnchor #cartExpectations")).toContainText("First bid starts the timer");
  await pageAuc.keyboard.press("Escape");
  await expect(pageAuc.locator("#copyCartPrompt")).toBeEnabled();
  await pageAuc.locator("#copyCartPrompt").click();
  const auctionPrompt = await pageAuc.evaluate(() => navigator.clipboard.readText());
  assert.match(auctionPrompt, /Whole-cart ceiling 450\.000000 POA/);
  assert.match(auctionPrompt, /First-bid timer nuance/);
  assert.match(auctionPrompt, /Outbid & refund nuance/);
  assert.match(auctionPrompt, /credited instantly back to my available escrow balance/);
  assert.match(auctionPrompt, /ESCROW_SELF_RAISE/);
  assert.match(auctionPrompt, /Settlement handover nuance/);

  // Simulate: another user places first bid on "vault" (starting its timer!) AND outbids "comet" to 350 POA (> user's 300 max bid)
  h.escrowMarket = {
    serverTime: nowAuctionMs + 10000,
    items: [
      {
        ...h.escrowMarket.items[0],
        awaitingFirstBid: false,
        startedAt: nowAuctionMs + 5000,
        closes: nowAuctionMs + 5000 + 3600000,
        minimumNextBid: "110.000001",
        high: { payer: bidder2, amount: "100.000000" },
        bidders: [bidder2],
        history: [
          ...h.escrowMarket.items[0].history,
          { event: "Auction started (first bid)", at: nowAuctionMs + 5000, amount: "100.000000", payer: bidder2 },
        ],
      },
      {
        ...h.escrowMarket.items[1],
        minimumNextBid: "385.000001",
        high: { payer: bidder2, amount: "350.000000" },
        bidders: [bidder1, bidder2],
        history: [
          ...h.escrowMarket.items[1].history,
          { event: "Bid placed", at: nowAuctionMs + 6000, amount: "350.000000", payer: bidder2 },
        ],
      },
    ],
  };
  await pageAuc.reload();
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");

  // Top badge now shows 2 live / 0 waiting ("2/0"), and top scroll bar announces "vault" auction started!
  await expect(pageAuc.locator("#liveAuctionsBadge")).toHaveText("2/0");
  await expect(pageAuc.locator("#liveAuctionsBadge")).toHaveAttribute("title", "2 live auctions / 0 waiting to be auctioned");
  const tickerUpdated = await pageAuc.locator("#liveTickerTrack").innerText();
  assert.ok(tickerUpdated.includes("Auction started") && tickerUpdated.includes("VAULT"), tickerUpdated);

  // Cart shows Outbid warning on "comet", blocks Copy prompt, and NEVER auto-raises the 300 POA cap
  await expect(pageAuc.locator("#cartList")).toContainText("Outbid!");
  await expect(pageAuc.locator("#copyCartPrompt")).toBeDisabled();
  assert.equal(await pageAuc.locator('#cartList input[aria-label="Highest bid in POA for comet"]').inputValue(), "300");

  // Auctions page ALSO shows Outbid badge on "comet" (both via cart and via tracked bidder1 address!)
  await pageAuc.locator("#tabAuctions").click();
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"] .auction-outbid-badge`)).toBeVisible();
  await pageAuc.locator("#auctionsBidderInput").fill(bidder1);
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucLiveId}"] .auction-outbid-badge`)).toContainText("You were outbid");

  // Explicit user action in Cart raises "comet" max bid and acknowledges "vault" -> unlocks Copy prompt
  await pageAuc.locator("#tabFind").click();
  await pageAuc.getByRole("button", { name: /Raise max bid to 385\.000001 POA/ }).click();
  await pageAuc.locator("#cartList").getByRole("button", { name: /Review changed item/ }).click();
  await expect(pageAuc.locator("#copyCartPrompt")).toBeEnabled();

  // 9b. Exact search dropdown ALWAYS shows the searched term first with its live status:
  //     - Queued POA auction ("Agentic") -> gold "For auction · 100 POA · + Cart" -> click auto-adds to cart
  //     - Partial prefix ("agen") -> surfaces open POA auction ("agentic") as "For auction"
  //     - Taken/owned ("escrow") -> red "Not available" -> click goes straight to /d/escrow without adding to cart
  //     - Reserved ("google") -> red "Reserved · Not available" -> click goes straight to /d/google without adding to cart
  const aucAgenticId = "a".repeat(64);
  h.escrowMarket = {
    serverTime: nowAuctionMs + 12000,
    items: [
      ...h.escrowMarket.items,
      {
        id: aucAgenticId, name: "agentic", seller: sellerAddr, kind: "auction",
        price: "100.000000", minimumNextBid: "100.000000", status: "OPEN",
        closes: 0, window: 3600000, quiet: 3600000, createdAt: nowAuctionMs - 60000,
        startedAt: null, awaitingFirstBid: true, high: null, bidders: [], settlement: null,
        history: [{ event: "Auction queued; timer starts on first bid", at: nowAuctionMs - 60000 }],
      },
    ],
  };
  await pageAuc.reload();
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageAuc.locator("#tabFind").click();
  await pageAuc.locator("#clearCart").click();
  await expect(pageAuc.locator("#cartCount")).toHaveText("0");

  // Exact typed auction word ("Agentic") appears FIRST as For auction and clicking auto-adds it to cart
  await pageAuc.locator("#searchInput").fill("Agentic");
  await expect(pageAuc.locator("#searchSuggestions")).toBeVisible();
  const optAgentic = pageAuc.locator("#search-opt-0");
  await expect(optAgentic).toContainText("agentic");
  await expect(optAgentic).toContainText("For auction");
  await expect(optAgentic).toContainText("100 POA");
  await expect(optAgentic).toHaveAttribute("data-status", "auction");
  await expect(optAgentic).toHaveAttribute("data-can-add-to-cart", "true");
  assert.ok((await optAgentic.getAttribute("class")).includes("is-auction"));
  await optAgentic.click();
  await expect(pageAuc.locator("#cartCount")).toHaveText("1");
  await expect(pageAuc.locator("#cartList")).toContainText("agentic");
  await expect(pageAuc.locator("#searchResult")).toContainText("For Auction");

  // Partial prefix ("agen") surfaces open POA auction "agentic" marked For auction
  await pageAuc.locator("#searchInput").fill("agen");
  await expect(pageAuc.locator("#searchSuggestions")).toBeVisible();
  const prefixAgentic = pageAuc.locator("#searchSuggestions [role='option']", { hasText: "agentic" }).first();
  await expect(prefixAgentic).toContainText("For auction");

  // Taken/owned domain ("escrow") appears FIRST in RED as Unavailable; clicking opens /d/escrow without adding to cart
  await pageAuc.locator("#searchInput").fill("escrow");
  await expect(pageAuc.locator("#searchSuggestions")).toBeVisible();
  const optTaken = pageAuc.locator("#search-opt-0");
  await expect(optTaken).toContainText("escrow");
  await expect(optTaken).toContainText("Unavailable");
  await expect(optTaken).toHaveAttribute("data-status", "taken");
  await expect(optTaken).toHaveAttribute("data-can-add-to-cart", "false");
  assert.ok((await optTaken.getAttribute("class")).includes("is-unavailable"));
  await optTaken.click();
  await expect(pageAuc.locator("#domainMain")).toBeVisible();
  assert.equal(new URL(pageAuc.url()).pathname, "/d/escrow", pageAuc.url());
  await expect(pageAuc.locator("#domainTitle")).toContainText("escrow");
  await expect(pageAuc.locator("#cartCount")).toHaveText("1");

  // Reserved domain ("google") appears FIRST in RED as Reserved; clicking opens /d/google without adding to cart
  await expect(pageAuc.locator("#domainHomeLink")).toHaveCount(0);
  await pageAuc.locator("#siteHomeBtn").click();
  await expect(pageAuc.locator("#homeMain")).toBeVisible();
  await pageAuc.locator("#searchInput").fill("google");
  await expect(pageAuc.locator("#searchSuggestions")).toBeVisible();
  const optReserved = pageAuc.locator("#search-opt-0");
  await expect(optReserved).toContainText("google");
  await expect(optReserved).toContainText("Reserved");
  await expect(optReserved).toHaveAttribute("data-status", "reserved");
  await expect(optReserved).toHaveAttribute("data-can-add-to-cart", "false");
  assert.ok((await optReserved.getAttribute("class")).includes("is-unavailable"));
  await optReserved.click();
  await expect(pageAuc.locator("#domainMain")).toBeVisible();
  assert.equal(new URL(pageAuc.url()).pathname, "/d/google", pageAuc.url());
  await expect(pageAuc.locator("#domainTitle")).toContainText("google");
  await expect(pageAuc.locator("#domainStatus")).toContainText("Reserved");
  await expect(pageAuc.locator("#cartCount")).toHaveText("1");

  // 9c. When there are 0 current (live) auctions and >=1 upcoming auction, Auctions defaults to Upcoming
  //     and shows a clear note that an auction starts with the first bid; manual tab click is respected.
  h.escrowMarket = {
    serverTime: nowAuctionMs + 15000,
    items: [
      {
        id: aucAgenticId, name: "agentic", seller: sellerAddr, kind: "auction",
        price: "100.000000", minimumNextBid: "100.000000", status: "OPEN",
        closes: 0, window: 3600000, quiet: 3600000, createdAt: nowAuctionMs - 60000,
        startedAt: null, awaitingFirstBid: true, high: null, bidders: [], settlement: null,
        history: [{ event: "Auction queued; timer starts on first bid", at: nowAuctionMs - 60000 }],
      },
    ],
  };
  await pageAuc.goto(`${h.url}/?tab=auctions`);
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageAuc.locator("#auctionsSection")).toBeVisible();
  await expect(pageAuc.locator("#auctionTabUpcoming")).toHaveAttribute("aria-selected", "true");
  await expect(pageAuc.locator("#auctionTabCurrent")).toHaveAttribute("aria-selected", "false");
  await expect(pageAuc.locator("#auctions")).toHaveAttribute("aria-labelledby", "auctionTabUpcoming");
  await expect(pageAuc.locator("#auctionsStartNote")).toBeVisible();
  await expect(pageAuc.locator("#auctionsStartNote")).toContainText("An auction starts with the first bid");
  await expect(pageAuc.locator(`#auctions article[data-auction-id="${aucAgenticId}"]`)).toBeVisible();
  // Manual click on Current updates URL for sharing and stays on Current across refreshes
  await pageAuc.locator("#auctionTabCurrent").click();
  await expect(pageAuc.locator("#auctionTabCurrent")).toHaveAttribute("aria-selected", "true");
  assert.equal(new URL(pageAuc.url()).search, "?tab=auctions&auctions=current");
  await expect(pageAuc.locator("#auctions")).toContainText("No live auctions yet");
  await pageAuc.evaluate(async () => {
    const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
    const { refreshEscrowMarket } = await import("/ui-poll.js" + q);
    await refreshEscrowMarket();
  });
  await expect(pageAuc.locator("#auctionTabCurrent")).toHaveAttribute("aria-selected", "true");
  await expect(pageAuc.locator("#auctions")).toHaveAttribute("aria-labelledby", "auctionTabCurrent");

  // Clicking Upcoming and Past updates shareable URLs, and Back restores prior sub-tab
  await pageAuc.locator("#auctionTabUpcoming").click();
  assert.equal(new URL(pageAuc.url()).search, "?tab=auctions&auctions=upcoming");
  await expect(pageAuc.locator("#auctionTabUpcoming")).toHaveAttribute("aria-selected", "true");
  await pageAuc.locator("#auctionTabPast").click();
  assert.equal(new URL(pageAuc.url()).search, "?tab=auctions&auctions=past");
  await expect(pageAuc.locator("#auctionTabPast")).toHaveAttribute("aria-selected", "true");
  await pageAuc.goBack();
  assert.equal(new URL(pageAuc.url()).search, "?tab=auctions&auctions=upcoming");
  await expect(pageAuc.locator("#auctionTabUpcoming")).toHaveAttribute("aria-selected", "true");

  // Direct navigation to copied sub-tab links restores exact sub-tab (even Current when empty)
  await pageAuc.goto(`${h.url}/?tab=auctions&auctions=past`);
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageAuc.locator("#auctionTabPast")).toHaveAttribute("aria-selected", "true");
  await expect(pageAuc.locator("#auctions")).toHaveAttribute("aria-labelledby", "auctionTabPast");
  await pageAuc.goto(`${h.url}/?tab=auctions&auctions=current`);
  await pageAuc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageAuc.locator("#auctionTabCurrent")).toHaveAttribute("aria-selected", "true");
  await expect(pageAuc.locator("#auctions")).toContainText("No live auctions yet");

  assert.deepEqual(errorsAuc, []);
  await ctxAuc.close();

  // 10. Sale & auction field-drop warnings, paused fields while listed, clear sales/auctions on /d/<name>,
  //     and post-transfer clean slate + archived previous fields as records on /d/<name>.
  const ownedAgentDeed = h.payload.state.deeds[agentDeedId];
  const prevOwner = ownedAgentDeed.owner;
  const newOwner = bidder2;
  const agentSaleAucId = "3".repeat(64);
  const agentFixedId = "4".repeat(64);
  const sampleIpfsCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const agentAttachedRecords = [
    { type: "wallet", chain: "poa", address: prevOwner },
    { type: "service", url: "https://agent.example/endpoint" },
    { type: "ipfs", cid: sampleIpfsCid },
  ];
  const agentProfileMeta = ownedAgentDeed.metadata[ownedAgentDeed.metadata.length - 1];
  const nowFieldMs = Date.now();

  // 10a. Unlisted domain: owner tools + Manage domains + My POA all show clear field-drop warnings
  h.payload.state.deeds[agentDeedId] = { ...ownedAgentDeed, records: agentAttachedRecords };
  h.escrowMarket = { serverTime: nowFieldMs, items: [] };
  const ctxFields = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctxFields.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pageFields = await ctxFields.newPage();
  const errorsFields = [];
  pageFields.on("pageerror", (e) => errorsFields.push(e.message));
  await pageFields.route("https://**", (r) => r.abort());
  await pageFields.goto(`${h.url}/d/agent`);
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pageFields.locator("#termsAgreeBtn").click();

  // Unlisted domain shows active profile + folded "More" for attached records; sale field-drop note lives in ℹ️
  await expect(pageFields.locator("#domainProfile")).toBeVisible();
  await expect(pageFields.locator("#domainProfile details.domain-more .domain-records-list")).toBeHidden();
  await pageFields.locator("#domainProfile details.domain-more > summary").click();
  await expect(pageFields.locator("#domainProfile")).toContainText("Attached domain records");
  await expect(pageFields.locator("#domainProfile")).toContainText("https://agent.example/endpoint");
  await expect(pageFields.locator("#poaSellTools .sale-fields-warning")).toHaveCount(0);
  await expect(pageFields.locator("#poaSellBtn")).toHaveText("🏷️ Sell");
  await expect(pageFields.locator("#poaAuctionBtn")).toHaveText("🔨 Auction");
  // Before validating an account, owner tools are greyed out/disabled and ⚙️ Manage gear is hidden, while ℹ️ popovers remain accessible
  await expect(pageFields.locator("#domainOwnerTools")).toHaveClass(/is-manage-locked/);
  await expect(pageFields.locator("#domainOwnerLockNotice")).toBeVisible();
  await expect(pageFields.locator("#poaSellBtn")).toBeDisabled();
  await expect(pageFields.locator("#poaAuctionBtn")).toBeDisabled();
  await expect(pageFields.locator('#domainActions button[aria-label="Manage agent"]')).toHaveCount(0);
  await expect(pageFields.locator("#poaSellActions #help-domain-sale-warn")).toBeVisible();
  await pageFields.locator("#help-domain-sale-warn").click();
  await expect(pageFields.locator("#info-domain-sale-warn")).toContainText("Listing or auctioning pauses profile fields and drops them on transfer");
  await pageFields.keyboard.press("Escape");
  await pageFields.locator("#help-domainOwnerTools").click();
  await expect(pageFields.locator("#info-domainOwnerTools")).toContainText("drops them on transfer");
  await pageFields.keyboard.press("Escape");

  // Unlock via Manage Domain Builder ("agent") -> tools un-grey, Manage domains + My POA show full controls with ℹ️ popovers
  await pageFields.locator("#domainOwnerLockNotice button").click();
  await expect(pageFields.locator("#manageOwner")).toBeFocused();
  await pageFields.locator("#manageOwner").fill("agent");
  await pageFields.locator("#manageLookup").click();
  await expect(pageFields.locator("#manageWorkspace")).not.toHaveClass(/is-manage-locked/);
  await expect(pageFields.locator('#manageNames article[data-domain-name="agent"] .sale-fields-warning')).toHaveCount(0);
  await expect(pageFields.locator('#manageNames article[data-domain-name="agent"] .manage-poa-actions')).toContainText("🏷️ Sell");
  await expect(pageFields.locator('#manageNames article[data-domain-name="agent"] .manage-poa-actions')).toContainText("🔨 Auction");
  await expect(pageFields.locator(`#manageNames article[data-domain-name="agent"] .manage-poa-actions #help-manage-sale-warn-${agentDeedId.slice(0, 12)}`)).toBeVisible();
  await pageFields.locator(`#help-manage-sale-warn-${agentDeedId.slice(0, 12)}`).click();
  await expect(pageFields.locator(`#info-manage-sale-warn-${agentDeedId.slice(0, 12)}`)).toContainText("pauses profile fields and drops them on transfer");
  await pageFields.keyboard.press("Escape");
  await expect(pageFields.locator("#escrowBalanceNote")).toBeVisible();
  await expect(pageFields.locator("#escrowBalanceNote")).toContainText("available escrow balance");
  await expect(pageFields.locator("#escrowListingFieldWarning")).toHaveCount(0);
  await expect(pageFields.locator("#help-escrow-sale-warn")).toBeVisible();
  await pageFields.locator("#help-escrow-sale-warn").click();
  await expect(pageFields.locator("#info-escrow-sale-warn")).toContainText("pauses profile fields and drops them on transfer");
  await pageFields.keyboard.press("Escape");
  await pageFields.locator("#help-escrowPayments").click();
  await expect(pageFields.locator("#info-escrowPayments")).toContainText("pauses profile fields and drops them on transfer");
  await pageFields.keyboard.press("Escape");
  const forPoaButtons = await pageFields.evaluate(() =>
    [...document.querySelectorAll("button")].filter((b) => /for POA/i.test(`${b.textContent ?? ""} ${b.getAttribute("aria-label") ?? ""}`)).map((b) => b.textContent?.trim()),
  );
  assert.deepEqual(forPoaButtons, [], `No button should contain "for POA": ${JSON.stringify(forPoaButtons)}`);
  await pageFields.locator("#escrowPayer").fill(prevOwner);
  await pageFields.locator("#escrowName").fill("agent");
  await pageFields.locator("#escrowAmount").fill("250.000000");
  await pageFields.getByRole("button", { name: "🏷️ List my name", exact: true }).click();
  await expect(pageFields.locator("#escrowPrompt")).toContainText("Sale & auction notice");
  await expect(pageFields.locator("#escrowMessage")).toContainText("paused while listed");

  // 10b. Listed in live POA auction: /d/agent shows auction card + pauses active fields + shows paused fields as records
  h.escrowMarket = {
    serverTime: nowFieldMs,
    items: [
      {
        id: agentSaleAucId, name: "agent", seller: prevOwner, kind: "auction",
        price: "100.000000", minimumNextBid: "220.000001", status: "OPEN",
        closes: nowFieldMs + 3600000, window: 3600000, quiet: 3600000,
        createdAt: nowFieldMs - 120000, startedAt: nowFieldMs - 30000, awaitingFirstBid: false,
        high: { payer: bidder1, amount: "200.000000" }, bidders: [bidder1], settlement: null,
        history: [{ event: "Auction started (first bid)", at: nowFieldMs - 30000, amount: "200.000000", payer: bidder1 }],
      },
    ],
  };
  await pageFields.goto(`${h.url}/d/agent`);
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageFields.locator("#domainStatus")).toContainText("Live auction");
  await expect(pageFields.locator("#domainListing")).toBeVisible();
  await expect(pageFields.locator("#domainListing")).toContainText("Auctions & Sales");
  await expect(pageFields.locator(`#domainListing article[data-auction-id="${agentSaleAucId}"]`)).toContainText("High bid 200 POA");
  await expect(pageFields.locator(`#domainListing article[data-auction-id="${agentSaleAucId}"] .auction-countdown`)).toContainText("left");
  await expect(pageFields.locator("#domainListing .sale-fields-warning")).toHaveCount(0);
  await expect(pageFields.locator("#domainProfile")).toBeHidden();
  await expect(pageFields.locator("#domainMain")).not.toContainText("Domain fields paused while listed");
  await expect(pageFields.locator("#domainMain")).not.toContainText("Listed for sale or in auction");
  assert.equal(await pageFields.locator("#domainProfile img.domain-avatar").count(), 0);
  assert.equal(await pageFields.locator("#domainTitle .domain-header-avatar img").count(), 0);
  await expect(pageFields.locator("#domainTitle .domain-header-avatar")).toBeVisible();
  // While listed/in auction, "Auction" is hidden in Manage domains and Sell/Auction row is hidden on domain page
  await expect(pageFields.locator("#poaSellActions")).toBeHidden();
  await pageFields.locator('#domainActions button[aria-label="Manage agent"]').click();
  await expect(pageFields.locator('#manageNames article[data-domain-name="agent"] > .sale-fields-warning')).toHaveCount(0);
  await expect(pageFields.locator('#manageNames button[aria-label="Auction: agent"]')).toHaveCount(0);
  await expect(pageFields.locator('#manageNames button[aria-label="Open in My POA: agent"]')).toBeVisible();
  await pageFields.goto(`${h.url}/d/agent`);
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageFields.locator("#domainPreviousFields")).toBeVisible();
  await expect(pageFields.locator('#domainPreviousFields article[data-record-status="paused"]')).toContainText("Paused while listed");
  await expect(pageFields.locator("#domainPreviousFields")).toContainText("https://agent.example/endpoint");
  await expect(pageFields.locator("#domainPreviousFields")).toContainText("0x5aAe...eAed");
  assert.equal(await pageFields.locator("#domainPreviousFields script").count(), 0);

  // 10c. Listed for fixed-price POA sale: /d/agent clearly shows fixed sale + buy button
  h.escrowMarket = {
    serverTime: nowFieldMs,
    items: [
      {
        id: agentFixedId, name: "agent", seller: prevOwner, kind: "fixed",
        price: "250.000000", minimumNextBid: "250.000000", status: "OPEN",
        closes: nowFieldMs + 7200000, window: 7200000, quiet: 0,
        createdAt: nowFieldMs - 60000, startedAt: nowFieldMs - 60000, awaitingFirstBid: false,
        high: null, bidders: [], settlement: null,
        history: [{ event: "Fixed-price listing created", at: nowFieldMs - 60000, amount: "250.000000" }],
      },
    ],
  };
  await pageFields.reload();
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageFields.locator("#domainStatus")).toContainText("For sale");
  await expect(pageFields.locator(`#domainListing article[data-sale-id="${agentFixedId}"]`)).toContainText("250 POA");
  // Because prevOwner is the active owner/seller here, #domainListing shows the compact 🚫 popup icon instead of a self-buy button!
  await expect(pageFields.locator(`#domainListing article[data-sale-id="${agentFixedId}"] .self-bid-btn`)).toBeVisible();
  await pageFields.locator(`#domainListing article[data-sale-id="${agentFixedId}"] .self-bid-btn`).click();
  await expect(pageFields.locator(`#domainListing article[data-sale-id="${agentFixedId}"] .self-bid-popover`)).toContainText(
    "You can't buy your own domain. Update your public key or domain name in the Public owner address field to buy with another account.",
  );
  // Switching to a different account (non-seller) restores the "Add to cart" button (with NO "My POA" button)!
  await pageFields.evaluate((other) => {
    localStorage.setItem("poadomains.knownOwner.v1", other);
    localStorage.setItem("poadomains.lastPoaAddress.v1", other);
  }, newOwner);
  await pageFields.reload();
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageFields.locator("#domainListing").getByRole("button", { name: /My POA/i })).toHaveCount(0);
  const domBuyBtn = pageFields.locator('#domainListing button[data-domain-buy-cart="agent"]');
  await expect(domBuyBtn).toBeVisible();
  await expect(domBuyBtn).toContainText("Add to cart");
  await domBuyBtn.click();
  await expect(domBuyBtn).toContainText("In cart");
  await pageFields.locator("#floatingCartBtn").click();
  await pageFields.locator("#floatingCartClear").click();
  await pageFields.locator("#floatingCartClose").click();
  await expect(domBuyBtn).toContainText("Add to cart");

  // 10d. After transfer to new holder: clean slate in #domainProfile, past completed auction in #domainListing,
  //      and all previous holder's dropped fields & records preserved in #domainPreviousFields!
  h.payload.state.deeds[agentDeedId] = {
    ...ownedAgentDeed,
    owner: newOwner,
    ownerVersion: 2,
    version: ownedAgentDeed.version + 1,
    records: [],
    recordsVersion: (ownedAgentDeed.recordsVersion ?? 0) + 1,
    profileResetAt: ownedAgentDeed.metadata.length,
    previousFields: [
      {
        owner: prevOwner,
        ownerVersion: 1,
        transferredAt: Math.floor(nowFieldMs / 1000),
        records: agentAttachedRecords,
        profile: agentProfileMeta,
      },
    ],
  };
  h.escrowMarket = {
    serverTime: nowFieldMs + 5000,
    items: [
      {
        id: agentSaleAucId, name: "agent", seller: prevOwner, kind: "auction",
        price: "100.000000", minimumNextBid: "275.000001", status: "COMPLETE",
        closes: nowFieldMs, window: 3600000, quiet: 3600000,
        createdAt: nowFieldMs - 120000, startedAt: nowFieldMs - 60000, awaitingFirstBid: false,
        high: { payer: newOwner, amount: "250.000000" }, bidders: [bidder1, newOwner], settlement: "COMPLETE",
        history: [
          { event: "Auction started (first bid)", at: nowFieldMs - 60000, amount: "200.000000", payer: bidder1 },
          { event: "Bid placed", at: nowFieldMs - 30000, amount: "250.000000", payer: newOwner },
          { event: "Handover settled", at: nowFieldMs, amount: "250.000000", payer: newOwner },
        ],
      },
    ],
  };
  await pageFields.reload();
  await pageFields.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pageFields.locator("#domainOwner")).toContainText(`${newOwner.slice(0, 5)}...${newOwner.slice(-4)}`);
  await expect(pageFields.locator("#domainProfile")).toContainText("Clean slate for current holder");
  assert.equal(await pageFields.locator("#domainProfile img.domain-avatar").count(), 0);
  await expect(pageFields.locator("#domainProfile")).not.toContainText("0x5aAe...eAed");
  await expect(pageFields.locator("#domainListing")).toBeVisible();
  await expect(pageFields.locator(`#domainListing article[data-past-sale-id="${agentSaleAucId}"]`)).toContainText("Past POA Auction · ✅ Complete");
  await expect(pageFields.locator(`#domainListing article[data-past-sale-id="${agentSaleAucId}"]`)).toContainText("Final: 250 POA");
  await expect(pageFields.locator("#domainPreviousFields")).toBeVisible();
  const droppedCard = pageFields.locator('#domainPreviousFields article[data-record-status="dropped"]');
  await expect(droppedCard).toBeVisible();
  await expect(droppedCard).toContainText("Dropped on ownership transfer");
  await expect(droppedCard).toContainText("0x5aAe...eAed");
  await expect(droppedCard).toContainText("bc1qw5...f3t4");
  await expect(droppedCard).toContainText("https://agent.example/endpoint");
  await expect(droppedCard).toContainText("Agent bio https://minepoa.com <script>alert(1)</script>");
  assert.equal(await pageFields.locator("#domainPreviousFields script").count(), 0);
  assert.deepEqual(errorsFields, []);
  await ctxFields.close();

  // 11. Default / main domain address (top-of-card button, Owner Profile with domain name + avatar + fields + names,
  //     ownerLink across pages, domain-name lookup in Manage) AND bottom-of-card Transfer flow with recipient resolution
  //     (POA address, default domain, domain with attached POA, rejecting bare domain) + confirm + prompt copy.
  const mainOwner = "poa1" + "1".repeat(31) + "5";
  const peerOwner = "poa1GHppB8pYZ43gK8yBzR1RJhzfWjzrJn29q96ykwngUP7N";
  const vaultHolder = "poa1" + "1".repeat(31) + "2";
  const vaultTargetPoa = "poa1" + "1".repeat(31) + "3";
  const mainDeedId = "1".repeat(64);
  const altDeedId = "2".repeat(64);
  const peerDeedId = "3".repeat(64);
  const vaultDeedId = "4".repeat(64);
  const bareDeedId = "5".repeat(64);
  h.escrowMarket = { serverTime: nowFieldMs + 10000, items: [] };
  h.payload.state.names.nebula = { name: "nebula", activeId: mainDeedId, auctionId: null, generation: 1 };
  h.payload.state.names.comet = { name: "comet", activeId: altDeedId, auctionId: null, generation: 1 };
  h.payload.state.names.peer = { name: "peer", activeId: peerDeedId, auctionId: null, generation: 1 };
  h.payload.state.names.vault = { name: "vault", activeId: vaultDeedId, auctionId: null, generation: 1 };
  h.payload.state.names.bare = { name: "bare", activeId: bareDeedId, auctionId: null, generation: 1 };
  h.payload.state.deeds[mainDeedId] = {
    id: mainDeedId, name: "nebula", parentId: null, generation: 1, owner: mainOwner, version: 3, ownerVersion: 1,
    rights: { kind: "permanent" }, rightsHash, retired: false, records: [{ type: "service", url: "https://nebula.example" }],
    metadata: [{
      cid: "bafkreinebulaprofilecid0000000000000000000000000000000000000",
      document: {
        schema: "poa-domains.profile.v1", version: 1, name: "nebula", rightsHash,
        poa: mainOwner, btc: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", eth: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
        description: "Nebula builder bio", image: `ipfs://${mockAvatarCid}`,
      },
    }],
  };
  h.payload.state.deeds[altDeedId] = {
    id: altDeedId, name: "comet", parentId: null, generation: 1, owner: mainOwner, version: 2, ownerVersion: 1,
    rights: { kind: "permanent" }, rightsHash, retired: false, records: [], metadata: [],
  };
  h.payload.state.deeds[peerDeedId] = {
    id: peerDeedId, name: "peer", parentId: null, generation: 1, owner: peerOwner, version: 1, ownerVersion: 1,
    rights: { kind: "permanent" }, rightsHash, retired: false, records: [], metadata: [],
  };
  h.payload.state.deeds[vaultDeedId] = {
    id: vaultDeedId, name: "vault", parentId: null, generation: 1, owner: vaultHolder, version: 2, ownerVersion: 1,
    rights: { kind: "permanent" }, rightsHash, retired: false, records: [],
    metadata: [{
      cid: "bafkreivaultprofilecid00000000000000000000000000000000000000",
      document: {
        schema: "poa-domains.profile.v1", version: 1, name: "vault", rightsHash,
        poa: vaultTargetPoa, btc: null, eth: null, description: "Vault", image: null,
      },
    }],
  };
  h.payload.state.deeds[bareDeedId] = {
    id: bareDeedId, name: "bare", parentId: null, generation: 1, owner: vaultHolder, version: 1, ownerVersion: 1,
    rights: { kind: "permanent" }, rightsHash, retired: false, records: [], metadata: [],
  };
  h.payload.state.primaryNames = { [peerOwner]: "peer" };

  const ctxPrimary = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctxPrimary.grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.url });
  const pagePrimary = await ctxPrimary.newPage();
  const errorsPrimary = [];
  pagePrimary.on("pageerror", (e) => errorsPrimary.push(e.message));
  await pagePrimary.route("https://**", (r) => r.abort());
  await pagePrimary.route(`**/v1/media/${mockAvatarCid}`, (r) =>
    r.fulfill({ status: 200, contentType: "image/png", body: samplePng }),
  );
  await pagePrimary.goto(h.url);
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pagePrimary.locator("#termsAgreeBtn").click();

  // Look up owner by domain name in Manage domains
  await pagePrimary.locator("#tabEscrow").click();
  await pagePrimary.locator("#manageOwner").fill("comet");
  await pagePrimary.locator("#manageLookup").click();
  await expect(pagePrimary.locator("#manageOwnerNotice")).toBeVisible();
  await expect(pagePrimary.locator("#manageOwnerNotice")).toContainText("comet");
  await expect(pagePrimary.locator('#manageNames article[data-domain-name="nebula"]')).toBeVisible();
  await expect(pagePrimary.locator('#manageNames article[data-domain-name="comet"]')).toBeVisible();

  // Top of domain card has "⭐ Set as main domain" button that copies setPrimaryName prompt + Download JSON
  const setMainBtn = pagePrimary.locator('#manageNames article[data-domain-name="nebula"] button[data-set-primary-domain="nebula"]');
  await expect(setMainBtn).toBeVisible();
  await setMainBtn.click();
  const mainClip = await pagePrimary.evaluate(() => navigator.clipboard.readText());
  assert.ok(mainClip.includes('"setPrimaryName"') || mainClip.includes("setPrimaryName"));
  assert.ok(mainClip.includes(`"expectedDeedId": "${mainDeedId}"`));
  await expect(pagePrimary.locator("#managePrompt")).toContainText("setPrimaryName");
  await expect(pagePrimary.locator("#downloadManageJSON")).toBeEnabled();

  // Now commit nebula as mainOwner's primary domain and verify UI across Manage, /d/comet, /p/nebula, and /p/<address>
  h.payload.state.primaryNames[mainOwner] = "nebula";
  await pagePrimary.reload();
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await pagePrimary.locator("#tabEscrow").click();
  await pagePrimary.locator("#manageOwner").fill(mainOwner);
  await pagePrimary.locator("#manageLookup").click();
  await expect(pagePrimary.locator('#manageNames article[data-domain-name="nebula"]')).toContainText("⭐ Main domain");
  const clearMainBtn = pagePrimary.locator('#manageNames article[data-domain-name="nebula"] button[data-clear-primary-domain="nebula"]');
  await expect(clearMainBtn).toBeVisible();
  await clearMainBtn.click();
  const clearClip = await pagePrimary.evaluate(() => navigator.clipboard.readText());
  assert.ok(clearClip.includes('"name": null'));

  // /d/comet shows owner as main domain "nebula" (linking to /d/nebula) + abbreviated address (linking to /p/nebula) + copy POA icon
  await pagePrimary.goto(`${h.url}/d/comet`);
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  const ownerPrimaryLink = pagePrimary.locator("#domainOwner a.owner-primary-link");
  const ownerAddrLink = pagePrimary.locator("#domainOwner a.owner-addr-link");
  await expect(ownerPrimaryLink).toBeVisible();
  await expect(ownerPrimaryLink).toContainText("nebula");
  await expect(ownerPrimaryLink).toHaveAttribute("href", "/d/nebula");
  await expect(ownerPrimaryLink.locator(".domain-header-avatar")).toBeVisible();
  await expect(ownerAddrLink).toBeVisible();
  await expect(ownerAddrLink).toHaveText("poa11...1115");
  await expect(ownerAddrLink).toHaveAttribute("href", "/p/nebula");
  // Copy button still copies the full POA address
  await pagePrimary.locator("#domainOwner .poa-copy-btn").click();
  assert.equal(await pagePrimary.evaluate(() => navigator.clipboard.readText()), mainOwner);
  // Clicking the domain name navigates to /d/nebula (domain page)
  await ownerPrimaryLink.click();
  await expect(pagePrimary.locator("#domainMain")).toBeVisible();
  assert.equal(new URL(pagePrimary.url()).pathname, "/d/nebula", pagePrimary.url());
  await expect(pagePrimary.locator("#domainTitle")).toContainText("nebula");
  // Clicking the abbreviated address next to the main domain navigates to /p/nebula (Owner Profile)
  await pagePrimary.locator("#domainOwner a.owner-addr-link").click();

  // Owner Profile (/p/nebula) displays domain name, avatar icon, main badge, profile fields, and all held names
  await expect(pagePrimary.locator("#ownerMain")).toBeVisible();
  assert.equal(new URL(pagePrimary.url()).pathname, "/p/nebula", pagePrimary.url());
  await expect(pagePrimary.locator("#ownerTitle")).toContainText("nebula");
  await expect(pagePrimary.locator("#ownerTitle")).toContainText("⭐ Main domain");
  await expect(pagePrimary.locator("#ownerTitle .domain-header-avatar img")).toBeVisible();
  await expect(pagePrimary.locator("#ownerPrincipal a.poa-addr-text")).toHaveText("poa11...1115");
  await expect(pagePrimary.locator("#ownerPrincipal a.poa-addr-text")).toHaveAttribute("href", `https://poascan.io/address/${mainOwner}`);
  await expect(pagePrimary.locator("#ownerPrincipal a.poa-addr-text")).toHaveAttribute("target", "_blank");
  await expect(pagePrimary.locator("#ownerPrincipal a.poa-addr-text")).toHaveAttribute("rel", "noopener noreferrer");
  await expect(pagePrimary.locator("#ownerProfile")).toBeVisible();
  await expect(pagePrimary.locator("#ownerProfile a.poa-addr-text")).toHaveAttribute("href", `https://poascan.io/address/${mainOwner}`);
  await expect(pagePrimary.locator("#ownerProfile a.poa-addr-text")).toHaveAttribute("target", "_blank");
  await expect(pagePrimary.locator("#ownerProfile a.poa-addr-text")).toHaveAttribute("rel", "noopener noreferrer");
  await expect(pagePrimary.locator("#ownerProfile")).toContainText("Nebula builder bio");
  await expect(pagePrimary.locator("#ownerProfile")).toContainText("bc1qw5...f3t4");
  await expect(pagePrimary.locator("#ownerProfile")).toContainText("0x5aAe...eAed");
  await expect(pagePrimary.locator("#ownerNames article")).toHaveCount(2);
  await expect(pagePrimary.locator("#ownerNames article").first()).toContainText("nebula");
  await expect(pagePrimary.locator("#ownerNames article").first()).toContainText("⭐ Main domain");
  await expect(pagePrimary.locator("#ownerNames")).toContainText("comet");

  // Visiting /p/<poaAddress> directly also renders the same Owner Profile with main domain + fields
  await pagePrimary.goto(`${h.url}/p/${mainOwner}`);
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pagePrimary.locator("#ownerTitle")).toContainText("nebula");
  await expect(pagePrimary.locator("#ownerProfile")).toContainText("Nebula builder bio");

  // Transfer workflow at bottom of domain card:
  await pagePrimary.locator('#ownerNames article button[aria-label="Manage comet"]').click();
  const cometManageCard = pagePrimary.locator('#manageNames article[data-domain-name="comet"]');
  const transferToggle = cometManageCard.locator('button[data-transfer-toggle="comet"]');
  await expect(transferToggle).toBeVisible();
  await transferToggle.click();
  const recipientInput = cometManageCard.locator('input[data-transfer-recipient="comet"]');
  await expect(recipientInput).toBeVisible();
  // Ensure transfer recipient label has no parenthetical text
  const xferLabelText = await cometManageCard.locator(".manage-transfer-box label").innerText();
  assert.equal(/[()]/.test(xferLabelText), false, `Transfer label must not have parentheses: ${xferLabelText}`);

  // 1) Bare domain with no attached POA address is rejected cleanly
  await recipientInput.fill("bare");
  await cometManageCard.locator('button[data-transfer-review="comet"]').click();
  await expect(cometManageCard.locator('[data-transfer-error="comet"]')).toContainText("does not have a POA address attached");
  await expect(cometManageCard.locator('[data-transfer-confirm-box="comet"]')).toBeHidden();

  // 2) Default domain address ("peer") resolves to peerOwner (has site actions -> /p/peer) -> confirm -> copy transfer prompt
  await recipientInput.fill("peer");
  await expect(cometManageCard.locator('[data-transfer-preview="comet"]')).toContainText("Default domain");
  await expect(cometManageCard.locator('[data-transfer-preview="comet"] a.poa-addr-text')).toHaveAttribute("href", "/p/peer");
  await cometManageCard.locator('button[data-transfer-review="comet"]').click();
  await expect(cometManageCard.locator('[data-transfer-confirm-box="comet"]')).toBeVisible();
  await expect(cometManageCard.locator('[data-transfer-confirm-summary="comet"]')).toContainText(peerOwner);
  await expect(cometManageCard.locator('[data-transfer-confirm-box="comet"]')).toContainText("reset on transfer");
  await cometManageCard.locator('button[data-transfer-confirm="comet"]').click();
  const peerXferClip = await pagePrimary.evaluate(() => navigator.clipboard.readText());
  assert.ok(peerXferClip.includes('"action": "transfer"') || peerXferClip.includes('action "transfer"'));
  assert.ok(peerXferClip.includes(`"recipient": "${peerOwner}"`));
  assert.ok(peerXferClip.includes("resets all attached profile fields and records"));

  // 3) Domain with attached profile POA ("vault") resolves to vaultTargetPoa (no site actions -> POAScan in new window)
  await recipientInput.fill("vault");
  await expect(cometManageCard.locator('[data-transfer-preview="comet"]')).toContainText("POA address");
  const vaultPreviewLink = cometManageCard.locator('[data-transfer-preview="comet"] a.poa-addr-text');
  await expect(vaultPreviewLink).toHaveAttribute("href", `https://poascan.io/address/${vaultTargetPoa}`);
  await expect(vaultPreviewLink).toHaveAttribute("target", "_blank");
  await expect(vaultPreviewLink).toHaveAttribute("rel", "noopener noreferrer");
  await cometManageCard.locator('button[data-transfer-review="comet"]').click();
  await expect(cometManageCard.locator('[data-transfer-confirm-summary="comet"]')).toContainText(vaultTargetPoa);
  await cometManageCard.locator('button[data-transfer-confirm="comet"]').click();
  const vaultXferClip = await pagePrimary.evaluate(() => navigator.clipboard.readText());
  assert.ok(vaultXferClip.includes(`"recipient": "${vaultTargetPoa}"`));
  const vaultMetaLink = pagePrimary.locator("#managePromptMeta a.poa-addr-text");
  await expect(vaultMetaLink).toHaveAttribute("href", `https://poascan.io/address/${vaultTargetPoa}`);
  await expect(vaultMetaLink).toHaveAttribute("target", "_blank");
  await expect(vaultMetaLink).toHaveAttribute("rel", "noopener noreferrer");

  // 4) Transferring the main domain ("nebula") to a direct POA address warns that main domain will clear
  const nebulaCard = pagePrimary.locator('#manageNames article[data-domain-name="nebula"]');
  await nebulaCard.locator('button[data-transfer-toggle="nebula"]').click();
  await nebulaCard.locator('input[data-transfer-recipient="nebula"]').fill(peerOwner);
  await nebulaCard.locator('button[data-transfer-review="nebula"]').click();
  await expect(nebulaCard.locator('[data-transfer-confirm-box="nebula"]')).toContainText("cleared as your main domain");
  await nebulaCard.locator('button[data-transfer-confirm="nebula"]').click();
  const mainXferClip = await pagePrimary.evaluate(() => navigator.clipboard.readText());
  assert.ok(mainXferClip.includes(`"recipient": "${peerOwner}"`));
  assert.ok(mainXferClip.includes('clears "nebula" as my default/main domain address'));
  await expect(pagePrimary.locator("#managePromptMeta a.poa-addr-text")).toHaveAttribute("href", "/p/peer");

  // Visiting /d/vault verifies an inactive profile POA address (vaultTargetPoa) links to POAScan in a new window
  await pagePrimary.goto(`${h.url}/d/vault`);
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  const vaultProfilePoa = pagePrimary.locator("#domainProfile a.poa-addr-text");
  await expect(vaultProfilePoa).toHaveAttribute("href", `https://poascan.io/address/${vaultTargetPoa}`);
  await expect(vaultProfilePoa).toHaveAttribute("target", "_blank");
  await expect(vaultProfilePoa).toHaveAttribute("rel", "noopener noreferrer");
  const badPoascanLinks = await pagePrimary.evaluate(() =>
    [...document.querySelectorAll('a[href*="poascan.io"]')]
      .filter((a) => a.getAttribute("target") !== "_blank" || !/noopener/.test(a.getAttribute("rel") || "") || !/noreferrer/.test(a.getAttribute("rel") || ""))
      .map((a) => a.outerHTML),
  );
  assert.deepEqual(badPoascanLinks, [], "Every poascan.io link must open in a new window with rel=noopener noreferrer");

  // 12. POADOMAINS banner refreshes on every site visit AND clicking header navigates Home + remixes
  const initialSig = await pagePrimary.locator("#siteTitle").getAttribute("data-title-sig");
  assert.ok(initialSig && initialSig.length > 0, "initial visit must generate creative title signature");
  assert.equal(await pagePrimary.locator("#siteTitle .title-glyph").count(), 10);
  await pagePrimary.reload();
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  const reloadSig = await pagePrimary.locator("#siteTitle").getAttribute("data-title-sig");
  assert.notEqual(reloadSig, initialSig, "revisiting/reloading the site must refresh POADOMAINS banner");
  assert.equal(await pagePrimary.locator("#siteTitle .title-glyph").count(), 10);
  await pagePrimary.goto(`${h.url}/d/nebula`);
  await pagePrimary.waitForFunction(() => document.body.dataset.registryStatus === "ready");
  await expect(pagePrimary.locator("#domainMain")).toBeVisible();
  const domainVisitSig = await pagePrimary.locator("#siteTitle").getAttribute("data-title-sig");
  assert.notEqual(domainVisitSig, reloadSig, "navigating to a fresh page visit must refresh POADOMAINS banner");
  await pagePrimary.locator("#siteHomeBtn").click();
  await expect(pagePrimary.locator("#homeMain")).toBeVisible();
  await expect(pagePrimary.locator("#domainMain")).toBeHidden();
  await expect(pagePrimary.locator("#tabFind")).toHaveAttribute("aria-selected", "true");
  const remixSig1 = await pagePrimary.locator("#siteTitle").getAttribute("data-title-sig");
  assert.notEqual(remixSig1, domainVisitSig, "clicking header must regenerate creative title icons");
  assert.equal(await pagePrimary.locator("#siteTitle .title-glyph").count(), 10);

  // Explore removes redundant header & corner ℹ️ so stats sit flush at the top, and keeps snapshot banner hidden inline
  await pagePrimary.locator("#tabExplore").click();
  await expect(pagePrimary.locator("#explorerSection")).toBeVisible();
  await expect(pagePrimary.locator("#explorerSection > h2")).toHaveClass(/visually-hidden/);
  await expect(pagePrimary.locator("#help-explorerSection")).toHaveCount(0);
  await expect(pagePrimary.locator("#freshness")).toBeHidden();
  const exploreVisibleText = await pagePrimary.locator("#explorerSection").innerText();
  assert.ok(!/LIVE REGISTRY DATA|LOCAL REGISTRY DATA|Public view only/i.test(exploreVisibleText), "Explore must not display snapshot line inline");

  // From another tab (Auctions), clicking header returns to Home Find tab and regenerates again
  await pagePrimary.locator("#tabAuctions").click();
  await expect(pagePrimary.locator("#tabAuctions")).toHaveAttribute("aria-selected", "true");
  await pagePrimary.locator("header").click();
  await expect(pagePrimary.locator("#tabFind")).toHaveAttribute("aria-selected", "true");
  const remixSig2 = await pagePrimary.locator("#siteTitle").getAttribute("data-title-sig");
  assert.notEqual(remixSig2, remixSig1, "subsequent header click must regenerate a different creative header");
  assert.equal(await pagePrimary.locator("#siteTitle .title-glyph").count(), 10);

  assert.deepEqual(errorsPrimary, []);
  await ctxPrimary.close();

  // 13. Full-site UI spacing & alignment geometry audit across all tabs, cards, modals, and immutable escrow cards
  const auditUiGeometry = async (page, label) => {
    const issues = await page.evaluate(() => {
      const problems = [];
      const vis = (n) => {
        if (!n || !(n instanceof Element)) return false;
        if (n.closest("[hidden]")) return false;
        const det = n.closest("details");
        if (det && !det.open && !n.closest("summary")) return false;
        const s = getComputedStyle(n);
        if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) return false;
        const r = n.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      };
      const tag = (n) =>
        `${n.tagName.toLowerCase()}${n.id ? "#" + n.id : ""}${n.className && typeof n.className === "string" ? "." + n.className.trim().split(/\s+/).slice(0, 2).join(".") : ""}("${(n.textContent || n.getAttribute("aria-label") || "").trim().slice(0, 28)}")`;
      const sameRow = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 4;
      const hGap = (a, b) => (a.left <= b.left ? b.left - a.right : a.left - b.right);
      const isUtilityIcon = (b) =>
        b.classList.contains("inline-info") ||
        b.classList.contains("module-info") ||
        b.classList.contains("box-close") ||
        b.classList.contains("cart-remove") ||
        b.classList.contains("poa-copy-btn") ||
        b.classList.contains("manage-domain-gear") ||
        b.classList.contains("site-home-btn") ||
        b.classList.contains("floating-cart-btn");

      // A. No two visible buttons anywhere on screen may touch (< 3.5px gap) or overlap horizontally on the same row
      const allBtns = [...document.querySelectorAll("button")].filter(
        (b) => vis(b) && !b.classList.contains("site-home-btn") && !b.closest("[hidden]"),
      );
      for (let i = 0; i < allBtns.length; i++) {
        const ra = allBtns[i].getBoundingClientRect();
        for (let j = i + 1; j < allBtns.length; j++) {
          if (allBtns[i].contains(allBtns[j]) || allBtns[j].contains(allBtns[i])) continue;
          const rb = allBtns[j].getBoundingClientRect();
          if (!sameRow(ra, rb)) continue;
          // Ignore fixed overlay cart button vs page content behind it
          if (allBtns[i].id === "floatingCartBtn" || allBtns[j].id === "floatingCartBtn") continue;
          // Ignore sticky section-navigation tabs overlapping scrolled page content underneath
          if (Boolean(allBtns[i].closest(".section-navigation")) !== Boolean(allBtns[j].closest(".section-navigation"))) continue;
          // Ignore modal dialog buttons vs underlying inert page buttons
          if (Boolean(allBtns[i].closest('[role="dialog"]')) !== Boolean(allBtns[j].closest('[role="dialog"]'))) continue;
          const gap = hGap(ra, rb);
          if (gap < 3.5) {
            problems.push(`TOUCHING_BUTTONS gap=${gap.toFixed(1)}px: ${tag(allBtns[i])} vs ${tag(allBtns[j])}`);
          }
        }
      }

      // B. Same-container same-row action buttons must match height (<=2px) and vertical center (<=2px)
      const groups = [
        ...document.querySelectorAll(
          ".button-row, .escrow-screen article.card, .card, .search-alt-row, .manage-primary-controls, .auction-tabs",
        ),
      ].filter(vis);
      for (const g of groups) {
        const btns = [...g.querySelectorAll(":scope > button")].filter((b) => vis(b) && !isUtilityIcon(b));
        for (let i = 0; i < btns.length; i++) {
          const ra = btns[i].getBoundingClientRect();
          for (let j = i + 1; j < btns.length; j++) {
            const rb = btns[j].getBoundingClientRect();
            if (!sameRow(ra, rb)) continue;
            const hDiff = Math.abs(ra.height - rb.height);
            const cyDiff = Math.abs((ra.top + ra.bottom) / 2 - (rb.top + rb.bottom) / 2);
            if (hDiff > 2.5) {
              problems.push(`HEIGHT_MISMATCH diff=${hDiff.toFixed(1)}px (${ra.height.toFixed(1)} vs ${rb.height.toFixed(1)}): ${tag(btns[i])} vs ${tag(btns[j])}`);
            }
            if (cyDiff > 2.5) {
              problems.push(`VALIGN_MISMATCH diff=${cyDiff.toFixed(1)}px: ${tag(btns[i])} vs ${tag(btns[j])}`);
            }
          }
        }
        // Check inline-info (ℹ️) vertical centering with sibling buttons in the same row
        const infos = [...g.querySelectorAll(":scope > .inline-info-wrap > button.inline-info")].filter(vis);
        for (const info of infos) {
          const ri = info.getBoundingClientRect();
          for (const b of btns) {
            const rb = b.getBoundingClientRect();
            if (!sameRow(ri, rb)) continue;
            const cyDiff = Math.abs((ri.top + ri.bottom) / 2 - (rb.top + rb.bottom) / 2);
            if (cyDiff > 3) {
              problems.push(`INFO_VALIGN_MISMATCH diff=${cyDiff.toFixed(1)}px: ${tag(b)} vs ${tag(info)}`);
            }
          }
        }
      }

      // C. Footer links + Bug/Feature button share identical height & vertical alignment on the same row
      const footerItems = [...document.querySelectorAll(".footer-links > a, .footer-links > button")].filter(vis);
      for (let i = 0; i < footerItems.length; i++) {
        const ra = footerItems[i].getBoundingClientRect();
        for (let j = i + 1; j < footerItems.length; j++) {
          const rb = footerItems[j].getBoundingClientRect();
          if (!sameRow(ra, rb)) continue;
          const hDiff = Math.abs(ra.height - rb.height);
          const cyDiff = Math.abs((ra.top + ra.bottom) / 2 - (rb.top + rb.bottom) / 2);
          if (hDiff > 2.5) problems.push(`FOOTER_HEIGHT diff=${hDiff.toFixed(1)}px: ${tag(footerItems[i])} vs ${tag(footerItems[j])}`);
          if (cyDiff > 2.5) problems.push(`FOOTER_VALIGN diff=${cyDiff.toFixed(1)}px: ${tag(footerItems[i])} vs ${tag(footerItems[j])}`);
        }
      }

      // D. Input + action button alignment in .inline-controls and .auction-bid-controls
      for (const row of [...document.querySelectorAll(".inline-controls, .auction-bid-controls")].filter(vis)) {
        const inp = row.querySelector("input");
        const btn = row.querySelector("button");
        if (!vis(inp) || !vis(btn)) continue;
        const ri = inp.getBoundingClientRect(), rb = btn.getBoundingClientRect();
        if (!sameRow(ri, rb)) continue;
        const bDiff = Math.abs(ri.bottom - rb.bottom);
        const hDiff = Math.abs(ri.height - rb.height);
        const gap = hGap(ri, rb);
        if (bDiff > 2.5) problems.push(`CONTROL_BOTTOM diff=${bDiff.toFixed(1)}px in ${row.className}`);
        if (hDiff > 2.5) problems.push(`CONTROL_HEIGHT diff=${hDiff.toFixed(1)}px (${ri.height.toFixed(1)} vs ${rb.height.toFixed(1)}) in ${row.className}`);
        if (gap < 4) problems.push(`CONTROL_GAP gap=${gap.toFixed(1)}px in ${row.className}`);
      }

      // E. Escrow Step 1 .escrow-grid inputs align along same bottom baseline when on same row
      for (const grid of [...document.querySelectorAll(".escrow-grid")].filter(vis)) {
        const inputs = [...grid.querySelectorAll("input")].filter(vis);
        for (let i = 0; i < inputs.length; i++) {
          const ra = inputs[i].getBoundingClientRect();
          for (let j = i + 1; j < inputs.length; j++) {
            const rb = inputs[j].getBoundingClientRect();
            if (!sameRow(ra, rb)) continue;
            const bDiff = Math.abs(ra.bottom - rb.bottom);
            if (bDiff > 2.5) problems.push(`ESCROW_GRID_INPUT_BOTTOM diff=${bDiff.toFixed(1)}px: ${tag(inputs[i])} vs ${tag(inputs[j])}`);
          }
        }
      }

      // F. Consecutive escrow cards have visible vertical separation (never touching 0px)
      for (const box of [...document.querySelectorAll("#escrowMarket, #escrowDomain")].filter(vis)) {
        const cards = [...box.querySelectorAll(":scope > article.card")].filter(vis);
        for (let i = 0; i + 1 < cards.length; i++) {
          const vGap = cards[i + 1].getBoundingClientRect().top - cards[i].getBoundingClientRect().bottom;
          if (vGap < 6) problems.push(`ESCROW_CARD_GAP vGap=${vGap.toFixed(1)}px in #${box.id}`);
        }
      }

      // G. Domain module top-right controls (icon-only 🔗 sits inside #domainSection to the left of ℹ️; no ← Home button; no ℹ️ on #recentActions)
      if (document.querySelector("#domainHomeLink, #ownerHomeLink")) {
        problems.push("LEGACY_HOME_LINK_PRESENT");
      }
      if (document.querySelector("#recentActions .module-info, #help-recentActions, #info-recentActions")) {
        problems.push("RECENT_ACTIONS_HELP_PRESENT");
      }
      const domSec = document.querySelector("#domainSection");
      if (vis(domSec)) {
        const copy = domSec.querySelector(":scope > #domainCopyLink");
        const info = domSec.querySelector(":scope > #help-domainSection");
        const title = domSec.querySelector(":scope > #domainTitle");
        if (vis(copy) && vis(info)) {
          const copyTxt = (copy.textContent || "").trim();
          if (copyTxt !== "🔗" && copyTxt !== "✅") {
            problems.push(`DOMAIN_COPY_NOT_ICON_ONLY text=${JSON.stringify(copyTxt)}`);
          }
          const rs = domSec.getBoundingClientRect(), rc = copy.getBoundingClientRect(), ri = info.getBoundingClientRect();
          if (rc.left < rs.left - 1 || rc.right > rs.right + 1 || rc.top < rs.top - 1 || rc.bottom > rs.bottom + 1) {
            problems.push(`DOMAIN_COPY_OUTSIDE_MODULE copy=${JSON.stringify(rc)} sec=${JSON.stringify(rs)}`);
          }
          const isLong = domSec.classList.contains("is-long-title");
          if (isLong) {
            const rDiff = Math.abs(ri.right - rc.right);
            if (rDiff > 2.5) problems.push(`DOMAIN_LONG_COPY_INFO_RALIGN diff=${rDiff.toFixed(1)}px`);
            const vGap = ri.top - rc.bottom;
            if (vGap < 2 || vGap > 18) problems.push(`DOMAIN_LONG_COPY_INFO_VGAP gap=${vGap.toFixed(1)}px`);
          } else {
            const gap = ri.left - rc.right;
            if (gap < 4 || gap > 16) problems.push(`DOMAIN_COPY_INFO_GAP gap=${gap.toFixed(1)}px`);
            const cyDiff = Math.abs((ri.top + ri.bottom) / 2 - (rc.top + rc.bottom) / 2);
            if (cyDiff > 2.5) problems.push(`DOMAIN_COPY_INFO_VALIGN diff=${cyDiff.toFixed(1)}px`);
          }
          const hDiff = Math.abs(ri.height - rc.height);
          if (hDiff > 2.5) problems.push(`DOMAIN_COPY_INFO_HEIGHT diff=${hDiff.toFixed(1)}px`);
          const wDiff = Math.abs(ri.width - rc.width);
          if (wDiff > 2.5) problems.push(`DOMAIN_COPY_INFO_WIDTH diff=${wDiff.toFixed(1)}px (${rc.width.toFixed(1)} vs ${ri.width.toFixed(1)})`);
          if (vis(title)) {
            const rt = title.getBoundingClientRect();
            for (const [lbl, rb] of [["COPY", rc], ["INFO", ri]]) {
              const overlapX = Math.min(rt.right, rb.right) - Math.max(rt.left, rb.left);
              const overlapY = Math.min(rt.bottom, rb.bottom) - Math.max(rt.top, rb.top);
              if (overlapX > 1 && overlapY > 1) {
                problems.push(`DOMAIN_${lbl}_OVERLAPS_TITLE overlap=${overlapX.toFixed(1)}x${overlapY.toFixed(1)}px`);
              }
            }
          }
        }
      }

      // H. No horizontal overflow
      if (document.documentElement.scrollWidth > innerWidth + 1) {
        problems.push(`OVERFLOW scrollWidth=${document.documentElement.scrollWidth} innerWidth=${innerWidth}`);
      }

      // I. Never underline any domain (neither on the domain element nor on any wrapping domain link)
      for (const node of [...document.querySelectorAll('.domain-name, .domain-tile, .domain-tile-inline, .owner-primary-link, .ticker-chip, .idea, a[href*="/d/"]')].filter(vis)) {
        const line = getComputedStyle(node).textDecorationLine;
        if (line && line !== "none") {
          problems.push(`DOMAIN_UNDERLINED line=${line}: ${tag(node)}`);
        }
      }
      return problems;
    });
    assert.deepEqual(issues, [], `UI geometry issues on ${label}: ${JSON.stringify(issues, null, 2)}`);
  };

  const nowAudit = Date.now();
  const auditMarketItems = [
    {
      id: "e".repeat(64),
      kind: "auction",
      name: "nebula",
      seller: mainOwner,
      price: "100.000000",
      status: "OPEN",
      autoSettle: true,
      high: { payer: peerOwner, amount: "120.000000" },
      closes: nowAudit + 3600000,
      window: 3600000,
      quiet: 3600000,
      history: [{ event: "bid", amount: "120.000000", at: nowAudit - 600000, payer: peerOwner }],
    },
    {
      id: "f".repeat(64),
      kind: "auction",
      name: "star",
      seller: peerOwner,
      price: "50.000000",
      status: "OPEN",
      autoSettle: true,
      high: null,
      closes: 0,
      window: 86400000,
      quiet: 3600000,
      history: [{ event: "opened", amount: "50.000000", at: nowAudit - 1200000 }],
    },
    {
      id: "d".repeat(64),
      kind: "fixed",
      name: "vault",
      seller: peerOwner,
      price: "250.000000",
      status: "OPEN",
      autoSettle: true,
      high: null,
      closes: 0,
      history: [{ event: "listed", amount: "250.000000", at: nowAudit - 1800000 }],
    },
    {
      id: "c".repeat(64),
      kind: "fixed",
      name: "orbit",
      seller: mainOwner,
      price: "300.000000",
      status: "OPEN",
      autoSettle: true,
      high: null,
      closes: 0,
      history: [{ event: "listed", amount: "300.000000", at: nowAudit - 1500000 }],
    },
    {
      id: "9".repeat(64),
      kind: "fixed",
      name: "done1",
      seller: peerOwner,
      price: "90.000000",
      status: "COMPLETE",
      autoSettle: true,
      settlement: "COMPLETE",
      high: { payer: mainOwner, amount: "90.000000" },
      closes: nowAudit - 500000,
      history: [{ event: "Payment and title complete", amount: "90.000000", at: nowAudit - 400000 }],
    },
    {
      id: "8".repeat(64),
      kind: "auction",
      name: "exp1",
      seller: peerOwner,
      price: "40.000000",
      status: "CANCELLED",
      autoSettle: true,
      high: null,
      closes: nowAudit - 900000,
      history: [{ event: "Expired; original payer refund due", at: nowAudit - 800000 }],
    },
    {
      id: "7".repeat(64),
      kind: "fixed",
      name: "issue1",
      seller: mainOwner,
      price: "75.000000",
      status: "SETTLING",
      autoSettle: true,
      settlement: "TITLE_PENDING",
      high: { payer: peerOwner, amount: "75.000000" },
      closes: nowAudit - 100000,
      history: [{ event: "Purchase paid; automatic settlement queued", amount: "75.000000", at: nowAudit - 100000 }],
    },
  ];
  const footerArmyOwner = "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U";
  h.payload.state.deeds["deed-army-footer"] = {
    id: "deed-army-footer",
    name: "army",
    owner: footerArmyOwner,
    parentId: null,
    retired: false,
    version: 1,
    ownerVersion: 1,
    rights: { kind: "permanent" },
    records: [],
    metadata: [{ cid: "bafkreig6yhxy46wina3er5aekxvbrpi4tzomftvidfmyany4c3dif5d2hi", document: { schema: "poa-domains.profile.v1", version: 1, image: `ipfs://${mockAvatarCid}` } }],
  };
  h.payload.state.names.army = { name: "army", key: "army", activeId: "deed-army-footer", auctionId: null };
  h.payload.state.deeds["deed-maxi-footer"] = {
    id: "deed-maxi-footer",
    name: "maxi",
    owner: footerArmyOwner,
    parentId: null,
    retired: false,
    version: 1,
    ownerVersion: 1,
    rights: { kind: "permanent" },
    records: [],
    metadata: [],
  };
  h.payload.state.names.maxi = { name: "maxi", key: "maxi", activeId: "deed-maxi-footer", auctionId: null };
  h.payload.state.primaryNames = { ...(h.payload.state.primaryNames ?? {}), [footerArmyOwner]: "army" };
  h.cap = { ...h.cap, escrow: { ...(h.cap.escrow ?? {}), enabled: true } };

  for (const vp of [
    { name: "desktop-1280", width: 1280, height: 900 },
    { name: "mobile-390", width: 390, height: 844 },
  ]) {
    let marketHigh = "120.000000";
    const currentAuditItems = () => [
      { ...auditMarketItems[0], high: { payer: peerOwner, amount: marketHigh } },
      ...auditMarketItems.slice(1),
    ];
    const ctxGeom = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const pageGeom = await ctxGeom.newPage();
    const geomErrors = [];
    pageGeom.on("pageerror", (e) => geomErrors.push(e.message));
    await pageGeom.route("https://**", (r) => r.abort());
    await pageGeom.route("**/v1/escrow/capabilities", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          enabled: true,
          held: false,
          mock: false,
          instantSettlement: true,
          address: mainOwner,
          registryId: h.cap.registryId,
          serverTime: nowAudit,
          limits: { perTransaction: "10000.000000", daily: "50000.000000" },
        }),
      }),
    );
    await pageGeom.route("**/v1/escrow/market*", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: currentAuditItems(), serverTime: nowAudit }),
      }),
    );
    await pageGeom.route("**/v1/escrow/domain*", (r) => {
      const u = new URL(r.request().url());
      const nm = u.searchParams.get("name") || "";
      return r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: currentAuditItems().filter((it) => it.name === nm),
          serverTime: nowAudit,
        }),
      });
    });
    await pageGeom.route("**/v1/feedback/challenge", (r) =>
      r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          enabled: true,
          challengeId: "geom1",
          captchaUrl: "/v1/feedback/captcha/geom1",
          powSalt: "salt",
          powBits: 0,
          minDwellMs: 0,
        }),
      }),
    );
    await pageGeom.route("**/v1/feedback/captcha/*", (r) =>
      r.fulfill({
        status: 200,
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="56"><rect width="180" height="56" fill="#09131a"/></svg>',
      }),
    );
    await pageGeom.route(`**/v1/media/${mockAvatarCid}`, (r) =>
      r.fulfill({ status: 200, contentType: "image/png", body: samplePng }),
    );

    // 1) Find tab: add an available POA name AND a POA auction bid, then simulate an outbid so reviewBtn + raiseBtn render side-by-side
    await pageGeom.goto(`${h.url}/?q=freshgeom`);
    await pageGeom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageGeom.locator("#termsAgreeBtn").click();
    await pageGeom.locator("#addToCartBtn").click();
    await pageGeom.locator("#searchInput").fill("nebula");
    await pageGeom.locator("#searchBtn").click();
    await expect(pageGeom.locator("#searchResult .inline-controls")).toBeVisible();
    await pageGeom.locator("#addToCartBtn").click();
    // Simulate higher bid on nebula and reload to trigger outbid reviewBtn + raiseBtn in cart
    marketHigh = "150.000000";
    await pageGeom.goto(`${h.url}/?q=nebula`);
    await pageGeom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageGeom.locator("#searchResult .inline-controls")).toBeVisible();
    await expect(pageGeom.locator("#cartList")).toContainText("Raise max bid");
    await auditUiGeometry(pageGeom, `${vp.name}:find-auction-and-cart`);
    const searchGeom = await pageGeom.evaluate(() => {
      const inp = document.getElementById("searchInput");
      const btn = document.getElementById("searchBtn");
      const info = document.getElementById("help-searchSection");
      const lbl = document.getElementById("searchLabel");
      const ir = inp.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const hr = info.getBoundingClientRect();
      const lr = lbl.getBoundingClientRect();
      const is = getComputedStyle(inp);
      const bs = getComputedStyle(btn);
      return {
        gapX: Math.abs(br.left - ir.right),
        diffTop: Math.abs(br.top - ir.top),
        diffHeight: Math.abs(br.height - ir.height),
        rTR: is.borderTopRightRadius,
        rBR: is.borderBottomRightRadius,
        rTL: bs.borderTopLeftRadius,
        rBL: bs.borderBottomLeftRadius,
        labelHidden: lr.width <= 1 && lr.height <= 1,
        infoInsideInput: hr.left > ir.left && hr.right < ir.right && hr.top > ir.top && hr.bottom < ir.bottom,
        infoBeforeBtn: hr.right < br.left && br.left - hr.right >= 4,
      };
    });
    assert.ok(searchGeom.gapX <= 1 && searchGeom.diffTop <= 1 && searchGeom.diffHeight <= 1, `Main search input & button must connect inline (${vp.name}): ${JSON.stringify(searchGeom)}`);
    assert.deepEqual([searchGeom.rTR, searchGeom.rBR, searchGeom.rTL, searchGeom.rBL], ["0px", "0px", "0px", "0px"], `Connected seam must have square edges (${vp.name}): ${JSON.stringify(searchGeom)}`);
    assert.ok(searchGeom.labelHidden && searchGeom.infoInsideInput && searchGeom.infoBeforeBtn, `Check Availability label must be hidden and info icon positioned far-right inside search input before search button (${vp.name}): ${JSON.stringify(searchGeom)}`);

    // 2) Auctions tab (Current live auction + Upcoming queued auction)
    await pageGeom.locator("#tabAuctions").click();
    await expect(pageGeom.locator("#auctions .auction-bid-controls").first()).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:auctions-current`);
    await pageGeom.locator("#auctionTabUpcoming").click();
    await expect(pageGeom.locator("#auctions .auction-bid-controls").first()).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:auctions-upcoming`);

    // 3) For sale tab
    await pageGeom.locator("#tabMarket").click();
    await expect(pageGeom.locator("#marketplace article.card").first()).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:market`);

    // 4) Explore tab
    await pageGeom.locator("#tabExplore").click();
    await expect(pageGeom.locator("#names article.card").first()).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:explore`);

    // 5) Manage domains + 🪙 My POA (compact collapsible #escrowMarket with 4 status tabs + 🚫 self-buy/self-bid popup icons!)
    await pageGeom.locator("#tabEscrow").click();
    await pageGeom.locator("#manageOwner").fill(mainOwner);
    await pageGeom.locator("#manageLookup").click();
    await expect(pageGeom.locator('#manageNames article[data-domain-name="nebula"]')).toBeVisible();
    // Default #escrowMarket tab shows ONLY the 4 available items (Completed/Expired/Issues live in separate tabs!)
    await expect(pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="available"]')).toHaveAttribute("aria-selected", "true");
    await expect(pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="completed"]')).toContainText("(1)");
    await expect(pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="expired"]')).toContainText("(1)");
    await expect(pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="issues"]')).toContainText("(1)");
    await expect(pageGeom.locator("#escrowMarket article.card")).toHaveCount(4);
    // Open Transfer & confirm on comet card AND open profile editor with ETH checksum hint on nebula card
    const cometCardG = pageGeom.locator('#manageNames article[data-domain-name="comet"]');
    await cometCardG.locator('button[data-transfer-toggle="comet"]').click();
    await cometCardG.locator('input[data-transfer-recipient="comet"]').fill(peerOwner);
    await cometCardG.locator('button[data-transfer-review="comet"]').click();
    await expect(cometCardG.locator('[data-transfer-confirm-box="comet"]')).toBeVisible();
    // Trigger ETH checksum mismatch button on nebula profile
    const nebulaCardG = pageGeom.locator('#manageNames article[data-domain-name="nebula"]');
    await nebulaCardG.locator(".profile-editor summary").click();
    await nebulaCardG.locator('input[data-profile-field="eth"]').fill("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed");
    await expect(nebulaCardG.locator(".profile-eth-fix")).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:manage-and-escrow-market`);

    // Explicitly verify #escrowMarket compact collapsible rows, 4 status tabs, and 🚫 self-buy/self-bid popup icons:
    const withPoaBtns = await pageGeom.evaluate(() =>
      [...document.querySelectorAll("button")]
        .filter((b) => !b.hidden && /with POA/i.test(b.textContent ?? ""))
        .map((b) => b.textContent?.trim()),
    );
    assert.deepEqual(withPoaBtns, [], `No visible button should say "with POA": ${JSON.stringify(withPoaBtns)}`);

    // Own auction ("nebula") and own fixed-price listing ("orbit") show compact 🚫 popup icons next to domain, zero legacy handover button (autoSettle=true)
    const nebulaEscrowCard = pageGeom.locator("#escrowMarket article.card", { has: pageGeom.locator("h3", { hasText: "nebula" }) });
    const orbitEscrowCard = pageGeom.locator("#escrowMarket article.card", { has: pageGeom.locator("h3", { hasText: "orbit" }) });
    await expect(nebulaEscrowCard).toHaveAttribute("data-escrow-expanded", "0");
    await expect(nebulaEscrowCard.locator(".escrow-card-details")).toBeHidden();
    await expect(nebulaEscrowCard.locator(".self-bid-btn")).toBeVisible();
    await expect(nebulaEscrowCard.locator(".self-bid-btn")).toHaveText("🚫");
    await expect(nebulaEscrowCard.getByRole("button", { name: "🏷️ Bid", exact: true })).toBeHidden();
    await expect(nebulaEscrowCard.getByRole("button", { name: /finish handover/ })).toHaveCount(0);
    // Click 🚫 on own fixed-price listing "orbit" -> popover shows exact user-requested buy message!
    await expect(orbitEscrowCard.locator(".self-bid-btn")).toBeVisible();
    await orbitEscrowCard.locator(".self-bid-btn").click();
    await expect(orbitEscrowCard.locator(".self-bid-popover")).toBeVisible();
    await expect(orbitEscrowCard.locator(".self-bid-popover")).toContainText(
      "You can't buy your own domain. Update your public key or domain name in the Public owner address field to buy with another account.",
    );
    await orbitEscrowCard.locator(".self-bid-popover .info-close").click();
    await expect(orbitEscrowCard.locator(".self-bid-popover")).toBeHidden();

    // Expand and collapse "star" row on click
    const starEscrowCard = pageGeom.locator("#escrowMarket article.card", { has: pageGeom.locator("h3", { hasText: "star" }) });
    const vaultEscrowCard = pageGeom.locator("#escrowMarket article.card", { has: pageGeom.locator("h3", { hasText: "vault" }) });
    await expect(starEscrowCard.locator(".escrow-card-details")).toBeHidden();
    await starEscrowCard.locator(".escrow-expand-btn").click();
    await expect(starEscrowCard).toHaveAttribute("data-escrow-expanded", "1");
    await expect(starEscrowCard.locator(".escrow-card-details")).toBeVisible();
    await expect(starEscrowCard.locator(".escrow-card-details")).toContainText(/Automatic settlement/i);
    await starEscrowCard.locator(".escrow-expand-btn").click();
    await expect(starEscrowCard.locator(".escrow-card-details")).toBeHidden();
    // Clicking the domain heading link in Manage (#escrowMarket) navigates to its domain page instead of expanding the fold
    const starDomainLink = starEscrowCard.locator("h3 a.domain-link");
    await expect(starDomainLink).toHaveAttribute("href", "/d/star");
    await starDomainLink.click();
    await expect(pageGeom.locator("#domainTitle")).toContainText(/star/i);
    await expect.poll(() => new URL(pageGeom.url()).pathname).toBe("/d/star");
    await pageGeom.goBack();
    if (!(await pageGeom.locator("#escrowMarket").isVisible())) {
      await pageGeom.locator("#tabEscrow").click();
    }
    await expect(starEscrowCard).toHaveAttribute("data-escrow-expanded", "0");
    await expect(starEscrowCard.locator(".escrow-card-details")).toBeHidden();
    const expandRights = await pageGeom.evaluate(() =>
      [...document.querySelectorAll("#escrowMarket article.card .escrow-expand-btn")].map((b) => Math.round(b.getBoundingClientRect().right)),
    );
    assert.equal(expandRights.length, 4);
    assert.ok(
      Math.max(...expandRights) - Math.min(...expandRights) <= 2,
      `Expand buttons should align flush-right across peer and own rows (${vp.name}): ${JSON.stringify(expandRights)}`,
    );
    if (vp.width <= 600) {
      const mobileLeftOffsets = await pageGeom.evaluate(() =>
        [...document.querySelectorAll("#escrowMarket article.card.escrow-compact")]
          .filter((c) => {
            const act = c.querySelector(".escrow-card-actions");
            return act && !act.hidden && act.getBoundingClientRect().width > 0;
          })
          .map((c) => Math.round(Math.abs(c.querySelector(".escrow-card-actions").getBoundingClientRect().left - c.querySelector("h3").getBoundingClientRect().left))),
      );
      assert.ok(mobileLeftOffsets.length >= 2, `Expected visible compact action rows on ${vp.name}`);
      assert.ok(
        mobileLeftOffsets.every((dx) => dx <= 2),
        `Compact escrow action buttons should align flush-left with domain heading on mobile (${vp.name}): ${JSON.stringify(mobileLeftOffsets)}`,
      );
    }

    // Verify Completed / Expired / Issues tabs show only their respective items
    await pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="completed"]').click();
    await expect(pageGeom.locator("#escrowMarket article.card")).toHaveCount(1);
    await expect(pageGeom.locator("#escrowMarket article.card h3")).toHaveAttribute("data-domain-name", "done1");
    await pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="expired"]').click();
    await expect(pageGeom.locator("#escrowMarket article.card")).toHaveCount(1);
    await expect(pageGeom.locator("#escrowMarket article.card h3")).toHaveAttribute("data-domain-name", "exp1");
    await pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="issues"]').click();
    await expect(pageGeom.locator("#escrowMarket article.card")).toHaveCount(1);
    await expect(pageGeom.locator("#escrowMarket article.card h3")).toHaveAttribute("data-domain-name", "issue1");
    await expect(pageGeom.locator('#escrowMarket article.card button', { hasText: /Repair title/ })).toBeVisible();
    await pageGeom.locator('#escrowMarket .escrow-market-tab[data-escrow-market-tab="available"]').click();
    await expect(pageGeom.locator("#escrowMarket article.card")).toHaveCount(4);

    const escrowCardItems = await starEscrowCard.evaluate((card) =>
      [...card.querySelectorAll(".escrow-card-actions > button, .escrow-card-actions > label.use-deposit-toggle")].map((el) => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, text: el.textContent.trim(), top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
      }),
    );
    assert.equal(escrowCardItems.length, 2, `Expected Bid + Use deposit on peer auction escrow card, got ${JSON.stringify(escrowCardItems)}`);
    assert.equal(escrowCardItems[0].text, "🏷️ Bid");
    assert.equal(escrowCardItems[1].text, "Use deposit");
    assert.ok(
      Math.abs(escrowCardItems[0].height - escrowCardItems[1].height) <= 2,
      `Escrow Bid vs Use deposit height mismatch: ${JSON.stringify(escrowCardItems)}`,
    );
    if (Math.abs(escrowCardItems[0].top - escrowCardItems[1].top) < 10) {
      assert.ok(
        escrowCardItems[1].left - escrowCardItems[0].right >= 6,
        `Escrow Bid and Use deposit too close together: ${JSON.stringify(escrowCardItems)}`,
      );
    }

    // Verify multi-item Bid / Buy + "Use deposit" checkbox updates both #escrowPrompt AND adds all items to Cart!
    await pageGeom.locator("#escrowPayer").fill(mainOwner);
    // 1) Bid on "star" using deposit
    await starEscrowCard.getByLabel("Use deposit").check();
    await starEscrowCard.getByRole("button", { name: "🏷️ Bid", exact: true }).click();
    await expect(pageGeom.locator("#escrowPrompt")).toContainText('"action": "bid"');
    // 2) Buy fixed-price "vault" using deposit
    await vaultEscrowCard.getByLabel("Use deposit").check();
    await vaultEscrowCard.getByRole("button", { name: "🛍️ Buy", exact: true }).click();
    await expect(pageGeom.locator("#escrowPrompt")).toContainText('"action": "buy"');
    // 3) Uncheck "Use deposit" on "star" -> clicking Bid switches #escrowPrompt to funding intent AND updates Cart prompt
    await starEscrowCard.getByLabel("Use deposit").uncheck();
    await starEscrowCard.getByRole("button", { name: "🏷️ Bid", exact: true }).click();
    await expect(pageGeom.locator("#escrowPrompt")).toContainText('"action": "intent"');

    // Also verify Listings excludes mainOwner's own fixed-price listing "orbit" when their address is captured (it lives in Manage > Currently Listed)
    await pageGeom.locator("#tabMarket").click();
    await expect(pageGeom.locator("#marketplace article.card", { has: pageGeom.locator("h4", { hasText: "orbit" }) })).toHaveCount(0);
    await expect(pageGeom.locator("#marketplace article.card", { has: pageGeom.locator("h4", { hasText: "vault" }) })).toBeVisible();
    await expect(pageGeom.locator("#marketSection").getByRole("button", { name: /My POA/i })).toHaveCount(0);

    // Also verify Auctions tab blocks self-bidding on mainOwner's own "nebula" via 🚫 popup icon and links back to Public owner address!
    await pageGeom.locator("#tabAuctions").click();
    await pageGeom.locator("#auctionTabCurrent").click();
    const nebulaAucCard = pageGeom.locator("#auctions article.card", { has: pageGeom.locator("h4", { hasText: "nebula" }) });
    await expect(nebulaAucCard.locator(".self-bid-btn")).toBeVisible();
    await expect(nebulaAucCard.locator(".auction-bid-controls")).toHaveCount(0);
    await nebulaAucCard.locator(".self-bid-btn").click();
    await expect(nebulaAucCard.locator(".self-bid-popover")).toBeVisible();
    await expect(nebulaAucCard.locator(".self-bid-popover")).toContainText(/Public owner address/i);
    await nebulaAucCard.locator(".self-bid-popover .self-bid-go").click();
    await expect(pageGeom.locator("#manageOwner")).toBeFocused();

    // 6) Floating Cart modal + Bug / Feature modal (verify multi-item cart with star + vault + Use deposit prompt + top/bottom Clear & Close!)
    await pageGeom.locator("#floatingCartBtn").click();
    await expect(pageGeom.locator("#floatingCartPanel")).toBeVisible();
    await expect(pageGeom.locator("#floatingCartClearTop")).toHaveText("🗑️");
    await expect(pageGeom.locator("#floatingCartClose")).toHaveText("❌");
    await expect(pageGeom.locator("#floatingCartClear")).toHaveText("🗑️");
    await expect(pageGeom.locator("#floatingCartCloseBottom")).toHaveText("❌");
    const topBtnRow = await pageGeom.evaluate(() => {
      const h2 = document.getElementById("floatingCartHeading").getBoundingClientRect();
      const clr = document.getElementById("floatingCartClearTop").getBoundingClientRect();
      const info = document.getElementById("help-floatingCartPanel").getBoundingClientRect();
      const cls = document.getElementById("floatingCartClose").getBoundingClientRect();
      return { headingClearGap: clr.left - h2.right, clearInfoGap: info.left - clr.right, infoCloseGap: cls.left - info.right, dy: Math.max(Math.abs(clr.top - info.top), Math.abs(info.top - cls.top)) };
    });
    assert.ok(topBtnRow.clearInfoGap >= 0 && topBtnRow.infoCloseGap >= 0 && topBtnRow.dy < 2, JSON.stringify(topBtnRow));
    await expect(pageGeom.locator("#floatingCartList")).toContainText("star");
    await expect(pageGeom.locator("#floatingCartList")).toContainText("vault");
    // Remove own/outbid nebula from earlier step so handoff builds cleanly and verify in-cart notice + Use deposit prompt update live
    const nebulaRemove = pageGeom.locator('#floatingCartList button[aria-label="Remove nebula from cart"]');
    if (await nebulaRemove.count()) {
      await nebulaRemove.click();
      await expect(pageGeom.locator("#floatingCartNotice")).toBeVisible();
      await expect(pageGeom.locator("#floatingCartNotice")).toContainText("Removed nebula from cart");
    }
    await expect(pageGeom.locator("#floatingCartPrompt")).toContainText("[BUY LISTING · USE DEPOSIT] vault");
    await expect(pageGeom.locator("#floatingCartPrompt")).toContainText("[AUCTION BID] star");
    await expect(pageGeom.locator("#floatingCartPrompt")).toContainText("MIXED — existing deposit + new POA");
    // Toggle "Use deposit" for star right inside Floating Cart -> prompt updates live AND syncs escrow card checkbox!
    await pageGeom.locator('#floatingCartList input[data-cart-use-deposit="star"]').check();
    await expect(pageGeom.locator("#floatingCartPrompt")).toContainText("[AUCTION BID · USE DEPOSIT] star");
    assert.equal(await starEscrowCard.getByLabel("Use deposit").isChecked(), true);
    await auditUiGeometry(pageGeom, `${vp.name}:floating-cart-modal`);
    // Top-right 🗑️ Clear empties the cart and reflects the change in #floatingCartNotice; bottom ❌ closes the cart
    await pageGeom.locator("#floatingCartClearTop").click();
    await expect(pageGeom.locator("#cartCount")).toHaveText("0");
    await expect(pageGeom.locator("#floatingCartNotice")).toBeVisible();
    await expect(pageGeom.locator("#floatingCartNotice")).toContainText("Cart cleared");
    await auditUiGeometry(pageGeom, `${vp.name}:floating-cart-cleared`);
    await pageGeom.locator("#floatingCartCloseBottom").click();
    await expect(pageGeom.locator("#floatingCartPanel")).toBeHidden();
    await pageGeom.locator("#openFeedbackBtn").click();
    await expect(pageGeom.locator("#feedbackModal")).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:feedback-modal`);
    await pageGeom.locator("#feedbackClose").click();

    // 7) Domain page (/d/nebula with #escrowDomain active auction card + #domainCopyLink inside #domainSection + #domainListing)
    await pageGeom.goto(`${h.url}/d/nebula`);
    await pageGeom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageGeom.locator("#domainHomeLink")).toHaveCount(0);
    await expect(pageGeom.locator("#domainSection > #domainCopyLink")).toBeVisible();
    await expect(pageGeom.locator("#domainSection > #domainCopyLink")).toHaveText("🔗");
    await expect(pageGeom.locator("#recentActions .module-info, #help-recentActions, #info-recentActions")).toHaveCount(0);
    await expect(pageGeom.locator("#escrowDomain article.card")).toHaveCount(1);
    await expect(pageGeom.locator("#domainListing a.owner-primary-link").first()).toHaveAttribute("href", "/d/peer");
    await expect(pageGeom.locator("#domainListing a.owner-addr-link").first()).toHaveAttribute("href", "/p/peer");
    await expect(pageGeom.locator("#domainListing .self-bid-notice")).toBeVisible();
    await expect(pageGeom.locator("#escrowDomain .self-bid-notice")).toBeVisible();
    // Footer credit puts line break after "MADE WITH ❤️ in SANFRANCISCO" and pulls main domain (army) + avatar icon + Owner Profile link + POA copy icon
    await expect(pageGeom.locator(".footer-credit br")).toHaveCount(1);
    const creditBreakOk = await pageGeom.evaluate(() => {
      const made = document.querySelector("#footerCreditMade");
      const city = document.querySelector("#footerCreditCity");
      const owner = document.querySelector("#footerCreditOwner");
      if (!made || !city || !owner) return false;
      const topBottom = Math.max(made.getBoundingClientRect().bottom, city.getBoundingClientRect().bottom);
      return owner.getBoundingClientRect().top >= topBottom - 2;
    });
    assert.equal(creditBreakOk, true, "Footer credit owner must appear on a new line below 'MADE WITH ❤️ in SANFRANCISCO'");
    await expect(pageGeom.locator("#footerCreditMade a")).toHaveAttribute("href", "/d/made");
    assert.equal(await pageGeom.locator("#footerCreditMade a").innerText(), "MADE");
    await expect(pageGeom.locator("#footerCreditWith a")).toHaveAttribute("href", "/d/with");
    assert.equal(await pageGeom.locator("#footerCreditWith a").innerText(), "WITH");
    await expect(pageGeom.locator("#footerCreditHeart a")).toHaveAttribute("href", "/d/%E2%9D%A4%EF%B8%8F");
    assert.equal(await pageGeom.locator("#footerCreditHeart a").innerText(), "❤️");
    await expect(pageGeom.locator("#footerCreditCity a")).toHaveAttribute("href", "/d/sanfrancisco");
    assert.equal(await pageGeom.locator("#footerCreditCity a").innerText(), "SANFRANCISCO");
    await expect(pageGeom.locator("#footerCreditOwner a.owner-primary-link")).toHaveAttribute("href", "/d/army");
    await expect(pageGeom.locator("#footerCreditOwner a.owner-primary-link .domain-name")).toHaveText("army");
    await expect(pageGeom.locator("#footerCreditOwner a.owner-primary-link .domain-header-avatar-xs img")).toHaveAttribute("src", `/v1/media/${mockAvatarCid}`);
    await expect(pageGeom.locator("#footerCreditOwner a.owner-addr-link")).toHaveAttribute("href", "/p/army");
    await expect(pageGeom.locator("#footerCreditOwner a.owner-addr-link")).toHaveText("poa12...rQ5U");
    await expect(pageGeom.locator("#footerCreditOwner button.poa-copy-btn")).toHaveAttribute("data-copy-address", footerArmyOwner);
    await expect(pageGeom.locator("#footerCreditDomain a.owner-primary-link")).toHaveAttribute("href", "/d/maxi");
    await expect(pageGeom.locator("#footerCreditDomain a.owner-primary-link .domain-name")).toHaveText("maxi");
    assert.equal(await pageGeom.locator("#footerCreditDomain a.owner-primary-link .domain-name").innerText(), "MAXI");
    await expect(pageGeom.locator("#footerCreditDomain .domain-header-avatar-xs")).toHaveText("M");
    await expect(pageGeom.locator('.footer-credit a[href*="maxi.grok.me"]')).toHaveCount(0);
    // Never underline domains in footer credit — at rest OR on hover (while address links keep underline)
    for (const sel of ["#footerCreditMade a", "#footerCreditWith a", "#footerCreditHeart a", "#footerCreditCity a", "#footerCreditOwner a.owner-primary-link", "#footerCreditDomain a.owner-primary-link"]) {
      const link = pageGeom.locator(sel);
      await link.hover();
      const dec = await link.evaluate((a) => ({
        a: getComputedStyle(a).textDecorationLine,
        span: getComputedStyle(a.querySelector(".domain-name") || a).textDecorationLine,
      }));
      assert.equal(dec.a, "none", `Hovered domain link ${sel} must never be underlined`);
      assert.equal(dec.span, "none", `Hovered domain tile ${sel} must never be underlined`);
    }
    await auditUiGeometry(pageGeom, `${vp.name}:domain-page-with-escrow`);

    // 8) Owner Profile page (/p/nebula)
    await pageGeom.goto(`${h.url}/p/nebula`);
    await pageGeom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageGeom.locator("#ownerMain")).toBeVisible();
    await expect(pageGeom.locator("#ownerHomeLink")).toHaveCount(0);
    // Active auction ("nebula") shows 🔨 icon on both #ownerTitle and #ownerNames, non-listed ("comet") shows none
    const ownerNebulaCard = pageGeom.locator("#ownerNames article.card", { has: pageGeom.locator("h4", { hasText: "nebula" }) });
    const ownerCometCard = pageGeom.locator("#ownerNames article.card", { has: pageGeom.locator("h4", { hasText: "comet" }) });
    await expect(ownerNebulaCard.locator(".owner-sale-badge")).toBeVisible();
    await expect(ownerNebulaCard.locator(".owner-sale-badge")).toHaveText("🔨");
    await expect(ownerNebulaCard.locator(".owner-sale-badge")).toHaveAttribute("data-sale-kind", "auction");
    await expect(ownerCometCard.locator(".owner-sale-badge")).toHaveCount(0);
    await expect(pageGeom.locator("#ownerTitle .owner-sale-badge")).toBeVisible();
    await auditUiGeometry(pageGeom, `${vp.name}:owner-profile-page`);

    assert.deepEqual(geomErrors, [], `Page errors on ${vp.name}: ${JSON.stringify(geomErrors)}`);
    await ctxGeom.close();
  }

  // 11. Near-real-time top ticker: chronologically merges registry seconds & escrow ms, caps at 100 chips,
  //     and auto-pulls a newly arrived action within one background poll while jumping scrollLeft back to 0.
  {
    const baseSec = Math.floor(Date.now() / 1000) - 2000;
    const prevReceipts = h.payload.state.receipts;
    const prevDeeds = h.payload.state.deeds;
    const prevNames = h.payload.state.names;
    const prevSeq = h.payload.state.sequence;
    const prevTime = h.payload.state.time;
    const prevObsTime = h.payload.observedServerTime;
    const tickerReceipts = {};
    const tickerDeeds = { ...prevDeeds };
    const tickerNames = { ...prevNames };
    for (let i = 1; i <= 115; i++) {
      const id = `ticker-deed-${i}`;
      const nm = `tick${i}`;
      tickerDeeds[id] = { id, name: nm, owner: peerOwner, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
      tickerNames[nm] = { name: nm, key: nm, activeId: id, auctionId: null };
      tickerReceipts[`tr-${i}`] = { intentId: `tr-${i}`, sequence: 1000 + i, time: baseSec + i * 5, status: "succeeded", result: { deedId: id, owner: peerOwner } };
    }
    h.payload.state.deeds = tickerDeeds;
    h.payload.state.names = tickerNames;
    h.payload.state.receipts = tickerReceipts;
    h.payload.state.sequence = 1115;
    h.payload.state.time = baseSec + 115 * 5;
    h.payload.observedServerTime = baseSec + 115 * 5;
    const staleDoneAuction = {
      id: "e".repeat(64),
      kind: "auction",
      name: "ancientwon",
      seller: peerOwner,
      price: "100.000000",
      status: "COMPLETE",
      awaitingFirstBid: false,
      high: { payer: mainOwner, amount: "100.000000" },
      closes: (baseSec - 86400) * 1000,
      history: [{ event: "Payment and title complete", at: (baseSec - 86400) * 1000, amount: "100.000000" }],
    };
    const ctxTicker = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageTicker = await ctxTicker.newPage();
    const tickerErrors = [];
    pageTicker.on("pageerror", (e) => tickerErrors.push(e.message));
    await pageTicker.route("https://**", (r) => r.abort());
    await pageTicker.route("**/v1/escrow/market*", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [staleDoneAuction], serverTime: Date.now() }) }),
    );
    await pageTicker.goto(h.url);
    await pageTicker.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageTicker.locator("#termsAgreeBtn").click();
    await expect(pageTicker.locator("#liveTickerTrack .ticker-chip")).toHaveCount(100);
    await expect(pageTicker.locator("#liveTickerTrack .ticker-chip").first()).toContainText("tick115");
    assert.equal((await pageTicker.locator("#liveTickerTrack").innerText()).includes("ANCIENTWON"), false);
    assert.ok((await pageTicker.locator("#liveTickerTrack .ticker-chip").first().innerText()).includes("TICK115"), "Ticker domain name must render uppercase");
    // Desktop hover scales ticker chip & proposed domain idea by 10%, returns to normal size off-hover,
    // and recovers scrolling after hover+window-blur or mouse-click focus on .ideas-row.
    const firstChip = pageTicker.locator("#liveTickerTrack .ticker-chip").first();
    const chipBase = await firstChip.boundingBox();
    await firstChip.hover();
    await pageTicker.waitForTimeout(240);
    const chipHover = await firstChip.boundingBox();
    assert.ok(chipHover.width / chipBase.width > 1.07 && chipHover.width / chipBase.width < 1.13, `Expected ~10% ticker chip hover scale, got ${(chipHover.width / chipBase.width).toFixed(3)}`);
    await pageTicker.evaluate(() => window.dispatchEvent(new Event("blur")));
    await pageTicker.mouse.move(0, 0);
    await pageTicker.waitForTimeout(240);
    const chipAfter = await firstChip.boundingBox();
    assert.ok(Math.abs(chipAfter.width - chipBase.width) < 1.5, "Ticker chip must return to normal size off-hover");
    await expect(pageTicker.locator("#liveTicker")).toHaveAttribute("data-motion", "running", { timeout: 3000 });
    // Verify home tab buttons have no "updated 0m ago" / .tab-age labels, track expands past container,
    // and endless drag works in both directions on both strips (even under OS reduced-motion).
    assert.equal(await pageTicker.locator(".section-tab .tab-age").count(), 0);
    assert.equal(/updated \d+m ago/i.test(await pageTicker.locator("#sectionTabs").innerText()), false);
    const trackGeom = await pageTicker.evaluate(() => ({
      tickerClientW: document.querySelector("#liveTicker").clientWidth,
      trackRectW: document.querySelector("#liveTickerTrack").getBoundingClientRect().width,
    }));
    assert.ok(trackGeom.trackRectW > trackGeom.tickerClientW * 4, `Expected #liveTickerTrack width > 4x container, got ${JSON.stringify(trackGeom)}`);
    // Endless drag leftward from x=0 wraps last chip to front without hitting a wall
    const beforeLeftDragFirst = await pageTicker.locator("#liveTickerTrack .ticker-chip").first().getAttribute("data-action-id");
    await pageTicker.evaluate(() => { document.querySelector("#liveTicker").scrollLeft = 0; });
    const tBox = await pageTicker.locator("#liveTicker").boundingBox();
    await pageTicker.mouse.move(tBox.x + 80, tBox.y + tBox.height / 2);
    await pageTicker.mouse.down();
    await pageTicker.mouse.move(tBox.x + 360, tBox.y + tBox.height / 2, { steps: 6 });
    await pageTicker.mouse.up();
    const afterLeftDragFirst = await pageTicker.locator("#liveTickerTrack .ticker-chip").first().getAttribute("data-action-id");
    assert.notEqual(afterLeftDragFirst, beforeLeftDragFirst, "Dragging #liveTicker right (scrolling left) must endlessly wrap last chips to front");
    await pageTicker.mouse.move(0, 0);
    const ideaTargetQuery = await pageTicker.locator("#ideasStrip .ideas-row .idea").nth(6).getAttribute("data-query");
    const firstIdea = pageTicker.locator(`#ideasStrip .ideas-row .idea[data-query="${ideaTargetQuery}"]`);
    const ideaBase = await firstIdea.boundingBox();
    await firstIdea.hover();
    await pageTicker.waitForTimeout(240);
    const ideaHover = await firstIdea.boundingBox();
    assert.ok(ideaHover.width / ideaBase.width > 1.07 && ideaHover.width / ideaBase.width < 1.13, `Expected ~10% idea hover scale, got ${(ideaHover.width / ideaBase.width).toFixed(3)}`);
    await pageTicker.evaluate(() => {
      const row = document.querySelector("#ideasStrip .ideas-row");
      row.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", bubbles: true }));
      row.focus();
      window.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse", bubbles: true }));
    });
    await pageTicker.mouse.move(0, 0);
    await pageTicker.waitForTimeout(240);
    const ideaAfter = await firstIdea.boundingBox();
    assert.ok(Math.abs(ideaAfter.width - ideaBase.width) < 1.5, "Idea chip must return to normal size off-hover");
    await expect(pageTicker.locator("#ideasStrip .ideas-row")).toHaveAttribute("data-motion", "running", { timeout: 3000 });
    // Even with prefers-reduced-motion: reduce (Windows Animation effects off), both strips still gently auto-scroll
    await pageTicker.emulateMedia({ reducedMotion: "reduce" });
    await pageTicker.mouse.move(0, 0);
    await expect(pageTicker.locator("#liveTicker")).toHaveAttribute("data-motion", "running", { timeout: 3000 });
    await expect(pageTicker.locator("#ideasStrip .ideas-row")).toHaveAttribute("data-motion", "running", { timeout: 3000 });
    await pageTicker.emulateMedia({ reducedMotion: "no-preference" });
    // Uppercase search input + domain drop shadow + top-right gear-only manage button check
    const domainCss = await pageTicker.evaluate(() => {
      const inp = document.getElementById("searchInput");
      const tile = document.querySelector(".domain-tile, .domain-tile-inline");
      const idea = document.querySelector("#ideasStrip .idea");
      return {
        inputTransform: getComputedStyle(inp).textTransform,
        tileTransform: tile ? getComputedStyle(tile).textTransform : null,
        tileShadow: tile ? getComputedStyle(tile).boxShadow : null,
        tileTextShadow: tile ? getComputedStyle(tile).textShadow : null,
        ideaShadow: idea ? getComputedStyle(idea).boxShadow : null,
      };
    });
    assert.equal(domainCss.inputTransform, "uppercase");
    assert.equal(domainCss.tileTransform, "uppercase");
    assert.ok(domainCss.tileShadow && domainCss.tileShadow !== "none");
    assert.ok(domainCss.tileTextShadow && domainCss.tileTextShadow !== "none");
    assert.ok(domainCss.ideaShadow && domainCss.ideaShadow !== "none");
    // Top-right gear-only manage icon is hidden until account is validated in Manage Domain Builder, then appears in top-right corner
    await pageTicker.goto(`${h.url}/d/tick115`);
    await pageTicker.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    assert.equal((await pageTicker.locator("body").innerText()).includes("Manage this domain"), false);
    const domGear = pageTicker.locator('#domainActions button.manage-domain-gear[aria-label="Manage tick115"]');
    await expect(domGear).toHaveCount(0);
    await pageTicker.locator("#domainOwnerLockNotice button").click();
    await pageTicker.locator("#manageOwner").fill("tick115");
    await pageTicker.locator("#manageLookup").click();
    await pageTicker.goto(`${h.url}/d/tick115`);
    await pageTicker.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(domGear).toHaveText("⚙️");
    const domCorner = await pageTicker.evaluate(() => {
      const sec = document.getElementById("domainSection").getBoundingClientRect();
      const gear = document.querySelector("#domainActions .manage-domain-gear").getBoundingClientRect();
      const copy = document.getElementById("domainCopyLink").getBoundingClientRect();
      return { gearTopDelta: gear.top - sec.top, gearRightOfCenter: gear.left > sec.left + sec.width / 2, gapToCopy: copy.left - gear.right };
    });
    assert.ok(domCorner.gearTopDelta >= 0 && domCorner.gearTopDelta < 25 && domCorner.gearRightOfCenter && domCorner.gapToCopy >= 3.5, JSON.stringify(domCorner));
    await pageTicker.goto(h.url);
    await pageTicker.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    // Let ticker scroll away from x=0, then land a brand-new action and verify near-real-time auto-poll brings it to front
    await pageTicker.mouse.move(0, 0);
    await pageTicker.waitForFunction(() => document.querySelector("#liveTicker").scrollLeft > 10, { timeout: 5000 });
    await pageTicker.evaluate(() => {
      const t = document.getElementById("liveTicker");
      const rec = { startedAt: 0, endedAt: 0, motionDuring: "", scrollLeftDuring: -1, firstTarget: "", maxScale: 1, sawActive: false, done: false };
      window.__tickerSpotRec = rec;
      const sample = () => {
        if (t.dataset.spotlight !== "active") return;
        const c = document.querySelector('.ticker-chip.is-new-highlight[data-target-value="brandnewlive"]');
        if (c && c.offsetWidth > 0) rec.maxScale = Math.max(rec.maxScale, c.getBoundingClientRect().width / c.offsetWidth);
        requestAnimationFrame(sample);
      };
      const mo = new MutationObserver(() => {
        if (t.dataset.spotlight === "active" && !rec.sawActive) {
          rec.sawActive = true;
          rec.startedAt = performance.now();
          rec.motionDuring = t.dataset.motion || "";
          rec.scrollLeftDuring = Math.round(t.scrollLeft);
          rec.firstTarget = document.querySelector("#liveTickerTrack .ticker-chip")?.dataset.targetValue || "";
          requestAnimationFrame(sample);
        } else if (rec.sawActive && t.dataset.spotlight !== "active" && !rec.done) {
          rec.done = true;
          rec.endedAt = performance.now();
          rec.motionAfter = t.dataset.motion || "";
          rec.stillHighlighted = !!document.querySelector(".ticker-chip.is-new-highlight");
          mo.disconnect();
        }
      });
      mo.observe(t, { attributes: true, attributeFilter: ["data-spotlight", "data-motion"] });
    });
    const liveDeedId = "ticker-deed-live-116";
    h.payload.state.deeds[liveDeedId] = { id: liveDeedId, name: "brandnewlive", owner: peerOwner, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.names.brandnewlive = { name: "brandnewlive", key: "brandnewlive", activeId: liveDeedId, auctionId: null };
    h.payload.state.receipts["tr-117"] = { intentId: "tr-117", sequence: 1117, time: baseSec + 1190, status: "succeeded", signer: peerOwner, result: { primaryName: null } };
    h.payload.state.receipts["tr-116"] = { intentId: "tr-116", sequence: 1116, time: baseSec + 1200, status: "succeeded", result: { deedId: liveDeedId, owner: peerOwner } };
    h.payload.state.sequence = 1117;
    h.payload.state.time = baseSec + 1200;
    h.payload.observedServerTime = baseSec + 1200;
    await pageTicker.waitForFunction(() => Boolean(window.__tickerSpotRec?.done), { timeout: 10000 });
    await pageTicker.waitForFunction(() => document.getElementById("liveTicker").scrollLeft > 0, { timeout: 3000 });
    const spotRec = await pageTicker.evaluate(() => ({
      ...window.__tickerSpotRec,
      scrollLeftAfter: document.getElementById("liveTicker").scrollLeft,
      hasHighlightNow: !!document.querySelector(".ticker-chip.is-new-highlight"),
    }));
    assert.equal(spotRec.sawActive, true);
    assert.equal(spotRec.motionDuring, "paused");
    assert.equal(spotRec.scrollLeftDuring, 0);
    assert.equal(spotRec.firstTarget, "brandnewlive");
    assert.ok(spotRec.endedAt - spotRec.startedAt >= 450, `Expected >=450ms spotlight hold, got ${Math.round(spotRec.endedAt - spotRec.startedAt)}ms`);
    assert.equal(spotRec.motionAfter, "running");
    assert.equal(spotRec.stillHighlighted, false);
    assert.equal(spotRec.hasHighlightNow, false);
    assert.ok(spotRec.maxScale > 1.08 && spotRec.maxScale < 1.16, `Expected ~1.12x zoom on new ticker action, got ${spotRec.maxScale.toFixed(3)}`);
    assert.ok(spotRec.scrollLeftAfter > 0, "Ticker must resume scrolling after 0.5s spotlight hold");
    await expect(pageTicker.locator("#liveTickerTrack .ticker-chip").first()).toContainText("brandnewlive");
    await expect(pageTicker.locator("#liveTickerTrack .ticker-chip")).toHaveCount(100);
    assert.ok((await pageTicker.locator("#liveTicker").evaluate((n) => n.scrollLeft)) < 60, "Ticker should jump back near x=0 when a new top action arrives");
    // Left/right gradient fade on populated #liveTicker
    const tickerMask = await pageTicker.locator("#liveTicker").evaluate((n) => {
      const cs = getComputedStyle(n);
      return cs.maskImage || cs.webkitMaskImage || "";
    });
    assert.match(tickerMask, /linear-gradient.*(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))/i, `Expected left/right gradient fade mask on #liveTicker, got ${tickerMask}`);
    // Clicking a domain-related chip navigates to that domain page (/d/<name>)
    await pageTicker.locator('#liveTickerTrack .ticker-chip[data-target-kind="domain"]').first().click();
    await expect(pageTicker.locator("#domainMain")).toBeVisible();
    await expect(pageTicker.locator("#domainTitle")).toContainText("brandnewlive");
    assert.equal(new URL(pageTicker.url()).pathname, "/d/brandnewlive");
    // Clicking an account-related chip navigates to that account's Owner Profile (/p/<owner>)
    const acctChip = pageTicker.locator('#liveTickerTrack .ticker-chip[data-target-kind="owner"]').first();
    await expect(acctChip).toBeVisible();
    await acctChip.click();
    await expect(pageTicker.locator("#ownerMain")).toBeVisible();
    assert.ok(new URL(pageTicker.url()).pathname.startsWith("/p/"), `Expected /p/ route for account chip, got ${pageTicker.url()}`);
    // Return home and verify pressing Enter on #liveTicker opens Explore -> Activity nicely grouped by day with poll link, sort, and filters
    await pageTicker.locator("header").click();
    await expect(pageTicker.locator("#homeMain")).toBeVisible();
    await pageTicker.locator("#liveTicker").focus();
    await pageTicker.keyboard.press("Enter");
    await expect(pageTicker.locator("#tabExplore")).toHaveAttribute("aria-selected", "true");
    await expect(pageTicker.locator("#exploreTabActions")).toHaveAttribute("aria-selected", "true");
    await expect(pageTicker.locator("#exploreTabActions")).toContainText("Activity");
    await expect(pageTicker.locator("#explorePanelActions h3")).toHaveText("⚡ Activity");
    await expect(pageTicker.locator("#explorePanelActions")).toBeVisible();
    const totalActionsShown = await pageTicker.locator("#exploreActions .action-row").count();
    assert.ok(totalActionsShown > 100 && totalActionsShown <= 500, `Expected >100 actions (up to 500) in Explore Activity, got ${totalActionsShown}`);
    assert.ok((await pageTicker.locator("#exploreActions .actions-day-group").count()) >= 1);

    // Agent poll copy link starts at clean /v1/activity, reflects filters/sort, copies to clipboard, and returns valid live JSON when polled
    const basePollUrl = await pageTicker.locator("#exploreActivityCopyLink").getAttribute("data-copy-url");
    assert.equal(basePollUrl, `${h.url}/v1/activity`);
    await pageTicker.locator('#exploreActionsFilters button[data-action-filter="market"]').click();
    await expect(pageTicker.locator('#exploreActionsFilters button[data-action-filter="market"]')).toHaveAttribute("aria-pressed", "true");
    assert.ok((await pageTicker.locator("#exploreActions .action-row").count()) >= 1);
    await pageTicker.locator("#exploreActionsSort").selectOption("amount-desc");
    await expect(pageTicker.locator("#exploreActions .actions-day-group")).toHaveCount(0);
    assert.ok((await pageTicker.locator("#exploreActions .action-row").count()) >= 1);
    const filteredPollUrl = await pageTicker.locator("#exploreActivityCopyLink").getAttribute("data-copy-url");
    assert.equal(filteredPollUrl, `${h.url}/v1/activity?category=market&sort=amount-desc`);
    const polledResp = await fetch(filteredPollUrl);
    assert.equal(polledResp.status, 200);
    const polledJson = await polledResp.json();
    assert.equal(polledJson.schema, "poa-domains.activity.v1");
    assert.equal(polledJson.filters.category, "market");
    assert.equal(polledJson.filters.sort, "amount-desc");
    assert.ok(polledJson.items.length >= 1 && polledJson.items.every((it) => it.category === "market"));
    await pageTicker.locator("#exploreActionsSort").selectOption("oldest");
    assert.ok((await pageTicker.locator("#exploreActions .actions-day-group").count()) >= 1);
    await pageTicker.locator("#exploreActionsReset").click();
    await expect(pageTicker.locator("#exploreActionsReset")).toBeHidden();
    assert.equal(await pageTicker.locator("#exploreActions .action-row").count(), totalActionsShown);

    // Explore -> Names sorting and type filtering for existing domains and subdomains
    await pageTicker.locator("#exploreTabNames").click();
    await expect(pageTicker.locator("#explorePanelNames")).toBeVisible();
    await expect(pageTicker.locator("#exploreNamesSort")).toHaveValue("newest");
    const allNamesTotal = await pageTicker.locator("#names article.card").count();
    assert.ok(allNamesTotal >= 1);
    await pageTicker.locator("#exploreNamesSort").selectOption("name-asc");
    const namesAsc = await pageTicker.locator("#names article.card").evaluateAll((els) => els.map((e) => e.dataset.registeredName));
    await pageTicker.locator("#exploreNamesSort").selectOption("name-desc");
    const namesDesc = await pageTicker.locator("#names article.card").evaluateAll((els) => els.map((e) => e.dataset.registeredName));
    assert.deepEqual(namesDesc, [...namesAsc].reverse());
    await pageTicker.locator('#exploreNamesTypeFilters button[data-names-type="domains"]').click();
    await expect(pageTicker.locator('#exploreNamesTypeFilters button[data-names-type="domains"]')).toHaveAttribute("aria-pressed", "true");
    await pageTicker.locator("#exploreNamesReset").click();
    await expect(pageTicker.locator("#exploreNamesReset")).toBeHidden();
    assert.equal(await pageTicker.locator("#names article.card").count(), allNamesTotal);
    // All 7 Explore tabs cleanly separate each section and include emojis on tabs & headings
    const explorePairs = [
      ["#exploreTabNames", "#explorePanelNames"],
      ["#exploreTabActions", "#explorePanelActions"],
      ["#exploreTabOffers", "#explorePanelOffers"],
      ["#exploreTabHistory", "#explorePanelHistory"],
      ["#exploreTabBalances", "#explorePanelBalances"],
      ["#exploreTabResources", "#explorePanelResources"],
      ["#exploreTabRaw", "#explorePanelRaw"],
    ];
    for (const [tabSel, panelSel] of explorePairs) {
      await pageTicker.locator(tabSel).click();
      await expect(pageTicker.locator(tabSel)).toHaveAttribute("aria-selected", "true");
      await expect(pageTicker.locator(panelSel)).toBeVisible();
      const tabText = await pageTicker.locator(tabSel).innerText();
      const headText = await pageTicker.locator(`${panelSel} h3`).first().innerText();
      assert.match(tabText, /\p{Extended_Pictographic}/u, `Explore tab ${tabSel} must have an emoji: ${tabText}`);
      assert.match(headText, /\p{Extended_Pictographic}/u, `Explore panel ${panelSel} heading must have an emoji: ${headText}`);
      for (const [, otherPanel] of explorePairs) {
        if (otherPanel !== panelSel) await expect(pageTicker.locator(otherPanel)).toBeHidden();
      }
    }
    // Scrolling #liveTicker > 3 times (4th distinct scroll gesture) opens Explore -> Last 500 Actions
    await pageTicker.locator("#tabFind").click();
    await expect(pageTicker.locator("#tabFind")).toHaveAttribute("aria-selected", "true");
    await pageTicker.locator("#exploreTabNames").evaluate((b) => b.click()); // ensure Actions tab isn't already selected
    const scrollBox = await pageTicker.locator("#liveTicker").boundingBox();
    for (let i = 1; i <= 4; i++) {
      await pageTicker.mouse.move(scrollBox.x + 260, scrollBox.y + scrollBox.height / 2);
      await pageTicker.mouse.down();
      await pageTicker.mouse.move(scrollBox.x + 120, scrollBox.y + scrollBox.height / 2, { steps: 5 });
      await pageTicker.mouse.up();
      if (i <= 3) {
        await expect(pageTicker.locator("#tabFind")).toHaveAttribute("aria-selected", "true");
      } else {
        await expect(pageTicker.locator("#tabExplore")).toHaveAttribute("aria-selected", "true");
        await expect(pageTicker.locator("#exploreTabActions")).toHaveAttribute("aria-selected", "true");
        await expect(pageTicker.locator("#explorePanelActions")).toBeVisible();
      }
    }
    assert.deepEqual(tickerErrors, []);
    await ctxTicker.close();

    // Mobile touch regression: dragging off #liveTicker onto body + synthetic ghost pointerenter + tap-focus
    // must NEVER permanently freeze auto-scroll or block live refreshes from jumping to scrollLeft=0!
    const ctxMobTicker = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const pageMobTicker = await ctxMobTicker.newPage();
    const mobTickerErrors = [];
    pageMobTicker.on("pageerror", (e) => mobTickerErrors.push(e.message));
    await pageMobTicker.route("https://**", (r) => r.abort());
    await pageMobTicker.route("**/v1/escrow/market*", (r) =>
      r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [staleDoneAuction], serverTime: Date.now() }) }),
    );
    await pageMobTicker.goto(h.url);
    await pageMobTicker.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageMobTicker.locator("#termsAgreeBtn").tap();
    await pageMobTicker.waitForFunction(() => document.querySelector("#liveTicker").scrollLeft > 15, { timeout: 5000 });
    await pageMobTicker.evaluate(() => {
      const t = document.getElementById("liveTicker");
      const r = t.getBoundingClientRect();
      // Start touch on ticker, move off onto body and lift there (normal vertical page scroll) + mobile ghost mouse enter
      t.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: r.left + 40, clientY: r.top + 20 }));
      t.focus();
      document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", clientX: r.left + 40, clientY: r.top + 220 }));
      t.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, pointerType: "mouse", clientX: r.left + 40, clientY: r.top + 20 }));
    });
    // Must automatically unpause after the 1.8s touch pause window instead of staying stuck paused forever
    await expect(pageMobTicker.locator("#liveTicker")).toHaveAttribute("data-motion", "running", { timeout: 5000 });
    const mobLiveDeedId = "ticker-deed-live-117";
    h.payload.state.deeds[mobLiveDeedId] = { id: mobLiveDeedId, name: "mobilelive", owner: peerOwner, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.names.mobilelive = { name: "mobilelive", key: "mobilelive", activeId: mobLiveDeedId, auctionId: null };
    h.payload.state.receipts["tr-117"] = { intentId: "tr-117", sequence: 1117, time: baseSec + 1300, status: "succeeded", result: { deedId: mobLiveDeedId, owner: peerOwner } };
    h.payload.state.sequence = 1117;
    h.payload.state.time = baseSec + 1300;
    h.payload.observedServerTime = baseSec + 1300;
    await expect(pageMobTicker.locator("#liveTickerTrack .ticker-chip").first()).toContainText("mobilelive", { timeout: 9000 });
    assert.ok((await pageMobTicker.locator("#liveTicker").evaluate((n) => n.scrollLeft)) < 60, "Mobile ticker must jump back near x=0 on new live action");
    assert.deepEqual(mobTickerErrors, []);
    await ctxMobTicker.close();

    h.payload.state.receipts = prevReceipts;
    h.payload.state.deeds = prevDeeds;
    h.payload.state.names = prevNames;
    h.payload.state.sequence = prevSeq;
    h.payload.state.time = prevTime;
    h.payload.observedServerTime = prevObsTime;
  }

  // 12. Emoji domain icons without an attached profile image show the emoji's initial letter (e.g. 🔥 -> F)
  //     and hovering any domain icon scales it 20% larger.
  {
    const fireDeedId = "deed-fire-emoji-icon";
    h.payload.state.deeds[fireDeedId] = {
      id: fireDeedId,
      name: "🔥",
      owner: peerOwner,
      parentId: null,
      retired: false,
      version: 1,
      ownerVersion: 1,
      rights: { kind: "permanent" },
      records: [],
      metadata: [],
    };
    h.payload.state.names["🔥"] = { name: "🔥", key: "🔥", activeId: fireDeedId, auctionId: null };
    const ctxEmojiIcon = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageEmojiIcon = await ctxEmojiIcon.newPage();
    const emojiIconErrors = [];
    pageEmojiIcon.on("pageerror", (e) => emojiIconErrors.push(e.message));
    await pageEmojiIcon.route("https://**", (r) => r.abort());
    await pageEmojiIcon.goto(`${h.url}/d/${encodeURIComponent("🔥")}`);
    await pageEmojiIcon.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageEmojiIcon.locator("#termsAgreeBtn").click();
    const domainAvatar = pageEmojiIcon.locator("#domainTitle .domain-header-avatar");
    await expect(domainAvatar).toBeVisible();
    await expect(domainAvatar.locator(".domain-avatar-glyph")).toHaveText("F");
    await expect(domainAvatar.locator("img")).toHaveCount(0);
    // Hover icon -> enlarges by 20% (scale 1.2)
    const baseBox = await domainAvatar.boundingBox();
    assert.ok(baseBox && baseBox.width > 30, `Unexpected base avatar box: ${JSON.stringify(baseBox)}`);
    await domainAvatar.hover();
    await pageEmojiIcon.waitForTimeout(240);
    const hoverBox = await domainAvatar.boundingBox();
    const ratioW = hoverBox.width / baseBox.width;
    const ratioH = hoverBox.height / baseBox.height;
    assert.ok(ratioW > 1.18 && ratioW < 1.22 && ratioH > 1.18 && ratioH < 1.22, `Expected 20% larger hover scale, got ${ratioW.toFixed(3)}x${ratioH.toFixed(3)}`);
    // Manage Domains profile preview for 🔥 also displays F when no profile image is attached
    await pageEmojiIcon.goto(`${h.url}/?tab=manage`);
    await pageEmojiIcon.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    assert.equal(new URL(pageEmojiIcon.url()).search, "?tab=manage");
    await pageEmojiIcon.locator("#manageOwner").fill(peerOwner);
    await pageEmojiIcon.locator("#manageLookup").click();
    const fireCard = pageEmojiIcon.locator('#manageNames article[data-domain-name="🔥"]');
    await expect(fireCard.locator("h3 .domain-header-avatar .domain-avatar-glyph")).toHaveText("F");
    await fireCard.locator("details.profile-editor summary").click();
    await expect(fireCard.locator(".profile-avatar-preview .domain-header-avatar .domain-avatar-glyph")).toHaveText("F");
    assert.deepEqual(emojiIconErrors, []);
    await ctxEmojiIcon.close();
    delete h.payload.state.deeds[fireDeedId];
    delete h.payload.state.names["🔥"];
  }

  // 13. Mobile domain profile image click zooms into a centered square frame and closes when clicking off (desktop stays hover-only)
  {
    const zoomCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    const zoomDeedId = "deed-mobile-zoom-avatar";
    const plainDeedId = "deed-mobile-zoom-plain";
    const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    h.payload.state.deeds[zoomDeedId] = {
      id: zoomDeedId,
      name: "zoompic",
      owner: peerOwner,
      parentId: null,
      retired: false,
      version: 2,
      ownerVersion: 1,
      rights: { kind: "permanent" },
      records: [],
      metadata: [{ cid: zoomCid, document: { schema: "poa-domains.profile.v1", version: 1, name: "zoompic", rightsHash: "f".repeat(64), poa: peerOwner, btc: null, eth: null, description: "zoom bio", image: `ipfs://${zoomCid}` } }],
    };
    h.payload.state.names.zoompic = { name: "zoompic", key: "zoompic", activeId: zoomDeedId, auctionId: null };
    h.payload.state.deeds[plainDeedId] = {
      id: plainDeedId,
      name: "noimage",
      owner: peerOwner,
      parentId: null,
      retired: false,
      version: 1,
      ownerVersion: 1,
      rights: { kind: "permanent" },
      records: [],
      metadata: [],
    };
    h.payload.state.names.noimage = { name: "noimage", key: "noimage", activeId: plainDeedId, auctionId: null };

    const ctxMobZoom = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const pageMobZoom = await ctxMobZoom.newPage();
    const mobZoomErrors = [];
    pageMobZoom.on("pageerror", (e) => mobZoomErrors.push(e.message));
    await pageMobZoom.route("https://**", (r) => r.abort());
    await pageMobZoom.route(`**/v1/media/${zoomCid}`, (r) => r.fulfill({ status: 200, contentType: "image/png", body: tinyPng }));
    await pageMobZoom.goto(`${h.url}/d/zoompic`);
    await pageMobZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageMobZoom.locator("#termsAgreeBtn").tap();
    const mobAvatar = pageMobZoom.locator("#domainTitle .domain-header-avatar.has-image");
    await expect(mobAvatar).toBeVisible();
    await mobAvatar.tap();
    const backdrop = pageMobZoom.locator("#avatarZoomBackdrop");
    const frame = pageMobZoom.locator("#avatarZoomFrame");
    await expect(backdrop).toBeVisible();
    await expect(backdrop).toHaveClass(/is-open/);
    await expect(pageMobZoom.locator("#avatarZoomImg")).toHaveAttribute("src", new RegExp(`/v1/media/${zoomCid}$`));
    await pageMobZoom.waitForFunction(() => {
      const f = document.getElementById("avatarZoomFrame");
      if (!f) return false;
      const s = getComputedStyle(f);
      return s.transform === "none" && s.opacity === "1";
    });
    const frameBox = await frame.boundingBox();
    assert.ok(frameBox && frameBox.width >= 260 && frameBox.width <= 360, `Expected square zoom frame width 260..360, got ${JSON.stringify(frameBox)}`);
    assert.ok(Math.abs(frameBox.width - frameBox.height) <= 1.5, `Expected clean 1:1 square frame, got ${JSON.stringify(frameBox)}`);
    assert.ok(Math.abs((frameBox.x + frameBox.width / 2) - 195) <= 2 && Math.abs((frameBox.y + frameBox.height / 2) - 422) <= 2, `Expected viewport-centered frame, got ${JSON.stringify(frameBox)}`);
    // Clicking inside the zoomed square keeps it open
    await pageMobZoom.mouse.click(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2);
    await expect(backdrop).toBeVisible();
    // Clicking off the zoomed square closes it cleanly
    await pageMobZoom.mouse.click(20, 40);
    await expect(backdrop).toBeHidden();
    assert.equal(await pageMobZoom.evaluate(() => document.body.classList.contains("avatar-zoom-open")), false);
    // Domain without a profile image does NOT trigger zoom
    await pageMobZoom.goto(`${h.url}/d/noimage`);
    await pageMobZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageMobZoom.locator("#domainTitle .domain-header-avatar").tap();
    assert.equal(await pageMobZoom.locator("#avatarZoomBackdrop:visible").count(), 0);
    // Domain profile image inside an Explore card also zooms on mobile and closes with Escape
    await pageMobZoom.goto(`${h.url}/?tab=explore`);
    await pageMobZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    const cardAvatar = pageMobZoom.locator('#names .domain-header-avatar.has-image[data-avatar-domain="zoompic"]').first();
    await expect(cardAvatar).toBeVisible();
    await cardAvatar.tap();
    await expect(pageMobZoom.locator("#avatarZoomBackdrop")).toBeVisible();
    await pageMobZoom.keyboard.press("Escape");
    await expect(pageMobZoom.locator("#avatarZoomBackdrop")).toBeHidden();
    assert.deepEqual(mobZoomErrors, []);
    await ctxMobZoom.close();

    // Desktop viewport: clicking any image on a domain/owner profile opens centered shadow-framed preview fitting up to 50vw x 50vh, and clicking off or pressing Escape closes it
    const ctxDeskZoom = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const pageDeskZoom = await ctxDeskZoom.newPage();
    const deskZoomErrors = [];
    pageDeskZoom.on("pageerror", (e) => deskZoomErrors.push(e.message));
    await pageDeskZoom.route("https://**", (r) => r.abort());
    await pageDeskZoom.route(`**/v1/media/${zoomCid}`, (r) => r.fulfill({ status: 200, contentType: "image/png", body: tinyPng }));
    await pageDeskZoom.route(`**/v1/media/${mockAvatarCid}`, (r) => r.fulfill({ status: 200, contentType: "image/png", body: tinyPng }));
    await pageDeskZoom.goto(`${h.url}/d/zoompic`);
    await pageDeskZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageDeskZoom.locator("#termsAgreeBtn").click();
    const deskAvatar = pageDeskZoom.locator("#domainTitle .domain-header-avatar.has-image");
    await expect(deskAvatar).toBeVisible();
    await deskAvatar.click();
    const deskBackdrop = pageDeskZoom.locator("#avatarZoomBackdrop");
    const deskFrame = pageDeskZoom.locator("#avatarZoomFrame");
    await expect(deskBackdrop).toBeVisible();
    await expect(deskBackdrop).toHaveClass(/is-open/);
    await expect(pageDeskZoom.locator("#avatarZoomImg")).toHaveAttribute("src", new RegExp(`/v1/media/${zoomCid}$`));
    await pageDeskZoom.waitForFunction(() => {
      const f = document.getElementById("avatarZoomFrame");
      if (!f) return false;
      const s = getComputedStyle(f);
      return s.transform === "none" && s.opacity === "1";
    });
    const deskBox = await deskFrame.boundingBox();
    // On 1440x900 desktop, 50% width = 720px and 50% height = 450px -> 1:1 image fills 450x450
    assert.ok(deskBox && deskBox.width <= 720.5 && deskBox.height <= 450.5, `Desktop preview must fit <= 50vw x 50vh, got ${JSON.stringify(deskBox)}`);
    assert.ok(deskBox.width >= 445 && deskBox.height >= 445, `Desktop square preview should fill up to 50% viewport cap (~450px), got ${JSON.stringify(deskBox)}`);
    assert.ok(Math.abs((deskBox.x + deskBox.width / 2) - 720) <= 2 && Math.abs((deskBox.y + deskBox.height / 2) - 450) <= 2, `Expected desktop viewport-centered frame, got ${JSON.stringify(deskBox)}`);
    const deskStyle = await deskFrame.evaluate((el) => {
      const s = getComputedStyle(el);
      return { shadow: s.boxShadow, border: s.borderTopWidth, pad: parseFloat(s.paddingTop), radius: parseFloat(s.borderTopLeftRadius) };
    });
    assert.ok(deskStyle.shadow && deskStyle.shadow !== "none", `Expected shadow frame on expanded preview, got ${JSON.stringify(deskStyle)}`);
    assert.ok(deskStyle.pad >= 4 && deskStyle.radius >= 8, `Expected framed padding & rounded corners, got ${JSON.stringify(deskStyle)}`);
    // Clicking inside the expanded image frame keeps it open
    await pageDeskZoom.mouse.click(deskBox.x + deskBox.width / 2, deskBox.y + deskBox.height / 2);
    await expect(deskBackdrop).toBeVisible();
    // Clicking off the expanded frame closes it cleanly
    await pageDeskZoom.mouse.click(30, 30);
    await expect(deskBackdrop).toBeHidden();
    assert.equal(await pageDeskZoom.evaluate(() => document.body.classList.contains("avatar-zoom-open")), false);
    // Any standalone <img> inside a profile also opens preview on click and closes on Escape
    await pageDeskZoom.evaluate((cid) => {
      const im = document.createElement("img");
      im.id = "testProfileInlineImg";
      im.src = `/v1/media/${cid}`;
      im.alt = "Inline profile photo";
      im.style.width = "48px";
      im.style.height = "48px";
      document.getElementById("domainProfile").append(im);
    }, zoomCid);
    await pageDeskZoom.locator("#testProfileInlineImg").click();
    await expect(deskBackdrop).toBeVisible();
    await pageDeskZoom.keyboard.press("Escape");
    await expect(deskBackdrop).toBeHidden();
    // Owner profile (/p/army) header avatar also opens preview on desktop click
    await pageDeskZoom.goto(`${h.url}/p/army`);
    await pageDeskZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    const ownerCardAvatar = pageDeskZoom.locator("#ownerTitle .domain-header-avatar.has-image").first();
    await expect(ownerCardAvatar).toBeVisible();
    await ownerCardAvatar.click();
    await expect(deskBackdrop).toBeVisible();
    await pageDeskZoom.mouse.click(30, 30);
    await expect(deskBackdrop).toBeHidden();
    // Domain without a profile image does NOT open preview on desktop
    await pageDeskZoom.goto(`${h.url}/d/noimage`);
    await pageDeskZoom.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageDeskZoom.locator("#domainTitle .domain-header-avatar").click();
    assert.equal(await pageDeskZoom.locator("#avatarZoomBackdrop:visible").count(), 0);
    assert.deepEqual(deskZoomErrors, []);
    await ctxDeskZoom.close();

    delete h.payload.state.deeds[zoomDeedId];
    delete h.payload.state.names.zoompic;
    delete h.payload.state.deeds[plainDeedId];
    delete h.payload.state.names.noimage;
  }

  // Explore top sales stats & 🏆 Leaderboard tab (Top Buyers & Top Sellers: domains vs POA + sort toggle)
  {
    const prevMarket = h.escrowMarket;
    const prevEscrowCap = h.escrowCap;
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevReceipts = { ...h.payload.state.receipts };
    const lbWhale = "poa13s4u9V5Y8m8fJ2c7k9W4t6P2x8N5r1Q3h6V9m2Z4a7B";
    const lbCollector = "poa14t5v9W6Z9n9gK3d8m9X5u7Q3y9P6s2R4j7W8n3A5b8C";
    const lbSellerBig = "poa15u6w9X7a8p8hL4e9n8Y6v8R4z8Q7t3S5k8X9p4B6c9D";
    const lbSellerVol = "poa16v7x9Y8b9q9jM5f8p9Z7w9S5a9R8u4T6m9Y8q5C7d8E";
    const nowMs = Date.now();
    for (const [id, name, owner] of [
      ["lb-d-ai", "ai", lbWhale],
      ["lb-d-1", "alpha", lbCollector],
      ["lb-d-2", "beta", lbCollector],
      ["lb-d-3", "gamma", lbCollector],
      ["lb-d-4", "delta", lbWhale],
      ["lb-d-5", "omega", lbCollector],
    ]) {
      h.payload.state.deeds[id] = {
        id, name, owner, parentId: null, retired: false, version: 1, ownerVersion: 1,
        rights: { kind: "permanent" }, records: [], metadata: [],
      };
      h.payload.state.names[name] = { name, key: name, activeId: id, auctionId: null };
    }
    h.payload.state.receipts = {
      ...prevReceipts,
      "lb-r1": { status: "succeeded", sequence: 9001, signer: lbCollector, result: { deedId: "lb-d-1", owner: lbCollector } },
      "lb-r2": { status: "succeeded", sequence: 9002, signer: lbCollector, result: { deedId: "lb-d-2", owner: lbCollector } },
      "lb-r3": { status: "succeeded", sequence: 9003, signer: lbCollector, result: { deedId: "lb-d-3", owner: lbCollector } },
    };
    h.escrowCap = { ...(prevEscrowCap || {}), enabled: true, held: false };
    h.escrowMarket = {
      serverTime: nowMs,
      items: [
        { id: "lb-a1", kind: "auction", name: "ai", seller: lbSellerBig, status: "COMPLETE", price: "500.000000", high: { payer: lbWhale, amount: "1500.000000" }, closes: nowMs - 30000, history: [] },
        { id: "lb-a2", kind: "fixed", name: "delta", seller: lbSellerVol, status: "COMPLETE", price: "300.000000", high: { payer: lbWhale, amount: "300.000000" }, closes: nowMs - 20000, history: [] },
        { id: "lb-a3", kind: "fixed", name: "omega", seller: lbSellerVol, status: "COMPLETE", price: "200.000000", high: { payer: lbCollector, amount: "200.000000" }, closes: nowMs - 10000, history: [] },
        { id: "lb-f1", kind: "fixed", name: "beta", seller: lbCollector, status: "OPEN", price: "450.000000", high: null, closes: 0, history: [] },
        { id: "lb-f2", kind: "fixed", name: "gamma", seller: lbCollector, status: "OPEN", price: "250.000000", high: null, closes: nowMs + 60000, history: [] },
      ],
    };

    const ctxLb = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageLb = await ctxLb.newPage();
    const lbErrors = [];
    pageLb.on("pageerror", (e) => lbErrors.push(e.message));
    await pageLb.route("https://**", (r) => r.abort());
    // Regression guard for PR #127 pagination: return items across 2 cursor pages so the UI must follow nextCursor.
    const allLbItems = h.escrowMarket.items;
    let sawPage2 = false;
    await pageLb.route("**/v1/escrow/market*", async (route) => {
      const reqUrl = new URL(route.request().url());
      const cur = reqUrl.searchParams.get("cursor");
      if (cur === "p2") {
        sawPage2 = true;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ serverTime: nowMs, items: allLbItems.slice(2), total: allLbItems.length, hasMore: false, nextCursor: null }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ serverTime: nowMs, items: allLbItems.slice(0, 2), total: allLbItems.length, hasMore: true, nextCursor: "p2" }),
        });
      }
    });
    await pageLb.goto(`${h.url}/?tab=explore`);
    await pageLb.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageLb.locator("#termsAgreeBtn").click();
    await expect(pageLb.locator("#stats > div")).toHaveCount(8);
    await expect(pageLb.locator("#stats")).toContainText("2,300 POA");
    await expect(pageLb.locator("#stats")).toContainText("total POA volume");
    await expect(pageLb.locator("#stats")).toContainText("2,000 POA");
    await expect(pageLb.locator("#stats")).toContainText("market sales (3)");
    await expect(pageLb.locator("#stats")).toContainText("1,500 POA");
    await expect(pageLb.locator("#stats")).toContainText("top sale");
    await expect(pageLb.locator("#stats")).toContainText("250 POA");
    await expect(pageLb.locator("#stats")).toContainText("floor price (2 listed)");
    await expect(pageLb.locator("#stats")).toContainText("unique users");

    // Open standalone 🏆 Leaderboard tab and verify Top Buyers & Top Sellers (All Time covers mock sales)
    await expect(pageLb.locator("#tabLeaderboard")).toContainText("Leaderboard");
    await pageLb.locator("#tabLeaderboard").click();
    await expect(pageLb.locator("#leaderboardSection")).toBeVisible();
    await pageLb.locator('#lbWindowFilters [data-lb-window="all"]').click();
    const buyersCard = pageLb.locator("#leaderboard > .card").nth(0);
    const sellersCard = pageLb.locator("#leaderboard > .card").nth(1);
    await expect(buyersCard).toContainText("Top Buyers");
    await expect(sellersCard).toContainText("Top Sellers");

    // Default sort: 💰 By POA (Whale 1,800 POA > Collector 500 POA; SellerBig 1,500 POA > SellerVol 500 POA)
    await expect(buyersCard.locator("li").nth(0)).toContainText("1,800 POA");
    await expect(buyersCard.locator("li").nth(0)).toContainText("2 domains spent");
    await expect(buyersCard.locator("li").nth(1)).toContainText("500 POA");
    await expect(buyersCard.locator("li").nth(1)).toContainText("4 domains spent");
    await expect(sellersCard.locator("li").nth(0)).toContainText("1,500 POA");
    await expect(sellersCard.locator("li").nth(0)).toContainText("1 domain sold");
    await expect(sellersCard.locator("li").nth(1)).toContainText("500 POA");
    await expect(sellersCard.locator("li").nth(1)).toContainText("2 domains sold");

    // Switch sort to 🏷️ By Domains -> Collector (4 domains) overtakes Whale (2 domains), SellerVol (2) overtakes SellerBig (1)
    await pageLb.locator('#leaderboardSort [data-lb-sort="count"]').click();
    await expect(buyersCard.locator("li").nth(0)).toContainText("4 domains");
    await expect(buyersCard.locator("li").nth(0)).toContainText("spent 500 POA");
    await expect(buyersCard.locator("li").nth(1)).toContainText("2 domains");
    await expect(buyersCard.locator("li").nth(1)).toContainText("spent 1,800 POA");
    await expect(sellersCard.locator("li").nth(0)).toContainText("2 domains");
    await expect(sellersCard.locator("li").nth(0)).toContainText("sold 500 POA");
    await expect(sellersCard.locator("li").nth(1)).toContainText("1 domain");
    await expect(sellersCard.locator("li").nth(1)).toContainText("sold 1,500 POA");

    // Clicking top sale domain link navigates directly to /d/ai
    await pageLb.locator("#tabExplore").click();
    await pageLb.locator('#stats a[href="/d/ai"]').click();
    await expect(pageLb.locator("#domainMain")).toBeVisible();
    assert.equal(new URL(pageLb.url()).pathname, "/d/ai");

    // Clicking a leaderboard owner link navigates to /p/<addr>
    await pageLb.locator("#siteHomeBtn").click();
    await pageLb.locator("#tabLeaderboard").click();
    await pageLb.locator('#lbWindowFilters [data-lb-window="all"]').click();
    await sellersCard.locator(`a[href="/p/${lbSellerVol}"]`).click();
    await expect(pageLb.locator("#ownerMain")).toBeVisible();
    assert.equal(new URL(pageLb.url()).pathname, `/p/${lbSellerVol}`);

    assert.equal(sawPage2, true, "Explore & Leaderboard must paginate /v1/escrow/market via nextCursor");
    assert.deepEqual(lbErrors, []);
    await ctxLb.close();

    h.escrowMarket = prevMarket;
    h.escrowCap = prevEscrowCap;
    h.payload.state.deeds = prevDeeds;
    h.payload.state.names = prevNames;
    h.payload.state.receipts = prevReceipts;
  }

  // 3h auction timer, Main-domain auto-prefill, inside-right ✕ clear + validation, Manage tabs (All / Currently Listed / Sub Domains), & Automatic settlement info boxes
  {
    const prevMarket = h.escrowMarket;
    const prevSubs = h.escrowSubnames;
    const prevEscrowCap = h.escrowCap;
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevPrimary = { ...(h.payload.state.primaryNames || {}) };
    const uxMain = "poa1" + "1".repeat(31) + "8";
    const uxOther = "poa1" + "1".repeat(31) + "9";
    const nowMs = Date.now();
    h.payload.state.deeds["ux-d-root"] = { id: "ux-d-root", name: "voyager", owner: uxMain, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["ux-d-sale"] = { id: "ux-d-sale", name: "beacon", owner: uxMain, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["ux-d-auc"] = { id: "ux-d-auc", name: "zenith", owner: uxMain, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["ux-d-sub"] = { id: "ux-d-sub", name: "app.voyager", owner: uxOther, parentId: "ux-d-root", retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["ux-d-other"] = { id: "ux-d-other", name: "quasar", owner: uxOther, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.names.voyager = { name: "voyager", key: "voyager", activeId: "ux-d-root", auctionId: null };
    h.payload.state.names.beacon = { name: "beacon", key: "beacon", activeId: "ux-d-sale", auctionId: null };
    h.payload.state.names.zenith = { name: "zenith", key: "zenith", activeId: "ux-d-auc", auctionId: null };
    h.payload.state.names["app.voyager"] = { name: "app.voyager", key: "app.voyager", activeId: "ux-d-sub", auctionId: null };
    h.payload.state.names.quasar = { name: "quasar", key: "quasar", activeId: "ux-d-other", auctionId: null };
    h.payload.state.primaryNames = { ...prevPrimary, [uxMain]: "voyager" };

    h.escrowCap = { ...(prevEscrowCap || {}), enabled: true, held: false };
    h.escrowMarket = {
      serverTime: nowMs,
      items: [
        { id: "ux-fixed-1", kind: "fixed", name: "beacon", seller: uxMain, status: "OPEN", price: "350.000000", minimumNextBid: "350.000000", closes: 0, window: 10800000, quiet: 10800000, awaitingFirstBid: false, autoSettle: true, high: null, bidders: [], history: [] },
        { id: "ux-auc-1", kind: "auction", name: "zenith", seller: uxMain, status: "OPEN", price: "200.000000", minimumNextBid: "200.000000", closes: 0, window: 10800000, quiet: 10800000, awaitingFirstBid: true, autoSettle: true, high: null, bidders: [], history: [] },
        { id: "ux-auc-live", kind: "auction", name: "quasar", seller: uxOther, status: "OPEN", price: "100.000000", minimumNextBid: "165.000001", closes: nowMs + 10800000, window: 10800000, quiet: 10800000, awaitingFirstBid: false, autoSettle: true, high: { payer: uxMain, amount: "150.000000" }, bidders: [uxMain], history: [] },
      ],
    };
    h.escrowSubnames = {
      serverTime: nowMs,
      items: [{ id: "e".repeat(64), parent: "voyager", seller: uxMain, price: "25.000000", status: "OPEN", createdAt: nowMs - 1000, sold: [{ name: "app.voyager", buyer: uxOther, at: nowMs - 500 }] }],
    };

    const ctxNew = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const pageNew = await ctxNew.newPage();
    const newErrors = [];
    pageNew.on("pageerror", (e) => newErrors.push(e.message));
    await pageNew.route("https://**", (r) => r.abort());
    await pageNew.goto(`${h.url}/?tab=escrow`);
    await pageNew.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    assert.equal(new URL(pageNew.url()).search, "?tab=manage");
    await pageNew.locator("#termsAgreeBtn").click();

    // 1) Pasting a POA pub key with a Main domain auto-loads the Main domain into #manageOwner and shows inside-right ✕
    await pageNew.locator("#manageOwner").fill(uxMain);
    await expect(pageNew.locator("#manageOwner")).toHaveValue("voyager");
    await expect(pageNew.locator("#manageOwnerClear")).toBeVisible();
    await expect(pageNew.locator('#manageNames article[data-domain-name="voyager"]')).toBeVisible();

    // 2) Manage tabs: All, Currently Listed (subtabs For Sale + For Auction), Sub Domains (Existing + Listing Tools + ℹ️)
    await expect(pageNew.locator("#manageTabAll")).toContainText("All (3)");
    await expect(pageNew.locator("#manageTabListed")).toContainText("Currently Listed (2)");
    await expect(pageNew.locator("#manageTabSubdomains")).toContainText("Sub Domains (1)");

    await pageNew.locator("#manageTabListed").click();
    await expect(pageNew.locator("#managePanelListed")).toBeVisible();
    await expect(pageNew.locator("#manageListedTabSale")).toContainText("For Sale (1)");
    await expect(pageNew.locator("#manageListedTabAuction")).toContainText("For Auction (1)");
    await expect(pageNew.locator('#manageListedSaleList article[data-listed-domain="beacon"]')).toBeVisible();
    await pageNew.locator("#manageListedTabAuction").click();
    await expect(pageNew.locator('#manageListedAuctionList article[data-listed-auction="zenith"]')).toBeVisible();
    await expect(pageNew.locator('#manageListedAuctionList article[data-listed-auction="zenith"]')).toContainText("3h timer");

    await pageNew.locator("#manageTabSubdomains").click();
    await expect(pageNew.locator("#managePanelSubdomains")).toBeVisible();
    await expect(pageNew.locator('#manageExistingSubdomains article[data-issued-subdomain="app.voyager"]')).toBeVisible();
    const voyagerCard = pageNew.locator('#manageSubdomainListingTools article[data-subname-root="voyager"]');
    const beaconCard = pageNew.locator('#manageSubdomainListingTools article[data-subname-root="beacon"]');
    await expect(voyagerCard).toContainText("Active listing: 25 POA");
    await expect(voyagerCard.locator(':scope > p', { hasText: /Ready to sell subdomains/ })).toHaveCount(0);
    await expect(beaconCard.locator(':scope > p', { hasText: /Paused while listed/ })).toHaveCount(0);
    const voyagerStatusBtn = voyagerCard.locator('h4.domain-heading button[data-subname-status="available"]');
    const beaconStatusBtn = beaconCard.locator('h4.domain-heading button[data-subname-status="paused"]');
    await expect(voyagerStatusBtn).toHaveText("🟢");
    await expect(beaconStatusBtn).toHaveText("⏸️");
    await voyagerStatusBtn.click();
    await expect(voyagerCard.locator("h4 .info-popover")).toBeVisible();
    await expect(voyagerCard.locator("h4 .info-popover")).toContainText("Available to use");
    await expect(voyagerCard.locator("h4 .info-popover")).toContainText("minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await beaconStatusBtn.click();
    await expect(beaconCard.locator("h4 .info-popover")).toBeVisible();
    await expect(beaconCard.locator("h4 .info-popover")).toContainText("Paused while listed or locked");
    await pageNew.keyboard.press("Escape");
    // Subdomain POA price field clamps grandfathered <100 POA to 100, validates >=100 POA, and exposes ℹ️ help
    const voyagerSubPrice = voyagerCard.locator('input[id^="sub-poa-price-"]');
    await expect(voyagerSubPrice).toHaveValue("100");
    await voyagerCard.locator('button[id^="help-sub-poa-price-info-"]').click();
    await expect(voyagerCard.locator('div[id^="info-sub-poa-price-info-"]')).toBeVisible();
    await expect(voyagerCard.locator('div[id^="info-sub-poa-price-info-"]')).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await voyagerSubPrice.fill("50");
    await expect(voyagerSubPrice).toHaveAttribute("aria-invalid", "true");
    await expect(voyagerCard.locator('p[role="alert"]')).toContainText("Minimum listing or auction price is 100 POA");
    await pageNew.locator('#manageSubdomainListingTools button[data-subname-list-btn="voyager"]').click();
    await expect(voyagerSubPrice).toHaveAttribute("aria-invalid", "true");
    await voyagerSubPrice.fill("125");
    await expect(voyagerSubPrice).not.toHaveAttribute("aria-invalid", "true");
    await pageNew.locator('#manageSubdomainListingTools button[data-subname-list-btn="voyager"]').click();
    await expect(pageNew.locator("#managePrompt")).toContainText("list-sub");
    await expect(pageNew.locator("#managePrompt")).toContainText('"125.000000"');
    await pageNew.locator("#help-manage-subdomains-info").click();
    await expect(pageNew.locator("#info-manage-subdomains-info")).toBeVisible();
    await expect(pageNew.locator("#info-manage-subdomains-info")).toContainText("minimum 100 POA");
    await expect(pageNew.locator("#info-manage-subdomains-info")).toContainText("Automatic settlement: escrow pays seller + fee on-chain and commits title once funded or closed (zero seller handover step).");
    await pageNew.keyboard.press("Escape");

    // 3) Flush headerless views: Manage domains, Auctions, For sale, and Explore hide redundant h2 & remove corner ℹ️; Escrow Payments keeps its ℹ️
    for (const secId of ["manageDomains", "auctionsSection", "marketSection", "explorerSection"]) {
      await expect(pageNew.locator(`#${secId} > h2`)).toHaveClass(/visually-hidden/);
      await expect(pageNew.locator(`#help-${secId}`)).toHaveCount(0);
    }
    await pageNew.locator("#help-escrowPayments").click();
    await expect(pageNew.locator("#info-escrowPayments")).toBeVisible();
    await expect(pageNew.locator("#info-escrowPayments")).toContainText("Minimum 100 POA");
    await expect(pageNew.locator("#info-escrowPayments")).toContainText("Automatic settlement: escrow pays seller + fee on-chain and commits title once funded or closed (zero seller handover step).");
    assert.ok((await pageNew.locator("#info-escrowPayments p").count()) >= 3, "Multi-sentence info box should split into emoji paragraphs");
    await pageNew.keyboard.press("Escape");
    // My POA #escrowAmount 100 POA minimum validation (list/open blocked <100; Add POA still allows <100) + ℹ️ popovers
    await pageNew.locator("#help-escrow-amount-field").click();
    await expect(pageNew.locator("#info-escrow-amount-field")).toBeVisible();
    await expect(pageNew.locator("#info-escrow-amount-field")).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await pageNew.locator("#help-escrow-step-1").click();
    await expect(pageNew.locator("#info-escrow-step-1")).toBeVisible();
    await expect(pageNew.locator("#info-escrow-step-1")).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await pageNew.locator("#escrowName").fill("voyager");
    await pageNew.locator("#escrowAmount").fill("50");
    await pageNew.getByRole("button", { name: "🏷️ List my name", exact: true }).click();
    await expect(pageNew.locator("#escrowAmount")).toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowMessage")).toContainText("Minimum listing or auction price is 100 POA");
    await expect(pageNew.locator("#escrowPrompt")).toHaveText("");
    await pageNew.getByRole("button", { name: "⏱️ Open my POA auction", exact: true }).click();
    await expect(pageNew.locator("#escrowAmount")).toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowPrompt")).toHaveText("");
    // Deposits (<100 POA) remain allowed and clear aria-invalid
    await pageNew.locator("#escrowIntentPrompt").click();
    await expect(pageNew.locator("#escrowAmount")).not.toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowPrompt")).toContainText('"action": "intent"');
    await expect(pageNew.locator("#escrowPrompt")).toContainText('"amount": "50.000000"');
    // Valid >=100 POA listing succeeds, lowering below 100 live-clears prompt, raising >=100 live-recovers
    await pageNew.locator("#escrowAmount").fill("100");
    await pageNew.getByRole("button", { name: "🏷️ List my name", exact: true }).click();
    await expect(pageNew.locator("#escrowAmount")).not.toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowPrompt")).toContainText('"action": "list"');
    await expect(pageNew.locator("#escrowPrompt")).toContainText('"price": "100.000000"');
    await pageNew.locator("#escrowAmount").fill("99.99");
    await expect(pageNew.locator("#escrowAmount")).toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowPrompt")).toHaveText("");
    await pageNew.locator("#escrowAmount").fill("150");
    await expect(pageNew.locator("#escrowAmount")).not.toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#escrowPrompt")).toContainText('"price": "150.000000"');
    await pageNew.locator("#clearEscrowPrompt").click();

    // 3b) Searchable subdomains (indented under root, partial word match, unavailable root with subdomains available) & Domain page #domainSubdomains
    await pageNew.locator("#tabFind").click();
    await pageNew.locator("#searchInput").fill("voyager");
    await expect(pageNew.locator('#searchSuggestions [role="option"]').first()).toContainText("Subdomains 25 POA");
    await expect(pageNew.locator('#searchSuggestions [data-indented="true"]', { hasText: "app.voyager" })).toBeVisible();
    await expect(pageNew.locator('#searchSuggestions [data-indented="true"]', { hasText: "app.voyager" })).toContainText("Unavailable");
    await expect(pageNew.locator('#searchSuggestions [data-indented="true"]', { hasText: "app.voyager" })).toHaveClass(/is-unavailable/);
    await expect(pageNew.locator('#searchSuggestions [data-indented="true"]', { hasText: "*.voyager" })).toContainText("Subdomains available · 25 POA");
    await pageNew.locator("#searchBtn").click();
    await expect(pageNew.locator("#searchResult")).toContainText("Unavailable");
    await expect(pageNew.locator("#searchResult .sub-box")).toContainText("Subdomains available under voyager · 25 POA");
    await expect(pageNew.locator('#searchResult .sub-box a[href="/d/app.voyager"]')).toBeVisible();
    await pageNew.locator("#searchInput").fill("ap");
    await expect(pageNew.locator('#searchSuggestions [role="option"]', { hasText: "app.voyager" })).toBeVisible();
    await expect(pageNew.locator('#searchSuggestions [role="option"]', { hasText: "app.voyager" })).toContainText("Unavailable");
    await expect(pageNew.locator('#searchSuggestions [role="option"]', { hasText: "app.voyager" })).toHaveClass(/is-unavailable/);
    await pageNew.locator("#searchInput").fill("");
    await pageNew.keyboard.press("Escape");
    await pageNew.goto(`${h.url}/d/voyager`);
    await pageNew.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageNew.locator("#domainSubdomains")).toBeVisible();
    await expect(pageNew.locator("#domainSubdomains > h3")).toHaveCount(0);
    await expect(pageNew.locator("#domainSubdomains")).toContainText("Subdomains for sale · 25 POA");
    await expect(pageNew.locator('#domainSubdomains a[href="/d/app.voyager"]')).toBeVisible();
    await pageNew.locator('#domainSubdomains .sub-bar input').fill("docs");
    await pageNew.locator('#domainSubdomains .sub-bar button').click();
    await expect(pageNew.locator("#domainSubdomains pre.prompt-box")).toContainText("docs.voyager");
    // Domain page owner tools: Sell/Auction & Subname price 100 POA minimum validation + ℹ️ popovers
    await expect(pageNew.locator("#subnamePriceInput")).toHaveAttribute("placeholder", "100");
    await pageNew.locator("#help-domain-subname-price-info").click();
    await expect(pageNew.locator("#info-domain-subname-price-info")).toBeVisible();
    await expect(pageNew.locator("#info-domain-subname-price-info")).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await pageNew.locator("#help-domain-sale-warn").click();
    await expect(pageNew.locator("#info-domain-sale-warn")).toBeVisible();
    await expect(pageNew.locator("#info-domain-sale-warn")).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await pageNew.locator("#help-domainOwnerTools").click();
    await expect(pageNew.locator("#info-domainOwnerTools")).toBeVisible();
    await expect(pageNew.locator("#info-domainOwnerTools")).toContainText("Minimum 100 POA");
    await pageNew.keyboard.press("Escape");
    await pageNew.locator("#subnamePriceInput").fill("25");
    await expect(pageNew.locator("#subnamePriceInput")).toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#subnamePromptStatus")).toContainText("Minimum listing or auction price is 100 POA");
    await pageNew.locator("#poaSubnameBtn").click();
    await expect(pageNew.locator("#subnamePromptBox")).toBeHidden();
    await pageNew.locator("#subnamePriceInput").fill("100");
    await expect(pageNew.locator("#subnamePriceInput")).not.toHaveAttribute("aria-invalid", "true");
    await pageNew.locator("#poaSubnameBtn").click();
    await expect(pageNew.locator("#subnamePromptBox")).toBeVisible();
    await expect(pageNew.locator("#subnamePromptBox")).toContainText('price:"100.000000"');
    await pageNew.goto(h.url);
    await pageNew.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageNew.locator("#tabEscrow").click();
    await pageNew.locator("#manageOwner").fill(uxMain);
    await expect(pageNew.locator("#manageOwner")).toHaveValue("voyager");

    // 4) Clicking Auctions auto-prefills Track your bids with the user's Main domain ("voyager"), shows 3h timer on Upcoming, and tracks Leading badge
    await pageNew.locator("#tabAuctions").click();
    await expect(pageNew.locator("#auctionsBidderInput")).toHaveValue("voyager");
    await expect(pageNew.locator("#auctionsBidderClear")).toBeVisible();
    await expect(pageNew.locator('#auctions article[data-auction-id="ux-auc-live"] .auction-leading-badge')).toBeVisible();
    await pageNew.locator("#auctionTabUpcoming").click();
    await expect(pageNew.locator('#auctions article[data-auction-id="ux-auc-1"]')).toContainText("3h timer");
    await pageNew.locator("#auctionTabCurrent").click();

    // 5) Clicking inside-right ✕ on Track your bids clears the field and removes tracked Leading badge below; bad POA key fails validation
    await pageNew.locator("#auctionsBidderClear").click();
    await expect(pageNew.locator("#auctionsBidderInput")).toHaveValue("");
    await expect(pageNew.locator("#auctionsBidderClear")).toBeHidden();
    await expect(pageNew.locator('#auctions article[data-auction-id="ux-auc-live"] .auction-leading-badge')).toHaveCount(0);
    await pageNew.locator("#auctionsBidderInput").fill("poa1badaddress0OIl");
    await pageNew.locator("#auctionsBidderInput").press("Enter");
    await expect(pageNew.locator("#auctionsBidderStatus")).toBeVisible();
    await expect(pageNew.locator("#auctionsBidderInput")).toHaveAttribute("aria-invalid", "true");
    // Pasting valid POA address with Main domain swaps to Main domain and restores Leading badge
    await pageNew.locator("#auctionsBidderInput").fill(uxMain);
    await expect(pageNew.locator("#auctionsBidderInput")).toHaveValue("voyager");
    await expect(pageNew.locator('#auctions article[data-auction-id="ux-auc-live"] .auction-leading-badge')).toBeVisible();

    // 6) Clicking inside-right ✕ on Manage Public owner address clears ALL data below; bad key shows validation; pasting new owner loads new owner
    await pageNew.locator("#tabEscrow").click();
    await pageNew.locator("#manageTabAll").click();
    await pageNew.locator("#manageOwnerClear").click();
    await expect(pageNew.locator("#manageOwner")).toHaveValue("");
    await expect(pageNew.locator("#manageOwnerClear")).toBeHidden();
    await expect(pageNew.locator("#manageNames article.card")).toHaveCount(0);
    await expect(pageNew.locator("#managePromptPanel")).toBeHidden();
    await pageNew.locator("#manageOwner").fill("poa1badaddress0OIl");
    await pageNew.locator("#manageLookup").click();
    await expect(pageNew.locator("#manageOwner")).toHaveAttribute("aria-invalid", "true");
    await expect(pageNew.locator("#manageOwnerFeedback")).toBeVisible();
    await expect(pageNew.locator("#manageOwnerFeedback")).toContainText("Invalid POA public key format");
    await expect(pageNew.locator("#manageWorkspace")).toHaveClass(/is-manage-locked/);
    // Pasting uxOther loads uxOther's domain ("quasar") cleanly and unlocks workspace
    await pageNew.locator("#manageOwner").fill(uxOther);
    await expect(pageNew.locator("#manageWorkspace")).not.toHaveClass(/is-manage-locked/);
    await expect(pageNew.locator('#manageNames article[data-domain-name="quasar"]')).toBeVisible();
    await expect(pageNew.locator("#manageOwner")).toHaveValue(uxOther);

    assert.deepEqual(newErrors, []);
    await ctxNew.close();

    h.escrowMarket = prevMarket;
    h.escrowSubnames = prevSubs;
    h.escrowCap = prevEscrowCap;
    h.payload.state.deeds = prevDeeds;
    h.payload.state.names = prevNames;
    h.payload.state.primaryNames = prevPrimary;
  }

  // Spinning logo emoji circle intro: renders 10 equally spaced emojis over faded backdrop while loading, expands beyond viewport & fades cleanly on load, and respects prefers-reduced-motion
  {
    const ctxIntro = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageIntro = await ctxIntro.newPage();
    const introErrors = [];
    pageIntro.on("pageerror", (e) => introErrors.push(e.message));
    await pageIntro.route("https://**", (r) => r.abort());
    await pageIntro.goto(h.url);
    await pageIntro.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    if (await pageIntro.locator("#termsAgreeBtn").isVisible()) await pageIntro.locator("#termsAgreeBtn").click();

    let releaseState;
    const stateHeld = new Promise((r) => { releaseState = r; });
    await pageIntro.route("**/v1/state**", async (route) => {
      await stateHeld;
      await route.continue();
    });

    await pageIntro.reload({ waitUntil: "domcontentloaded" });
    await pageIntro.waitForFunction(() => document.querySelectorAll("#siteIntroRing .intro-glyph").length === 10);
    await pageIntro.waitForTimeout(120);

    const spinMetrics = await pageIntro.evaluate(() => {
      const intro = document.getElementById("siteIntro");
      const core = document.getElementById("siteIntroCore");
      const glyphs = [...document.querySelectorAll("#siteIntroRing .intro-glyph")];
      const poaSpans = [...document.querySelectorAll("#siteIntroPoa .intro-poa")];
      const cx = window.innerWidth / 2;
      const cy = window.innerHeight / 2;
      const pts = glyphs.map((g) => {
        const r = g.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        return {
          text: g.textContent?.trim() || "",
          radius: Math.hypot(x - cx, y - cy),
          angle: (Math.atan2(y - cy, x - cx) * 180 / Math.PI + 360) % 360,
        };
      });
      const angles = pts.map((p) => p.angle).sort((a, b) => a - b);
      const diffs = angles.map((a, i) => (i === angles.length - 1 ? 360 - a + angles[0] : angles[i + 1] - a));
      const poa = poaSpans.map((el) => {
        const r = el.getBoundingClientRect();
        return {
          letter: el.dataset.letter || "",
          text: el.textContent?.trim() || "",
          dx: Math.abs(r.left + r.width / 2 - cx),
          dy: Math.abs(r.top + r.height / 2 - cy),
        };
      });
      return {
        present: !!intro,
        corePresent: !!core,
        ariaHidden: intro?.getAttribute("aria-hidden"),
        pointerEvents: intro ? getComputedStyle(intro).pointerEvents : "",
        count: pts.length,
        allNonEmpty: pts.every((p) => p.text.length > 0),
        minR: Math.min(...pts.map((p) => p.radius)),
        maxR: Math.max(...pts.map((p) => p.radius)),
        minDiff: Math.min(...diffs),
        maxDiff: Math.max(...diffs),
        poa,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(spinMetrics.present, true);
    assert.equal(spinMetrics.corePresent, true);
    assert.equal(spinMetrics.ariaHidden, "true");
    assert.equal(spinMetrics.pointerEvents, "none");
    assert.equal(spinMetrics.count, 10);
    assert.equal(spinMetrics.allNonEmpty, true);
    assert.ok(spinMetrics.minR >= 70 && spinMetrics.maxR - spinMetrics.minR < 2, `intro ring radii should match (${spinMetrics.minR}..${spinMetrics.maxR})`);
    assert.ok(spinMetrics.minDiff >= 34 && spinMetrics.maxDiff <= 38, `intro ring should be equally spaced at 36deg (${spinMetrics.minDiff}..${spinMetrics.maxDiff})`);
    assert.deepEqual(spinMetrics.poa.map((p) => p.letter), ["p", "o", "a"]);
    for (const p of spinMetrics.poa) {
      assert.ok(p.text.length > 0, `intro POA ${p.letter} emoji should be populated`);
      assert.ok(p.dx <= 2 && p.dy <= 2, `intro POA ${p.letter} should stay centered in circle (dx=${p.dx}, dy=${p.dy})`);
    }
    assert.equal(spinMetrics.overflowX, 0);

    // Verify incoming POA letter zooms in front of outgoing letter (including wrap-around A -> P) & swaps variation on iteration
    const poaOverlap = await pageIntro.evaluate(() => {
      const spans = [...document.querySelectorAll("#siteIntroPoa .intro-poa")];
      const beforeP = spans[0].textContent;
      spans[0].dispatchEvent(new Event("animationiteration"));
      const afterP = spans[0].textContent;
      const anims = document.getAnimations().filter((a) => a.animationName === "intro-poa");
      const sample = (tMs) => {
        for (const a of anims) { a.pause(); a.currentTime = tMs; }
        return spans.map((el) => {
          const cs = getComputedStyle(el);
          return { letter: el.dataset.letter, z: Number(cs.zIndex) || 0, op: Number(cs.opacity) };
        });
      };
      const oOverP = sample(430);
      const pOverA = sample(1070);
      for (const a of anims) a.play();
      return { beforeP, afterP, animCount: anims.length, oOverP, pOverA };
    });
    assert.equal(poaOverlap.animCount, 3, "all 3 POA letters must run intro-poa animation");
    assert.notEqual(poaOverlap.afterP, poaOverlap.beforeP, "animationiteration must cycle to a fresh P variation");
    assert.ok(poaOverlap.oOverP[1].z > poaOverlap.oOverP[0].z && poaOverlap.oOverP[1].op > 0.8 && poaOverlap.oOverP[0].op > 0.2, `O should zoom in front of P (${JSON.stringify(poaOverlap.oOverP)})`);
    assert.ok(poaOverlap.pOverA[0].z > poaOverlap.pOverA[2].z && poaOverlap.pOverA[0].op > 0.8 && poaOverlap.pOverA[2].op > 0.2, `wrap-around P should zoom in front of A (${JSON.stringify(poaOverlap.pOverA)})`);

    // Release state -> page loads in background -> triggers .is-opening (ring expands out while center POA shrinks & fades) & cleanly removes #siteIntro
    releaseState();
    await pageIntro.waitForFunction(() => document.getElementById("siteIntro")?.classList.contains("is-opening"), { timeout: 5000 });
    await pageIntro.waitForTimeout(160);
    const exitState = await pageIntro.evaluate(() => {
      const stage = document.querySelector(".site-intro-stage");
      const core = document.getElementById("siteIntroCore");
      const scaleOf = (el) => {
        if (!el) return null;
        const m = getComputedStyle(el).transform.match(/matrix\(([^,]+),/);
        return m ? Number(m[1]) : 1;
      };
      return {
        stillPresent: !!core,
        stageScale: scaleOf(stage),
        coreScale: scaleOf(core),
        coreOpacity: core ? Number(getComputedStyle(core).opacity) : null,
      };
    });
    if (exitState.stillPresent) {
      assert.ok(exitState.stageScale > 1.05, `outer ring should expand outward during .is-opening (${exitState.stageScale})`);
      assert.ok(exitState.coreScale < 0.98, `center POA should shrink down during .is-opening (${exitState.coreScale})`);
      assert.ok(exitState.coreOpacity < 0.98, `center POA should fade out during .is-opening (${exitState.coreOpacity})`);
    }
    await pageIntro.waitForFunction(() => !document.getElementById("siteIntro"), { timeout: 3000 });
    assert.equal(await pageIntro.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

    // prefers-reduced-motion: reduce dismisses intro immediately with zero animation delay
    await pageIntro.unroute("**/v1/state**");
    await pageIntro.emulateMedia({ reducedMotion: "reduce" });
    await pageIntro.reload({ waitUntil: "domcontentloaded" });
    await pageIntro.waitForFunction(() => !document.getElementById("siteIntro"), { timeout: 2000 });
    assert.deepEqual(introErrors, []);
    await ctxIntro.close();
  }

  // Mobile cart corner gradient scrim, Wait Time ℹ️ calculation popover, FAQ | DOCS link, and consistent .domain-tile box on primary domains next to profile avatars / POA addresses
  {
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevPrimary = { ...(h.payload.state.primaryNames || {}) };
    const prevMarket = h.escrowMarket;
    const prevEscrowCap = h.escrowCap;
    const tileOwner = "poa1" + "2".repeat(31) + "7";
    h.payload.state.deeds["tile-d-ai"] = {
      id: "tile-d-ai",
      name: "ai",
      owner: tileOwner,
      parentId: null,
      retired: false,
      version: 1,
      ownerVersion: 1,
      rights: { kind: "permanent" },
      records: [{ type: "POA", address: tileOwner }],
      metadata: [],
    };
    h.payload.state.names.ai = { name: "ai", key: "ai", activeId: "tile-d-ai", auctionId: null };
    h.payload.state.names.seed = { name: "seed", key: "seed", activeId: "tile-d-ai", auctionId: null };
    h.payload.state.primaryNames = { ...prevPrimary, [tileOwner]: "ai" };
    h.escrowCap = { ...(prevEscrowCap || {}), enabled: true, held: false };
    h.escrowMarket = {
      serverTime: Date.now(),
      items: [],
      telemetry: {
        waitTime: {
          averageMs: 1200000,
          averageMinutes: 20,
          totalSamples: 12,
          purchaseAverageMs: 300000,
          purchaseAverageMinutes: 5,
          purchaseSamples: 6,
          saleAverageMs: 2100000,
          saleAverageMinutes: 35,
          saleSamples: 6,
        },
      },
    };

    const ctxPol = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const pagePol = await ctxPol.newPage();
    const polErrors = [];
    pagePol.on("pageerror", (e) => polErrors.push(e.message));
    await pagePol.route("https://**", (r) => r.abort());
    await pagePol.route("**/v1/escrow/market*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [],
          telemetry: {
            waitTime: {
              averageMs: 1200000,
              averageMinutes: 20,
              totalSamples: 12,
              purchaseAverageMs: 300000,
              purchaseAverageMinutes: 5,
              purchaseSamples: 6,
              saleAverageMs: 2100000,
              saleAverageMinutes: 35,
              saleSamples: 6,
            },
          },
          serverTime: Date.now(),
        }),
      });
    });
    await pagePol.goto(`${h.url}/d/ai`);
    await pagePol.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    if (await pagePol.locator("#termsAgreeBtn").isVisible()) await pagePol.locator("#termsAgreeBtn").click();

    // 1) Empty cart hides both floating cart button and corner scrim; adding first item reveals them with glowing pulse
    await expect(pagePol.locator("#floatingCartBtn")).toBeHidden();
    assert.equal(await pagePol.evaluate(() => getComputedStyle(document.querySelector(".floating-cart-scrim")).display), "none");
    await pagePol.evaluate(async () => {
      const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
      const { addToCart } = await import("/ui-cart.js" + q);
      addToCart({ name: "scrimtest", action: "poaCheckout" });
    });
    await expect(pagePol.locator("#floatingCartBtn")).toBeVisible();
    await expect(pagePol.locator("#floatingCartBtn")).toHaveClass(/cart-glow/);
    const scrimInfo = await pagePol.evaluate(() => {
      const scrim = document.querySelector(".floating-cart-scrim");
      const btn = document.getElementById("floatingCartBtn");
      const cs = scrim ? getComputedStyle(scrim) : null;
      const bs = btn ? getComputedStyle(btn) : null;
      const sr = scrim?.getBoundingClientRect();
      const br = btn?.getBoundingClientRect();
      return {
        display: cs?.display,
        position: cs?.position,
        zIndex: Number(cs?.zIndex),
        btnZIndex: Number(bs?.zIndex),
        pointerEvents: cs?.pointerEvents,
        bg: cs?.backgroundImage,
        scrimW: sr?.width ?? 0,
        scrimH: sr?.height ?? 0,
        btnVisible: btn ? !btn.hidden : false,
        btnRightEdgeFromCorner: br ? window.innerWidth - br.left : 0,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    assert.equal(scrimInfo.btnVisible, true);
    assert.equal(scrimInfo.display, "block");
    assert.equal(scrimInfo.position, "fixed");
    assert.ok(scrimInfo.zIndex < scrimInfo.btnZIndex, "scrim must sit strictly behind floating cart button");
    assert.equal(scrimInfo.pointerEvents, "none");
    assert.match(scrimInfo.bg, /radial-gradient\(.*rgb\(0,\s*0,\s*0\)/);
    assert.ok(scrimInfo.scrimW > scrimInfo.btnRightEdgeFromCorner + 10, `scrim (${scrimInfo.scrimW}px) should extend past circular cart button (${scrimInfo.btnRightEdgeFromCorner}px)`);
    assert.equal(scrimInfo.overflowX, 0);

    // 2) Consistent .domain-tile treatment on primary domain next to avatar and root POA address
    const tileCheck = await pagePol.evaluate(() => {
      const refTile = document.querySelector("#domainTitle a.domain-tile");
      const primaryTile = document.querySelector("#domainSection a.owner-primary-link .domain-name");
      const refCs = refTile ? getComputedStyle(refTile) : null;
      const priCs = primaryTile ? getComputedStyle(primaryTile) : null;
      return {
        hasRef: !!refTile,
        hasPrimary: !!primaryTile,
        primaryHasTileClass: primaryTile?.classList.contains("domain-tile") ?? false,
        primaryBg: priCs?.backgroundImage ?? "",
        refBg: refCs?.backgroundImage ?? "",
        primaryBorder: priCs?.borderTopWidth ?? "",
        primaryRadius: parseFloat(priCs?.borderTopLeftRadius ?? "0"),
      };
    });
    assert.equal(tileCheck.hasRef, true);
    assert.equal(tileCheck.hasPrimary, true);
    assert.equal(tileCheck.primaryHasTileClass, true);
    assert.equal(tileCheck.primaryBg, tileCheck.refBg);
    assert.equal(tileCheck.primaryBorder, "1px");
    assert.ok(tileCheck.primaryRadius > 2, "primary domain tile must have rounded-square border radius");

    // 3) Wait Time displays emoji numbers with ℹ️ button right next to it opening calculation popover with live breakdown
    await expect(pagePol.locator("#waitTimeValue")).toHaveText("2️⃣0️⃣ Minutes");
    await expect(pagePol.locator("#waitTimeSr")).toHaveText("20 Minutes");
    await expect(pagePol.locator("#help-waitTime")).toBeVisible();
    await expect(pagePol.locator("#footerCreditDivider")).toBeVisible();
    await pagePol.locator("#help-waitTime").click();
    await expect(pagePol.locator("#info-waitTime")).toBeVisible();
    await expect(pagePol.locator("#info-waitTime")).toContainText("50 most recent purchases");
    await expect(pagePol.locator("#info-waitTime")).toContainText("50 most recent sales");
    await expect(pagePol.locator("#info-waitTime")).toContainText("Purchases 5 min (6)");
    await expect(pagePol.locator("#info-waitTime")).toContainText("Sales 35 min (6)");
    await pagePol.keyboard.press("Escape");

    // 4) Footer Mirror link (with window icon) & icon-only GitHub link
    await expect(pagePol.getByRole("link", { name: "Mirror", exact: true })).toHaveAttribute(
      "href",
      "https://maximusmaximus.github.io/poa-domains/",
    );
    await expect(pagePol.getByRole("link", { name: "Mirror", exact: true }).locator("svg.window-mark")).toHaveCount(1);
    await expect(pagePol.getByRole("link", { name: "poa-domains on GitHub", exact: true })).toHaveText("");
    await expect(pagePol.getByRole("link", { name: "poa-domains on GitHub", exact: true }).locator("svg.github-mark")).toHaveCount(1);

    // 5) On desktop (1280px), corner cart scrim remains visible behind the floating cart button and extends past it
    await pagePol.setViewportSize({ width: 1280, height: 800 });
    const desktopScrim = await pagePol.evaluate(() => {
      const scrim = document.querySelector(".floating-cart-scrim");
      const btn = document.getElementById("floatingCartBtn");
      const sr = scrim?.getBoundingClientRect();
      const br = btn?.getBoundingClientRect();
      return {
        display: scrim ? getComputedStyle(scrim).display : null,
        scrimW: sr?.width ?? 0,
        btnRightEdgeFromCorner: br ? window.innerWidth - br.left : 0,
      };
    });
    assert.equal(desktopScrim.display, "block");
    assert.ok(desktopScrim.scrimW > desktopScrim.btnRightEdgeFromCorner + 10, `desktop scrim (${desktopScrim.scrimW}px) should extend past circular cart button (${desktopScrim.btnRightEdgeFromCorner}px)`);

    // 6) Large /v1/state history (>256 entries) loads cleanly, and floating cart icon pops up on first domain search and expands on click
    const prevHist = h.payload.history;
    h.payload.history = Array.from({ length: 320 }, (_, i) => ({
      sequence: i + 1,
      time: 1795800000 + i,
      intentId: String(i).padStart(64, "0"),
      requestId: `bulk-hist-${i}`,
      action: "issueFromTreasury",
      name: "ai",
      parent: null,
      deedId: "tile-d-ai",
      actor: tileOwner,
      recipient: tileOwner,
      amount: "100000000",
      asset: "POA",
      isPoaMicros: true,
    }));
    try {
      await pagePol.evaluate(() => localStorage.clear());
      await pagePol.goto(h.url);
      await pagePol.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      if (await pagePol.locator("#termsAgreeBtn").isVisible()) await pagePol.locator("#termsAgreeBtn").click();
      await expect(pagePol.locator("#registryError")).toBeHidden();
      // Cart icon stays hidden when cart is empty, even after searching a taken domain
      await expect(pagePol.locator("#floatingCartBtn")).toBeHidden();
      await pagePol.locator("#searchInput").fill("ai");
      await pagePol.locator("#searchBtn").click();
      await expect(pagePol.locator("#floatingCartBtn")).toBeHidden();
      // First time an item is added to cart: icon appears immediately and pulses glowing color
      await pagePol.locator("#searchInput").fill("firstglowdomain");
      await pagePol.locator("#searchBtn").click();
      await expect(pagePol.locator("#floatingCartBtn")).toBeVisible();
      await expect(pagePol.locator("#floatingCartBtn")).toHaveClass(/cart-glow/);
      assert.equal(await pagePol.evaluate(() => getComputedStyle(document.querySelector(".floating-cart-scrim")).display), "block");
      await pagePol.locator("#floatingCartBtn").click();
      await expect(pagePol.locator("#floatingCartPanel")).toBeVisible();
      await pagePol.locator("#floatingCartClose").click();
      await expect(pagePol.locator("#floatingCartPanel")).toBeHidden();
      await expect(pagePol.locator("#floatingCartBtn")).toBeVisible();
      // Clearing cart hides the icon again; adding another item shows icon without re-triggering first-time glow
      await pagePol.locator("#clearCart").click();
      await expect(pagePol.locator("#floatingCartBtn")).toBeHidden();
      await pagePol.locator("#searchInput").fill("secondnodoubleglow");
      await pagePol.locator("#searchBtn").click();
      await expect(pagePol.locator("#floatingCartBtn")).toBeVisible();
      await expect(pagePol.locator("#floatingCartBtn")).not.toHaveClass(/cart-glow/);
    } finally {
      h.payload.history = prevHist;
    }

    assert.deepEqual(polErrors, []);
    await ctxPol.close();

    h.payload.state.deeds = prevDeeds;
    h.payload.state.names = prevNames;
    h.payload.state.primaryNames = prevPrimary;
    h.escrowMarket = prevMarket;
    h.escrowCap = prevEscrowCap;
  }

  // 13) Listings tab: renamed to "Listings", Domains & Subdomains tabs, Cart buttons restored, own-listing emoji guard (🚫 + 👤), filters & sorting across desktop (1280) and mobile (390)
  {
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevPrimary = { ...(h.payload.state.primaryNames || {}) };
    const prevMarket = h.escrowMarket;
    const prevSubs = h.escrowSubnames;
    const prevEscrowCap = h.escrowCap;
    const me = "poa1" + "1".repeat(31) + "a";
    const other = "poa1" + "1".repeat(31) + "b";
    const nowMs = Date.now();
    h.payload.state.deeds["lst-d1"] = { id: "lst-d1", name: "myroot", owner: me, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-d2"] = { id: "lst-d2", name: "nebula", owner: other, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-d3"] = { id: "lst-d3", name: "nova", owner: other, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-d4"] = { id: "lst-d4", name: "💎", owner: other, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-d5"] = { id: "lst-d5", name: "otherroot", owner: other, parentId: null, retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-s1"] = { id: "lst-s1", name: "mine.myroot", owner: me, parentId: "lst-d1", retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    h.payload.state.deeds["lst-s2"] = { id: "lst-s2", name: "trade.otherroot", owner: other, parentId: "lst-d5", retired: false, version: 1, ownerVersion: 1, rights: { kind: "permanent" }, records: [], metadata: [] };
    for (const d of ["lst-d1", "lst-d2", "lst-d3", "lst-d4", "lst-d5", "lst-s1", "lst-s2"]) {
      const rec = h.payload.state.deeds[d];
      h.payload.state.names[rec.name] = { name: rec.name, key: rec.name, activeId: rec.id, auctionId: null };
    }
    h.payload.state.primaryNames = { ...prevPrimary, [me]: "myroot", [other]: "otherroot" };
    h.escrowCap = { ...(prevEscrowCap || {}), enabled: true, held: false };
    h.escrowMarket = {
      serverTime: nowMs,
      items: [
        { id: "1".repeat(64), kind: "fixed", name: "myroot", seller: me, status: "OPEN", price: "300.000000", closes: 0, createdAt: nowMs - 4000, high: null, bidders: [], history: [] },
        { id: "2".repeat(64), kind: "fixed", name: "nebula", seller: other, status: "OPEN", price: "200.000000", closes: 0, createdAt: nowMs - 2000, high: null, bidders: [], history: [] },
        { id: "3".repeat(64), kind: "fixed", name: "nova", seller: other, status: "OPEN", price: "1200.000000", closes: 0, createdAt: nowMs - 1000, high: null, bidders: [], history: [] },
        { id: "4".repeat(64), kind: "fixed", name: "💎", seller: other, status: "OPEN", price: "5000.000000", closes: 0, createdAt: nowMs - 3000, high: null, bidders: [], history: [] },
        { id: "5".repeat(64), kind: "fixed", name: "mine.myroot", seller: me, status: "OPEN", price: "150.000000", closes: 0, createdAt: nowMs - 1500, high: null, bidders: [], history: [] },
        { id: "6".repeat(64), kind: "fixed", name: "trade.otherroot", seller: other, status: "OPEN", price: "250.000000", closes: 0, createdAt: nowMs - 500, high: null, bidders: [], history: [] },
      ],
    };
    h.escrowSubnames = {
      serverTime: nowMs,
      items: [
        { id: "a".repeat(64), parent: "myroot", seller: me, price: "100.000000", status: "OPEN", createdAt: nowMs - 2500, sold: [] },
        { id: "b".repeat(64), parent: "otherroot", seller: other, price: "120.000000", status: "OPEN", createdAt: nowMs - 100, sold: [{ name: "trade.otherroot", buyer: other, at: nowMs - 600 }] },
      ],
    };

    try {
      for (const vp of [{ name: "desktop-1280", width: 1280, height: 900 }, { name: "mobile-390", width: 390, height: 844 }]) {
        const ctxLst = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const pageLst = await ctxLst.newPage();
        const lstErrors = [];
        pageLst.on("pageerror", (e) => lstErrors.push(e.message));
        await pageLst.route("https://**", (r) => r.abort());
        await pageLst.goto(h.url);
        await pageLst.waitForFunction(() => document.body.dataset.registryStatus === "ready");
        if (await pageLst.locator("#termsAgreeBtn").isVisible()) await pageLst.locator("#termsAgreeBtn").click();
        // Identify user as "me" via localStorage knownOwner and reload
        await pageLst.evaluate((addr) => localStorage.setItem("poadomains.knownOwner.v1", addr), me);
        await pageLst.reload();
        await pageLst.waitForFunction(() => document.body.dataset.registryStatus === "ready");

        await expect(pageLst.locator("#tabMarket")).toContainText("Listings");
        await expect(pageLst.locator("#listingsCountBadge")).toBeVisible();
        await expect(pageLst.locator("#listingsCountBadge")).toHaveText("5");
        await expect(pageLst.locator("#listingsCountSr")).toHaveText(" (5)");
        await pageLst.locator("#tabMarket").click();
        assert.equal(new URL(pageLst.url()).search, "?tab=listings");
        await expect(pageLst.locator("#marketTabDomains")).toHaveAttribute("aria-selected", "true");
        await expect(pageLst.locator("#marketTabDomains")).toHaveClass(/is-active/);
        await expect(pageLst.locator("#marketTabSubdomains")).toHaveAttribute("aria-selected", "false");
        // With user's current address captured, own listed domains & subdomains are excluded from Listings (they live in Manage > Currently Listed)
        await expect(pageLst.locator("#marketTabDomains")).toContainText("Domains (3)");
        await expect(pageLst.locator("#marketTabSubdomains")).toContainText("Subdomains (2)");
        await expect(pageLst.locator("#listingsCountBadge")).toHaveText("5");
        await expect(pageLst.locator("#marketHideOwnBtn")).toHaveCount(0);
        await expect(pageLst.locator("#marketSection").getByRole("button", { name: /My POA/i })).toHaveCount(0);

        // Default sort is Price: Low -> High: nebula (200), nova (1200), 💎 (5000); own listing myroot is excluded
        const orderAsc = await pageLst.locator("#marketplace article.card").evaluateAll((els) => els.map((el) => el.dataset.listingName));
        assert.deepEqual(orderAsc, ["nebula", "nova", "💎"]);
        await expect(pageLst.locator('#marketplace article.card[data-listing-name="myroot"]')).toHaveCount(0);

        // Other domain listing has 🛒 Add to cart; clicking adds to cart & flips to ✅ In cart
        const nebCard = pageLst.locator('#marketplace article.card[data-listing-name="nebula"]');
        await expect(nebCard.locator('button[data-market-add-cart="nebula"]')).toContainText("Add to cart");
        await nebCard.locator('button[data-market-add-cart="nebula"]').click();
        await expect(nebCard.locator('button[data-market-add-cart="nebula"]')).toContainText("In cart");
        await expect(pageLst.locator("#floatingCartBadge")).toHaveText("1");

        // Sorting & filtering on Domains tab
        await pageLst.locator("#marketSort").selectOption("price-desc");
        assert.deepEqual(
          await pageLst.locator("#marketplace article.card").evaluateAll((els) => els.map((el) => el.dataset.listingName)),
          ["💎", "nova", "nebula"],
        );
        await pageLst.locator("#marketSort").selectOption("newest");
        assert.deepEqual(
          await pageLst.locator("#marketplace article.card").evaluateAll((els) => els.map((el) => el.dataset.listingName)),
          ["nova", "nebula", "💎"],
        );
        await pageLst.locator('#marketCategoryFilters button[data-market-category="premium"]').click();
        assert.deepEqual(
          await pageLst.locator("#marketplace article.card").evaluateAll((els) => els.map((el) => el.dataset.listingName)),
          ["💎"],
        );
        await pageLst.locator("#marketResetFilters").click();
        await pageLst.locator("#marketFilterInput").fill("nova");
        assert.deepEqual(
          await pageLst.locator("#marketplace article.card").evaluateAll((els) => els.map((el) => el.dataset.listingName)),
          ["nova"],
        );
        await pageLst.locator("#marketFilterClear").click();
        await expect(pageLst.locator("#marketplace article.card")).toHaveCount(3);
        await auditUiGeometry(pageLst, `${vp.name}:listings-domains`);

        // Switch to Subdomains tab: shows other sellers' resales & *.parent offers only (user's own mine.myroot & *.myroot are excluded)
        await pageLst.locator("#marketTabSubdomains").click();
        await expect(pageLst.locator("#marketPanelSubdomains")).toBeVisible();
        await expect(pageLst.locator("#marketplaceSubdomains article.card")).toHaveCount(2);
        await expect(pageLst.locator('#marketplaceSubdomains article.card[data-listing-name="mine.myroot"]')).toHaveCount(0);
        await expect(pageLst.locator('#marketplaceSubdomains article.card[data-subname-offer-parent="myroot"]')).toHaveCount(0);
        await expect(pageLst.locator("#marketSection").getByRole("button", { name: /My POA/i })).toHaveCount(0);

        // Other subdomain resale has 🛒 Add to cart
        const otherSubCard = pageLst.locator('#marketplaceSubdomains article.card[data-listing-name="trade.otherroot"]');
        await otherSubCard.locator('button[data-market-add-cart="trade.otherroot"]').click();
        await expect(otherSubCard.locator('button[data-market-add-cart="trade.otherroot"]')).toContainText("In cart");

        // Other *.parent mint offer lets user enter a label and add poaSubBuy directly to Cart
        const otherOfferCard = pageLst.locator('#marketplaceSubdomains article.card[data-subname-offer-parent="otherroot"]');
        await otherOfferCard.locator("input").fill("shop");
        await otherOfferCard.locator('button[data-market-sub-add="otherroot"]').click();
        await expect(otherOfferCard).toContainText("In cart: shop.otherroot");
        await expect(pageLst.locator("#floatingCartBadge")).toHaveText("3");
        await pageLst.locator("#floatingCartBtn").click();
        await expect(pageLst.locator("#floatingCartList")).toContainText("nebula");
        await expect(pageLst.locator("#floatingCartList")).toContainText("trade.otherroot");
        await expect(pageLst.locator("#floatingCartList")).toContainText("shop.otherroot");
        await expect(pageLst.locator("#floatingCartPrompt")).toContainText("buy-sub");
        await expect(pageLst.locator("#floatingCartPrompt")).toContainText("issueSubname");
        await pageLst.locator("#floatingCartClear").click();
        await pageLst.locator("#floatingCartClose").click();
        // Clearing cart resets In cart -> Add to cart
        await expect(otherSubCard.locator('button[data-market-add-cart="trade.otherroot"]')).toContainText("Add to cart");

        // Subdomain category filters (Resale vs Mint New)
        await pageLst.locator('#marketCategoryFilters button[data-market-category="resale"]').click();
        await expect(pageLst.locator("#marketplaceSubdomains article.card")).toHaveCount(1);
        await pageLst.locator('#marketCategoryFilters button[data-market-category="mint"]').click();
        await expect(pageLst.locator("#marketplaceSubdomains article.card")).toHaveCount(1);
        await pageLst.locator("#marketResetFilters").click();
        await auditUiGeometry(pageLst, `${vp.name}:listings-subdomains`);

        // Clicking a listed domain opens its domain page with Cart button and NO "My POA" button
        await pageLst.locator("#marketTabDomains").click();
        await pageLst.locator('#marketplace article.card[data-listing-name="nova"] h4 a').click();
        await expect(pageLst.locator("#domainMain")).toBeVisible();
        await expect(pageLst.locator("#domainListing").getByRole("button", { name: /My POA/i })).toHaveCount(0);
        await expect(pageLst.locator('#domainListing button[data-domain-buy-cart="nova"]')).toContainText("Add to cart");

        // User's own listed domains & subdomains live neatly in Manage > Currently Listed; clearing address shows all 4/4 in Listings again
        await pageLst.getByRole("button", { name: /Go home/i }).click();
        await pageLst.locator("#tabEscrow").click();
        assert.equal(new URL(pageLst.url()).search, "?tab=manage");
        await pageLst.locator("#manageTabListed").click();
        await expect(pageLst.locator('#manageListedSaleList article[data-listed-domain="myroot"]')).toBeVisible();
        await expect(pageLst.locator('#manageListedSaleList article[data-listed-domain="mine.myroot"]')).toBeVisible();

        // Dot-subdomain dynamic search preview: typing "<label>." previews all open subdomain-enabled domains
        // with availability & price, supports rapid inline + Cart adding, dynamic prefix filtering, and Check card preview.
        await pageLst.locator("#tabFind").click();
        await pageLst.locator("#searchInput").click();
        await pageLst.locator("#searchInput").fill("hero.");
        await expect(pageLst.locator("#searchSuggestions")).toBeVisible();
        const optOther = pageLst.locator('#searchSuggestions [role="option"][data-dot-preview="true"]', { hasText: "hero.otherroot" });
        await expect(optOther).toContainText("Available · 120 POA");
        await expect(optOther).toHaveAttribute("data-can-add-to-cart", "true");
        await auditUiGeometry(pageLst, `${vp.name}:dot-subdomain-dropdown`);

        // Clicking inline + Cart pill adds poaSubBuy to Cart while keeping dropdown open and flips pill to In cart
        await optOther.locator('[data-quick-cart="1"]').click();
        await expect(pageLst.locator("#cartCount")).toHaveText("1");
        await expect(pageLst.locator("#searchSuggestions")).toBeVisible();
        await expect(optOther).toContainText("In cart");
        await expect(pageLst.locator("#cartList")).toContainText("hero.otherroot");
        await expect(pageLst.locator("#cartPrompt")).toContainText("buy-sub");

        // Typing prefix after period narrows list cleanly without bogus exact row & sets ghost completion
        await pageLst.locator("#searchInput").fill("hero.ot");
        await expect(pageLst.locator('#searchSuggestions [role="option"]')).toHaveCount(1);
        await expect(pageLst.locator("#searchAutofill")).toHaveText("hero.otherroot ⇥");

        // Clicking a dot-preview row directly adds poaSubBuy to Cart and shows its search card with In cart + Copy agent request
        await pageLst.locator("#searchInput").fill("nova2.");
        await pageLst.locator('#searchSuggestions [role="option"]', { hasText: "nova2.otherroot" }).locator(".search-suggestion-name").click();
        await expect(pageLst.locator("#cartCount")).toHaveText("2");
        await expect(pageLst.locator("#searchResult")).toContainText("120 POA");
        await expect(pageLst.locator('#searchResult button[data-search-sub-cart="nova2.otherroot"]')).toContainText("In cart");
        await expect(pageLst.locator("#copySubnameRequestBtn")).toBeVisible();

        // Existing resale subdomain shows For sale + price in dot preview ("trade.")
        await pageLst.locator("#searchInput").fill("trade.");
        const optTradeResale = pageLst.locator('#searchSuggestions [role="option"]', { hasText: "trade.otherroot" });
        await expect(optTradeResale).toContainText("For sale · 250 POA");
        await expect(optTradeResale).toHaveAttribute("data-can-add-to-cart", "true");

        // Submitting trailing dot via Check renders Subdomain Preview card with Add to cart buttons (NOT Invalid name)
        await pageLst.locator("#searchInput").fill("spark.");
        await pageLst.locator("#searchBtn").click();
        await expect(pageLst.locator("#searchResult .sub-preview")).toBeVisible();
        await expect(pageLst.locator("#searchResult")).not.toContainText("Invalid name");
        const sparkBtn = pageLst.locator('#searchResult button[data-search-sub-cart="spark.otherroot"]');
        await expect(sparkBtn).toContainText("Add to cart");
        await sparkBtn.click();
        await expect(sparkBtn).toContainText("In cart");
        await expect(pageLst.locator("#cartCount")).toHaveText("3");
        await auditUiGeometry(pageLst, `${vp.name}:dot-subdomain-card`);
        await pageLst.locator("#clearCart").click();
        await expect(sparkBtn).toContainText("Add to cart");

        // Inline subdomain builder + right-pinned removable domain tags with ❌ on desktop (1280) & mobile (390)
        // First clear any auto-synced tag from the prior dot-preview cart flow via ❌
        while (await pageLst.locator("#searchParentTags .parent-tag-x").count()) {
          await pageLst.locator("#searchParentTags .parent-tag-x").first().click();
        }
        await expect(pageLst.locator("#searchParentTags")).toBeHidden();
        // Selecting an open subdomain root from dropdown pins .otherroot on the right with ❌ and stays inline
        await pageLst.locator("#searchInput").fill("otherroot");
        await expect(pageLst.locator("#searchSuggestions")).toBeVisible();
        await pageLst.locator('#searchSuggestions [role="option"] .search-suggestion-name', { hasText: /^otherroot$/i }).first().dispatchEvent("mousedown");
        await expect(pageLst.locator('#searchParentTags [data-pinned-parent="otherroot"]')).toBeVisible();
        await expect(pageLst.locator('#searchParentTags [data-pinned-parent="otherroot"] .parent-tag-x')).toContainText("❌");
        await expect(pageLst.locator("#searchInput")).toHaveValue("");
        await expect(pageLst.locator("#searchResult .sub-pinned-card")).toBeVisible();
        // Typing on the left suggests dad.otherroot, primary dad, and other subdomains in dropdown + inline card without bouncing
        await pageLst.locator("#searchInput").fill("dad");
        await expect(pageLst.locator('#searchSuggestions [role="option"]', { hasText: "dad.otherroot" })).toBeVisible();
        await expect(pageLst.locator('#searchSuggestions [role="option"]', { hasText: /Primary/ })).toBeVisible();
        await pageLst.locator('#searchSuggestions [role="option"]', { hasText: "dad.otherroot" }).locator('[data-quick-cart="1"]').click();
        await expect(pageLst.locator("#cartCount")).toHaveText("1");
        await pageLst.locator("#searchInput").press("Escape");
        await expect(pageLst.locator("#searchSuggestions")).toBeHidden();
        await expect(pageLst.locator('#searchResult button[data-search-sub-cart="dad.otherroot"]')).toContainText("In cart");
        await expect(pageLst.locator('#searchResult button[data-search-sub-cart="dad"]')).toBeVisible();
        await pageLst.locator('#searchResult button[data-search-sub-cart="dad"]').click();
        await expect(pageLst.locator("#cartCount")).toHaveText("2");
        await expect(pageLst.locator("#searchResult .sub-pinned-card")).toBeVisible();
        await auditUiGeometry(pageLst, `${vp.name}:pinned-subdomain-inline`);
        // Removing tag via ❌ clears pinned state cleanly
        await pageLst.locator('#searchParentTags [data-pinned-parent="otherroot"] .parent-tag-x').click();
        await expect(pageLst.locator("#searchParentTags")).toBeHidden();
        await pageLst.locator("#clearCart").click();
        // Taken-root .sub-offer card also stays on view when adding subdomains inline and auto-loads parent tag
        await pageLst.locator("#searchInput").fill("otherroot");
        await pageLst.locator("#searchBtn").click();
        await expect(pageLst.locator("#searchResult .sub-offer")).toBeVisible();
        await pageLst.locator("#searchResult .sub-offer input").fill("minted");
        await pageLst.locator('#searchResult .sub-offer button[data-search-sub-cart="minted.otherroot"]').click();
        await expect(pageLst.locator("#cartCount")).toHaveText("1");
        await expect(pageLst.locator("#searchResult .sub-offer")).toBeVisible();
        await expect(pageLst.locator('#searchParentTags [data-pinned-parent="otherroot"]')).toBeVisible();
        await auditUiGeometry(pageLst, `${vp.name}:sub-offer-inline`);
        await pageLst.locator('#searchParentTags [data-pinned-parent="otherroot"] .parent-tag-x').click();
        await pageLst.locator("#clearCart").click();

        await pageLst.locator("#tabEscrow").click();
        await pageLst.locator("#manageOwnerClear").click();
        await pageLst.locator("#tabMarket").click();
        await expect(pageLst.locator("#marketTabDomains")).toContainText("Domains (4)");
        await expect(pageLst.locator("#marketTabSubdomains")).toContainText("Subdomains (4)");
        await expect(pageLst.locator("#listingsCountBadge")).toBeVisible();
        await expect(pageLst.locator("#listingsCountBadge")).toHaveText("8");
        await expect(pageLst.locator("#listingsCountSr")).toHaveText(" (8)");

        // Explore -> Names sorting (domains, subdomains, emoji, most subdomains, by parent) + Activity controls geometry audit
        await pageLst.locator("#tabExplore").click();
        await pageLst.locator("#exploreTabNames").click();
        await expect(pageLst.locator("#explorePanelNames")).toBeVisible();
        await expect(pageLst.locator('#exploreNamesTypeFilters button[data-names-type="subdomains"]')).toContainText("Subdomains (2)");
        await pageLst.locator('#exploreNamesTypeFilters button[data-names-type="subdomains"]').click();
        await expect(pageLst.locator("#names article.card")).toHaveCount(2);
        await pageLst.locator("#exploreNamesSort").selectOption("parent-asc");
        assert.deepEqual(
          await pageLst.locator("#names article.card").evaluateAll((els) => els.map((e) => e.dataset.registeredName)),
          ["mine.myroot", "trade.otherroot"],
        );
        await pageLst.locator('#exploreNamesTypeFilters button[data-names-type="emoji"]').click();
        await expect(pageLst.locator("#names article.card")).toHaveCount(1);
        await expect(pageLst.locator("#names article.card").first()).toHaveAttribute("data-registered-name", "💎");
        await pageLst.locator("#exploreNamesReset").click();
        await pageLst.locator("#exploreNamesSort").selectOption("subdomains-desc");
        const topTwoBySubs = await pageLst.locator("#names article.card").evaluateAll((els) => els.slice(0, 2).map((e) => e.dataset.registeredName));
        assert.deepEqual(topTwoBySubs.sort(), ["myroot", "otherroot"]);
        await auditUiGeometry(pageLst, `${vp.name}:explore-names`);

        await pageLst.locator("#exploreTabActions").click();
        await expect(pageLst.locator("#explorePanelActions h3")).toHaveText("⚡ Activity");
        await expect(pageLst.locator("#exploreActivityCopyLink")).toBeVisible();
        await auditUiGeometry(pageLst, `${vp.name}:explore-activity`);

        // Domain window top-right ℹ️ popover shows domain type (emoji, number, word, hybrid, subdomain) + Standard/Premium tier
        for (const check of [
          { path: "/d/" + encodeURIComponent("💎"), type: /Emoji \(single emoji\)/, tier: /Premium \(1000 POA\)/ },
          { path: "/d/214", type: /Number \(3 digits\)/, tier: /Standard \(100 POA\)/ },
          { path: "/d/0x", type: /Hybrid \(word \+ number\)/, tier: /Standard \(100 POA\)/ },
          { path: "/d/" + encodeURIComponent("🚀moon"), type: /Hybrid \(word \+ emoji\)/, tier: /Standard \(100 POA\)/ },
          { path: "/d/trade.otherroot", type: /Subdomain · .*Word \(5 letters\)/, tier: /Subdomain \(parent-priced\)/ },
        ]) {
          await pageLst.goto(h.url + check.path, { waitUntil: "domcontentloaded" });
          await expect(pageLst.locator("#domainMain")).toBeVisible();
          await pageLst.locator("#help-domainSection").click();
          const infoPop = pageLst.locator("#info-domainSection");
          await expect(infoPop).toBeVisible();
          const summary = infoPop.locator("#domainInfoSummary");
          await expect(summary).toBeVisible();
          assert.equal(await infoPop.evaluate((el) => el.firstElementChild?.id), "domainInfoSummary");
          await expect(summary).toContainText(check.type);
          await expect(summary).toContainText(check.tier);
          await infoPop.locator(".info-close").click();
          await expect(infoPop).toBeHidden();
        }
        await auditUiGeometry(pageLst, `${vp.name}:domain-info-popover`);

        assert.deepEqual(lstErrors, []);
        await ctxLst.close();
      }
    } finally {
      h.payload.state.deeds = prevDeeds;
      h.payload.state.names = prevNames;
      h.payload.state.primaryNames = prevPrimary;
      h.escrowMarket = prevMarket;
      h.escrowSubnames = prevSubs;
      h.escrowCap = prevEscrowCap;
    }
  }

  // 20) Manage Domain Builder: gating/greying out, hidden ⚙️ Manage until validated or cart clears,
  //     main-page flat-joined connected search bar across 320/390/1280 viewports, clear validation, and ℹ️ details
  {
    const prevDeeds = h.payload.state.deeds;
    const prevNames = h.payload.state.names;
    const prevPrimary = h.payload.state.primaryNames;
    const prevMarket = h.escrowMarket;
    const prevEscrowCap = h.escrowCap;
    try {
      const builderOwner = "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf";
      const otherOwner = "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U";
      const mkDeed = (id, name, owner) => ({
        id, name, parentId: null, generation: 1, owner, version: 1, ownerVersion: 1,
        rights: { kind: "permanent" }, rightsHash: "f".repeat(64), records: [], metadata: [],
      });
      const dMine = mkDeed("b1".repeat(32), "builderone", builderOwner);
      const dOther = mkDeed("b2".repeat(32), "otherone", otherOwner);
      h.payload.state.deeds = { [dMine.id]: dMine, [dOther.id]: dOther };
      h.payload.state.names = {
        builderone: { name: "builderone", key: "k-b1", activeId: dMine.id, auctionId: null, generation: 1, version: 1 },
        otherone: { name: "otherone", key: "k-b2", activeId: dOther.id, auctionId: null, generation: 1, version: 1 },
      };
      h.payload.state.primaryNames = {};
      h.escrowMarket = { serverTime: Date.now(), items: [] };
      h.escrowCap = { ...(prevEscrowCap || {}), enabled: true, paused: false, held: false, subnameSales: true };

      const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const pageB = await ctxB.newPage();
      const bErrs = [];
      pageB.on("pageerror", (e) => bErrs.push(e.message));
      await pageB.route("https://**", (r) => r.abort());
      await pageB.goto(h.url);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageB.locator("#termsAgreeBtn").click();

      // (a) Before validation: ⚙️ Manage gears hidden across Search, Explore, Domain, and Owner pages
      await pageB.locator("#searchInput").fill("builderone");
      await pageB.locator("#searchBtn").click();
      await expect(pageB.locator("#searchResult .manage-domain-gear")).toHaveCount(0);
      await pageB.locator("#tabExplore").click();
      await expect(pageB.locator("#names .manage-domain-gear")).toHaveCount(0);

      // On /d/builderone before validation: #domainOwnerTools is greyed out/disabled & ⚙️ hidden
      await pageB.goto(`${h.url}/d/builderone`);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageB.locator("#domainActions .manage-domain-gear")).toHaveCount(0);
      await expect(pageB.locator("#domainOwnerTools")).toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#domainOwnerLockNotice")).toBeVisible();
      await expect(pageB.locator("#poaSellBtn")).toBeDisabled();
      await expect(pageB.locator("#poaAuctionBtn")).toBeDisabled();
      await expect(pageB.locator("#poaSubnameBtn")).toBeDisabled();
      await expect(pageB.locator("#subnamePriceInput")).toBeDisabled();

      // (b) Manage tab: label is "Manage Domain Builder", ℹ️ explains how it works, workspace & My POA Sell/Auction locked
      await pageB.locator("#domainOwnerLockNotice button").click();
      await expect(pageB.locator("#manageOwnerLabelRow label")).toHaveText("Manage Domain Builder");
      await expect(pageB.locator("#manageLookup")).toContainText("Select account");
      await pageB.locator("#help-manage-owner-field").click();
      await expect(pageB.locator("#info-manage-owner-field")).toBeVisible();
      await expect(pageB.locator("#info-manage-owner-field")).toContainText("Manage Domain Builder unlocks");
      await expect(pageB.locator("#info-manage-owner-field")).toContainText("auto-unlock once your cart clears");
      await pageB.keyboard.press("Escape");
      await expect(pageB.locator("#manageWorkspace")).toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#manageTabAll")).toBeDisabled();
      await expect(pageB.locator("#manageTabListed")).toBeDisabled();
      await expect(pageB.locator("#manageTabSubdomains")).toBeDisabled();
      await expect(pageB.locator("#escrowPayments").getByRole("button", { name: "🏷️ List my name", exact: true })).toBeDisabled();
      await expect(pageB.locator("#escrowPayments").getByRole("button", { name: "⏱️ Open my POA auction", exact: true })).toBeDisabled();

      // (c) Connected flat-join main-page-style search bar geometry across 1280px, 390px, and 320px viewports
      for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
        await pageB.setViewportSize(vp);
        const geom = await pageB.evaluate(() => {
          const inp = document.getElementById("manageOwner");
          const btn = document.getElementById("manageLookup");
          const ir = inp.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          const is = getComputedStyle(inp);
          const bs = getComputedStyle(btn);
          return {
            width: innerWidth,
            scrollW: document.documentElement.scrollWidth,
            gap: br.left - ir.right,
            dy: Math.abs(ir.top - br.top),
            dh: Math.abs(ir.height - br.height),
            inTR: is.borderTopRightRadius,
            inBR: is.borderBottomRightRadius,
            btnTL: bs.borderTopLeftRadius,
            btnBL: bs.borderBottomLeftRadius,
            btnText: btn.innerText.replace(/\s+/g, " ").trim(),
          };
        });
        assert.ok(geom.scrollW <= geom.width + 1, `No overflow at ${vp.width}px: ${JSON.stringify(geom)}`);
        assert.ok(Math.abs(geom.gap) <= 1.5, `Flat-joined seam at ${vp.width}px: ${JSON.stringify(geom)}`);
        assert.ok(geom.dy <= 1.5 && geom.dh <= 2, `Aligned same row & height at ${vp.width}px: ${JSON.stringify(geom)}`);
        assert.equal(geom.inTR, "0px", `Flat right top edge at ${vp.width}px`);
        assert.equal(geom.inBR, "0px", `Flat right bottom edge at ${vp.width}px`);
        assert.equal(geom.btnTL, "0px", `Flat left top edge at ${vp.width}px`);
        assert.equal(geom.btnBL, "0px", `Flat left bottom edge at ${vp.width}px`);
        if (vp.width < 480) assert.equal(geom.btnText, "👤 Select", `Compact mobile label at ${vp.width}px: ${JSON.stringify(geom)}`);
        else assert.equal(geom.btnText, "👤 Select account", `Full desktop label at ${vp.width}px: ${JSON.stringify(geom)}`);
      }
      await pageB.setViewportSize({ width: 1280, height: 900 });

      // (d) Clear validation messages for empty submit, private key, malformed poa1, and unregistered domain
      await pageB.locator("#manageLookup").click();
      await expect(pageB.locator("#manageOwner")).toHaveAttribute("aria-invalid", "true");
      await expect(pageB.locator("#manageOwnerFeedback")).toContainText("Enter a public poa1");
      await pageB.locator("#manageOwner").fill("a".repeat(64));
      await pageB.locator("#manageLookup").click();
      await expect(pageB.locator("#manageOwnerFeedback")).toContainText("Never paste a private key");
      await pageB.locator("#manageOwner").fill("poa1bad0OIladdress");
      await pageB.locator("#manageLookup").click();
      await expect(pageB.locator("#manageOwnerFeedback")).toContainText("0, O, I, or l");
      await pageB.locator("#manageOwner").fill("unregisteredxyz");
      await pageB.locator("#manageLookup").click();
      await expect(pageB.locator("#manageOwnerFeedback")).toContainText("not registered yet");
      await expect(pageB.locator("#manageWorkspace")).toHaveClass(/is-manage-locked/);

      // (e) Validating "builderone" unlocks #manageWorkspace, My POA Sell/Auction, /d/builderone tools & ⚙️ (while keeping /d/otherone locked!)
      await pageB.locator("#manageOwner").fill("builderone");
      await pageB.locator("#manageLookup").click();
      await expect(pageB.locator("#manageOwnerFeedback")).toBeHidden();
      await expect(pageB.locator("#manageOwner")).toHaveAttribute("data-valid", "true");
      await expect(pageB.locator("#manageWorkspace")).not.toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#manageTabAll")).toBeEnabled();
      await expect(pageB.locator("#manageTabListed")).toBeEnabled();
      await expect(pageB.locator("#manageTabSubdomains")).toBeEnabled();
      await expect(pageB.locator('#manageNames article[data-domain-name="builderone"]')).toBeVisible();
      await expect(pageB.locator("#escrowPayments").getByRole("button", { name: "🏷️ List my name", exact: true })).toBeEnabled();
      await expect(pageB.locator("#escrowPayments").getByRole("button", { name: "⏱️ Open my POA auction", exact: true })).toBeEnabled();
      await pageB.goto(`${h.url}/d/builderone`);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageB.locator("#domainOwnerTools")).not.toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#domainOwnerLockNotice")).toBeHidden();
      await expect(pageB.locator("#poaSellBtn")).toBeEnabled();
      await expect(pageB.locator("#poaAuctionBtn")).toBeEnabled();
      await expect(pageB.locator("#poaSubnameBtn")).toBeEnabled();
      await expect(pageB.locator('#domainActions button.manage-domain-gear[aria-label="Manage builderone"]')).toBeVisible();
      await pageB.goto(`${h.url}/d/otherone`);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageB.locator("#domainOwnerTools")).toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#domainOwnerLockNotice")).toContainText("Managed by another account");
      await expect(pageB.locator("#poaSellBtn")).toBeDisabled();
      await expect(pageB.locator("#domainActions .manage-domain-gear")).toHaveCount(0);

      // (f) Clearing re-locks everything; buying a domain and having the cart clear auto-unlocks management!
      await pageB.goto(`${h.url}/?tab=manage`);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageB.locator("#manageOwnerClear").click();
      await expect(pageB.locator("#manageWorkspace")).toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#manageTabAll")).toBeDisabled();
      await pageB.locator("#tabFind").click();
      await pageB.locator("#searchInput").fill("freshbuy");
      await pageB.locator("#searchBtn").click();
      await expect(pageB.locator("#cartCount")).toHaveText("1");
      // Simulate settlement of "freshbuy" to builderOwner -> cart auto-clears & management auto-unlocks!
      const dFresh = mkDeed("b3".repeat(32), "freshbuy", builderOwner);
      h.payload.state.deeds[dFresh.id] = dFresh;
      h.payload.state.names.freshbuy = { name: "freshbuy", key: "k-b3", activeId: dFresh.id, auctionId: null, generation: 1, version: 1 };
      h.payload.state.sequence += 1;
      await pageB.evaluate(async () => {
        const q = new URL(document.querySelector('script[src*="app.js"]').src).search;
        await (await import("/ui-poll.js" + q)).refreshRegistry({ force: true });
      });
      await expect(pageB.locator("#cartCount")).toHaveText("0");
      await expect(pageB.locator("#cartOwnedNotice")).toBeVisible();
      await pageB.locator("#tabEscrow").click();
      await expect(pageB.locator("#manageWorkspace")).not.toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#manageTabAll")).toBeEnabled();
      await expect(pageB.locator('#manageNames article[data-domain-name="freshbuy"]')).toBeVisible();
      await pageB.goto(`${h.url}/d/freshbuy`);
      await pageB.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageB.locator("#domainOwnerTools")).not.toHaveClass(/is-manage-locked/);
      await expect(pageB.locator("#poaSellBtn")).toBeEnabled();
      await expect(pageB.locator('#domainActions button.manage-domain-gear[aria-label="Manage freshbuy"]')).toBeVisible();

      assert.deepEqual(bErrs, []);
      await ctxB.close();
    } finally {
      h.payload.state.deeds = prevDeeds;
      h.payload.state.names = prevNames;
      h.payload.state.primaryNames = prevPrimary;
      h.escrowMarket = prevMarket;
      h.escrowCap = prevEscrowCap;
    }
  }

  // 22. Markdown + Safe MDX domain & subdomain profiles: rich rendering, anti-abuse/XSS/tracking/spoof guards,
  //     Manage live preview + "i" popovers, and mobile 1-column Grid stacking.
  {
    const prevDeeds = structuredClone(h.payload.state.deeds);
    const prevNames = structuredClone(h.payload.state.names);
    const prevPrimary = structuredClone(h.payload.state.primaryNames ?? {});
    try {
      const mdOwner = "poa12XVYtPngbDsm1igG9GPeWPXAHDFTZ1bBLuSwhjqBrQ5U";
      const rootId = "m1".repeat(32);
      const subId = "m2".repeat(32);
      const richRootBio = [
        "# PoA Builder Studio",
        "Shipping **on-chain** tools & *agents* with ~~v1~~ `v2` APIs.",
        '<Badge tone="mint">Verified</Badge> <Badge tone="gold">Founder</Badge> <Link href="https://minepoa.com">MinePoA</Link>',
        '<Callout type="tip" title="Subdomains Open">',
        "Check [sub.mdroot](/d/sub.mdroot) or [poadomains.link](https://evil.phish/fake).",
        "</Callout>",
        '<Grid cols="2">',
        '<Card title="API">Fast **JSON** endpoints</Card>',
        '<Card title="Security">Zero scripts or pixels</Card>',
        "</Grid>",
        "<Divider />",
        '<script>window.__xss=1</script><img src="https://evil.invalid/x.gif" onerror="window.__xss=2">',
        "![tracker](https://evil.invalid/pixel.gif) [bad](javascript:alert(1))",
      ].join("\n");
      const richSubBio = [
        "## Agent Subdomain",
        '<Badge tone="muted">Worker</Badge> Back to [mdroot](/d/mdroot).',
        "> Always verify receipts before retry.",
        "- Fast settlement",
        "- Safe MDX",
      ].join("\n");
      const mkProfileDeed = (id, name, parentId, description) => ({
        id, name, generation: 1, owner: mdOwner, parentId,
        rights: { kind: "permanent" }, rightsHash: "f".repeat(64),
        version: 2, ownerVersion: 1, encumbranceVersion: 1, recordsVersion: 1,
        retired: false, lock: null, records: [],
        metadata: [{
          cid: "b" + "a".repeat(58),
          document: {
            schema: "poa-domains.profile.v1", version: 1, name, rightsHash: "f".repeat(64),
            poa: mdOwner, btc: null, eth: null, image: null, description,
          },
        }],
      });
      h.payload.state.deeds[rootId] = mkProfileDeed(rootId, "mdroot", null, richRootBio);
      h.payload.state.deeds[subId] = mkProfileDeed(subId, "sub.mdroot", rootId, richSubBio);
      h.payload.state.names.mdroot = { name: "mdroot", key: "k-m1", activeId: rootId, auctionId: null, generation: 1, version: 2 };
      h.payload.state.names["sub.mdroot"] = { name: "sub.mdroot", key: "k-m2", activeId: subId, auctionId: null, generation: 1, version: 2 };
      h.payload.state.sequence += 1;

      const ctxMd = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const pageMd = await ctxMd.newPage();
      const mdErrs = [];
      const blockedExternal = [];
      pageMd.on("pageerror", (e) => mdErrs.push(e.message));
      await pageMd.route("https://**", (r) => { blockedExternal.push(r.request().url()); return r.abort(); });

      // (a) Root domain /d/mdroot renders Markdown + safe MDX & blocks XSS / tracking pixels / phishing spoofing
      await pageMd.goto(`${h.url}/d/mdroot`);
      await pageMd.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageMd.locator("#termsAgreeBtn").click();
      await expect(pageMd.locator("#domainProfile .domain-profile-bio h4")).toHaveText("PoA Builder Studio");
      await expect(pageMd.locator("#domainProfile .domain-profile-bio .md-b")).toHaveCount(2);
      await expect(pageMd.locator("#domainProfile .domain-profile-bio .md-c")).toHaveCount(1);
      await expect(pageMd.locator("#domainProfile .domain-profile-bio .md-k")).toHaveCount(2);
      await expect(pageMd.locator("#domainProfile .domain-profile-bio .md-g")).toHaveCount(1);
      await expect(pageMd.locator("#domainProfile .domain-profile-bio hr")).toHaveCount(1);
      assert.equal(await pageMd.locator("#domainProfile .domain-profile-bio script").count(), 0);
      assert.equal(await pageMd.locator("#domainProfile .domain-profile-bio img").count(), 0);
      assert.equal(await pageMd.locator('#domainProfile .domain-profile-bio a[href^="javascript:"]').count(), 0);
      assert.equal(await pageMd.evaluate(() => Boolean(window.__xss)), false);
      assert.equal(blockedExternal.filter((u) => u.includes("evil.invalid")).length, 0, "Zero tracking pixel network requests");
      const spoofLink = pageMd.locator('#domainProfile .domain-profile-bio a[href="https://evil.phish/fake"]');
      await expect(spoofLink).toContainText("poadomains.link (evil.phish)");
      await expect(spoofLink).toHaveAttribute("rel", "noopener noreferrer nofollow ugc");
      await expect(spoofLink).toHaveAttribute("target", "_blank");
      // Domain /d/ "i" info button explains Markdown + safe MDX
      await pageMd.locator('#domainSection > button.module-info').click();
      await expect(pageMd.locator('#info-domainSection')).toContainText("Markdown and safe MDX");
      await expect(pageMd.locator('#info-domainSection')).toContainText("<Callout>");
      await pageMd.locator('#domainSection > button.module-info').click();
      // Desktop 2-col Grid verified
      const deskCols = await pageMd.evaluate(() => {
        const g = document.querySelector("#domainProfile .domain-profile-bio .md-g");
        const kids = [...g.querySelectorAll(".md-k")].map((el) => el.getBoundingClientRect());
        return { sameRow: Math.abs(kids[0].top - kids[1].top) < 4, leftRight: kids[1].left > kids[0].right };
      });
      assert.ok(deskCols.sameRow && deskCols.leftRight, `Desktop Grid cols=2 side-by-side: ${JSON.stringify(deskCols)}`);
      await auditUiGeometry(pageMd, "desktop-1280:profile-mdx-root");

      // Mobile 390px: Grid stacks to 1 column with zero overflow
      await pageMd.setViewportSize({ width: 390, height: 844 });
      const mobCols = await pageMd.evaluate(() => {
        const g = document.querySelector("#domainProfile .domain-profile-bio .md-g");
        const kids = [...g.querySelectorAll(".md-k")].map((el) => el.getBoundingClientRect());
        return { stacked: kids[1].top > kids[0].bottom, scrollW: document.documentElement.scrollWidth, clientW: document.documentElement.clientWidth };
      });
      assert.ok(mobCols.stacked && mobCols.scrollW <= mobCols.clientW + 1, `Mobile Grid stacks cleanly: ${JSON.stringify(mobCols)}`);
      await auditUiGeometry(pageMd, "mobile-390:profile-mdx-root");

      // (b) Subdomain /d/sub.mdroot renders Markdown + safe MDX too
      await pageMd.setViewportSize({ width: 1280, height: 900 });
      await pageMd.goto(`${h.url}/d/sub.mdroot`);
      await pageMd.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageMd.locator("#domainProfile .domain-profile-bio h5")).toHaveText("Agent Subdomain");
      await expect(pageMd.locator("#domainProfile .domain-profile-bio .md-b")).toHaveText("Worker");
      await expect(pageMd.locator("#domainProfile .domain-profile-bio blockquote")).toContainText("Always verify receipts");
      await expect(pageMd.locator("#domainProfile .domain-profile-bio ul li")).toHaveCount(2);

      // (c) Manage tab Public profile editor: updated "i" info, 2000-char/40-line counter, live rendered preview
      await pageMd.goto(`${h.url}/?tab=manage`);
      await pageMd.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageMd.locator("#manageOwner").fill(mdOwner);
      await pageMd.locator("#manageLookup").click();
      const subCard = pageMd.locator('#manageNames article[data-domain-name="sub.mdroot"]');
      await expect(subCard).toBeVisible();
      await subCard.locator(".profile-editor summary").click();
      const descArea = subCard.locator('textarea[data-profile-field="description"]');
      await expect(descArea).toBeVisible();
      await subCard.locator('button.inline-info[aria-label*="Markdown and MDX"]').click();
      await expect(subCard.locator(".info-popover").filter({ hasText: "Markdown + safe MDX" })).toBeVisible();
      await expect(subCard.locator(".info-popover").filter({ hasText: "Anti-abuse:" })).toBeVisible();
      await descArea.fill('# Live Sub\n<Callout type="warn" title="Check">**Bold** live preview</Callout>');
      await expect(subCard.locator('[data-profile-preview="1"] h4')).toHaveText("Live Sub");
      await expect(subCard.locator('[data-profile-preview="1"] .md-c.md-cw')).toBeVisible();
      await expect(subCard.locator('[data-profile-preview="1"] strong')).toHaveText("Bold");
      await expect(subCard.locator(".profile-hint")).toContainText("/ 2000 chars · 2 / 40 lines");

      assert.deepEqual(mdErrs, []);
      await ctxMd.close();
    } finally {
      h.payload.state.deeds = prevDeeds;
      h.payload.state.names = prevNames;
      h.payload.state.primaryNames = prevPrimary;
    }
  }

  // 16) Large-scale (1,000+) COUPON subdomain autocomplete: cached O(1) index responsiveness, red Unavailable on owned subdomains,
  // gold For sale on listed subdomains, zero "🌿 Subdomain" rows, zero duplicate non-indented *.coupon flood
  {
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevSeq = h.payload.state.sequence;
    try {
      const couponOwner = "poa19CouponTreasury1111111111111111111111111111";
      const holderOwner = "poa18CouponHolder111111111111111111111111111111";
      const couponId = "c".repeat(64);
      h.payload.state.deeds[couponId] = {
        id: couponId, name: "coupon", parentId: null, generation: 1, owner: couponOwner, version: 1, ownerVersion: 1,
        rights: { kind: "permanent" }, rightsHash: "a".repeat(64), records: [], metadata: [],
      };
      h.payload.state.names.coupon = { name: "coupon", activeId: couponId, auctionId: null, generation: 1, version: 1 };
      const addCouponSub = (label, idx) => {
        const subName = `${label}.coupon`;
        const id = `cc${idx.toString(16).padStart(62, "0")}`;
        h.payload.state.deeds[id] = {
          id, name: subName, parentId: couponId, generation: 1, owner: holderOwner, version: 1, ownerVersion: 1,
          rights: { kind: "permanent" }, rightsHash: "b".repeat(64), records: [], metadata: [],
        };
        h.payload.state.names[subName] = { name: subName, activeId: id, auctionId: null, generation: 1, version: 1 };
      };
      addCouponSub("abacus", 1);
      addCouponSub("abiding", 2);
      addCouponSub("beacon", 3);
      for (let i = 4; i <= 1000; i++) addCouponSub(`sub${String(i).padStart(4, "0")}`, i);
      h.payload.state.sequence = (prevSeq || 1) + 1;

      const ctxAc = await browser.newContext({ viewport: { width: 360, height: 800 } });
      const pageAc = await ctxAc.newPage();
      const acErrs = [];
      pageAc.on("pageerror", (e) => acErrs.push(e.message));
      await pageAc.route("**/v1/escrow/market*", (r) => r.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            { id: "9".repeat(64), kind: "fixed", status: "OPEN", name: "beacon.coupon", price: "50.000000", seller: holderOwner, high: null, closes: 0 },
          ],
          serverTime: Date.now(),
        }),
      }));
      await pageAc.goto(h.url);
      await pageAc.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageAc.locator("#termsAgreeBtn").click();
      await pageAc.locator("#searchInput").fill("COUPON");
      await expect(pageAc.locator('#searchSuggestions [role="option"]').first()).toBeVisible();
      const opts = await pageAc.locator('#searchSuggestions [role="option"]').evaluateAll((els) => els.map((el) => ({
        text: el.innerText.trim(),
        cls: el.className,
        indented: el.dataset.indented === "true",
        status: el.dataset.status,
      })));
      assert.equal(opts[0].status, "taken");
      assert.match(opts[0].cls, /\bis-unavailable\b/);
      assert.match(opts[0].text, /Unavailable/);
      const beaconOpt = opts.find((o) => /beacon\.coupon/i.test(o.text));
      assert.ok(beaconOpt && beaconOpt.indented && /For sale · 50 POA/i.test(beaconOpt.text), `Listed beacon.coupon keeps For sale badge: ${JSON.stringify(beaconOpt)}`);
      const abacusOpt = opts.find((o) => /abacus\.coupon/i.test(o.text));
      assert.ok(abacusOpt && abacusOpt.indented && /\bis-unavailable\b/.test(abacusOpt.cls) && /Unavailable/.test(abacusOpt.text), `Owned abacus.coupon renders red Unavailable: ${JSON.stringify(abacusOpt)}`);
      assert.equal(opts.filter((o) => /🌿\s*Subdomain/i.test(o.text)).length, 0, "Zero green Subdomain badges");
      assert.equal(opts.filter((o) => !o.indented && /\.coupon\b/i.test(o.text)).length, 0, "Zero duplicate non-indented *.coupon flood");
      // Direct label match for unlisted owned subdomain shows red Unavailable
      await pageAc.locator("#searchInput").fill("sub0042");
      const subOpt = pageAc.locator('#searchSuggestions [role="option"]', { hasText: /sub0042\.coupon/i });
      await expect(subOpt).toBeVisible();
      await expect(subOpt).toContainText("Unavailable");
      await expect(subOpt).toHaveClass(/is-unavailable/);
      await auditUiGeometry(pageAc, "mobile-360:coupon-autocomplete-1000");
      assert.deepEqual(acErrs, []);
      await ctxAc.close();
    } finally {
      h.payload.state.deeds = prevDeeds;
      h.payload.state.names = prevNames;
      h.payload.state.sequence = prevSeq;
    }
  }

  // 17) Long domain header overflow (link right + info down -> full domain visible), 🧬 More metadata toggle,
  //     /d/<domain> auto-embed pills with avatar image or placeholder in front, and minimized domain profile updates behind 🧬 More
  {
    const prevDeeds = { ...h.payload.state.deeds };
    const prevNames = { ...h.payload.state.names };
    const prevSeq = h.payload.state.sequence;
    try {
      const uxOwn = "poa17UxPolishOwner11111111111111111111111111111";
      const longId = "f1".repeat(32);
      const embedRootId = "f2".repeat(32);
      const targetAvatarId = "f3".repeat(32);
      const targetCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHklEQVR42mNg+M/wHwgZoJhRDaMGI2oYNRhRw3AAAP6fCxG95zR4AAAAAElFTkSuQmCC", "base64");
      h.payload.state.deeds[longId] = {
        id: longId, name: "gratitude.coupon", parentId: null, generation: 1, owner: uxOwn, version: 1, ownerVersion: 1,
        rights: { kind: "permanent" }, rightsHash: "a".repeat(64), records: [], metadata: [],
      };
      h.payload.state.names["gratitude.coupon"] = { name: "gratitude.coupon", activeId: longId, auctionId: null, generation: 1, version: 1 };
      h.payload.state.deeds[targetAvatarId] = {
        id: targetAvatarId, name: "xeroemoji", parentId: null, generation: 1, owner: uxOwn, version: 2, ownerVersion: 1,
        rights: { kind: "permanent" }, rightsHash: "b".repeat(64), records: [],
        metadata: [{ cid: targetCid, document: { schema: "poa-domains.profile.v1", version: 1, name: "xeroemoji", rightsHash: "b".repeat(64), poa: uxOwn, btc: null, eth: null, description: "Xero Emoji Foundry", image: `ipfs://${targetCid}` } }],
      };
      h.payload.state.names.xeroemoji = { name: "xeroemoji", activeId: targetAvatarId, auctionId: null, generation: 1, version: 2 };
      h.payload.state.deeds[embedRootId] = {
        id: embedRootId, name: "foundry", parentId: null, generation: 1, owner: uxOwn, version: 4, ownerVersion: 1,
        rights: { kind: "permanent" }, rightsHash: "c".repeat(64), records: [],
        metadata: [
          { cid: "b" + "1".repeat(58), document: { schema: "poa-domains.profile.v1", version: 1, name: "foundry", rightsHash: "c".repeat(64), poa: uxOwn, btc: null, eth: null, description: "Old archived bio v1", image: null } },
          { cid: "b" + "2".repeat(58), document: { schema: "poa-domains.profile.v1", version: 1, name: "foundry", rightsHash: "c".repeat(64), poa: uxOwn, btc: null, eth: null, description: "Old archived bio v2", image: null } },
          { cid: targetCid, document: { schema: "poa-domains.profile.v1", version: 1, name: "foundry", rightsHash: "c".repeat(64), poa: uxOwn, btc: null, eth: null, description: "Built with /d/xeroemoji and /d/gratitude.coupon.\n\n<Callout type=\"tip\">See /d/xeroemoji</Callout>", image: `ipfs://${targetCid}` } },
        ],
      };
      h.payload.state.names.foundry = { name: "foundry", activeId: embedRootId, auctionId: null, generation: 1, version: 4 };
      h.payload.state.sequence = (prevSeq || 1) + 2;

      const ctxUx4 = await browser.newContext({ viewport: { width: 360, height: 800 } });
      const pageUx4 = await ctxUx4.newPage();
      const errsUx4 = [];
      pageUx4.on("pageerror", (e) => errsUx4.push(e.message));
      await pageUx4.route("**/v1/media/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: tinyPng }));

      // (a) Long domain header at 360px: 🔗 moves right, ℹ️ pushes slightly down, GRATITUDE.COUPON renders full length!
      await pageUx4.goto(`${h.url}/d/gratitude.coupon`);
      await pageUx4.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await pageUx4.locator("#termsAgreeBtn").click();
      await pageUx4.waitForFunction(() => document.getElementById("domainSection")?.classList.contains("is-long-title"));
      const longGeom = await pageUx4.evaluate(() => {
        const dn = document.querySelector("#domainTitle .domain-name");
        const rc = document.getElementById("domainCopyLink").getBoundingClientRect();
        const ri = document.querySelector("#domainSection > .module-info").getBoundingClientRect();
        return {
          truncated: dn.scrollWidth > dn.clientWidth + 1,
          rightAligned: Math.abs(rc.right - ri.right) <= 2.5,
          infoBelowCopy: ri.top > rc.bottom,
        };
      });
      assert.ok(!longGeom.truncated && longGeom.rightAligned && longGeom.infoBelowCopy, `Long domain header layout: ${JSON.stringify(longGeom)}`);
      await auditUiGeometry(pageUx4, "mobile-360:long-domain-header");

      // (b) /d/foundry: 🧬 More metadata toggle, /d/xeroemoji (avatar img) + /d/gratitude.coupon (G placeholder) embeds,
      //     and previous profile updates minimized behind 🧬 More until clicked!
      await pageUx4.goto(`${h.url}/d/foundry`);
      await pageUx4.waitForFunction(() => document.body.dataset.registryStatus === "ready");
      await expect(pageUx4.locator("#domainSection")).not.toHaveClass(/is-long-title/);
      await expect(pageUx4.locator("#domainProfile details.domain-more > summary")).toHaveText("🧬 More");
      const xeroEmbed = pageUx4.locator('#domainProfile .domain-profile-bio a[data-embed-domain="xeroemoji"]').first();
      await expect(xeroEmbed).toBeVisible();
      await expect(xeroEmbed.locator("img.domain-avatar-img")).toHaveAttribute("src", `/v1/media/${targetCid}`);
      await expect(xeroEmbed.locator(".domain-tile")).toHaveText(/xeroemoji/i);
      const gratEmbed = pageUx4.locator('#domainProfile .domain-profile-bio a[data-embed-domain="gratitude.coupon"]');
      await expect(gratEmbed).toBeVisible();
      await expect(gratEmbed.locator(".domain-header-avatar .domain-avatar-glyph")).toHaveText("G");
      await expect(gratEmbed.locator(".domain-tile")).toHaveText(/gratitude\.coupon/i);

      // Minimized profile updates behind 🧬 More
      const prevMore = pageUx4.locator("#domainPreviousFields details.domain-prev-more");
      await expect(prevMore).toBeVisible();
      await expect(prevMore.locator("> summary")).toHaveText("🧬 More");
      await expect(pageUx4.locator("#domainPreviousFields .domain-prev-entry").first()).toBeHidden();
      await prevMore.locator("> summary").click();
      await expect(pageUx4.locator("#domainPreviousFields .domain-prev-entry")).toHaveCount(2);
      await expect(pageUx4.locator("#domainPreviousFields")).toContainText("Old archived bio v2");
      await auditUiGeometry(pageUx4, "mobile-360:domain-embeds-min-updates");

      // Clicking embedded /d/xeroemoji navigates cleanly to /d/xeroemoji
      await xeroEmbed.click();
      await expect(pageUx4.locator("#domainTitle")).toContainText(/xeroemoji/i);

      assert.deepEqual(errsUx4, []);
      await ctxUx4.close();
    } finally {
      h.payload.state.deeds = prevDeeds;
      h.payload.state.names = prevNames;
      h.payload.state.sequence = prevSeq;
    }
  }

  // Collapsible Explore Stats + More link to GH Pages Stats, and shareable tab URLs across Listings, Explore, and Manage
  {
    const ctxShare = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ["clipboard-read", "clipboard-write"] });
    const pageShare = await ctxShare.newPage();
    const errsShare = [];
    pageShare.on("pageerror", (e) => errsShare.push(e.message));
    await pageShare.route("https://**", (r) => r.abort());

    // 1. Explore Stats starts open, shows Stats + More ↗ to GH Pages stats, minimizes cleanly and persists
    await pageShare.goto(`${h.url}/?tab=explore`);
    await pageShare.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pageShare.locator("#termsAgreeBtn").click();
    const statsToggle = pageShare.locator("#exploreStatsToggle");
    await expect(statsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(statsToggle).toContainText("Stats");
    await expect(pageShare.locator("#stats")).toBeVisible();
    const moreLink = pageShare.locator("#exploreStatsMore");
    await expect(moreLink).toHaveAttribute("href", "https://maximusmaximus.github.io/poa-domains/stats/");
    await expect(moreLink).toContainText("More");
    // Minimize stats via toggle button and confirm persistence across reload
    await statsToggle.click();
    await expect(statsToggle).toHaveAttribute("aria-expanded", "false");
    await expect(pageShare.locator("#stats")).toBeHidden();
    await pageShare.reload();
    await pageShare.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageShare.locator("#exploreStatsToggle")).toHaveAttribute("aria-expanded", "false");
    await expect(pageShare.locator("#stats")).toBeHidden();
    // Re-expand stats
    await pageShare.locator("#exploreStatsToggle").click();
    await expect(pageShare.locator("#exploreStatsToggle")).toHaveAttribute("aria-expanded", "true");
    await expect(pageShare.locator("#stats")).toBeVisible();

    // 2. Explore subtabs & standalone Leaderboard update URL and restore cleanly on Back/Forward
    await pageShare.locator("#tabLeaderboard").click();
    assert.equal(new URL(pageShare.url()).search, "?tab=leaderboard");
    await pageShare.locator("#tabExplore").click();
    await pageShare.locator("#exploreTabActions").click();
    assert.equal(new URL(pageShare.url()).search, "?tab=explore&explore=actions");
    await pageShare.goBack();
    assert.equal(new URL(pageShare.url()).search, "?tab=explore");
    await pageShare.goBack();
    assert.equal(new URL(pageShare.url()).search, "?tab=leaderboard");
    await expect(pageShare.locator("#tabLeaderboard")).toHaveAttribute("aria-selected", "true");
    // Legacy deep-link ?tab=explore&explore=leaderboard redirects cleanly to ?tab=leaderboard
    await pageShare.goto(`${h.url}/?tab=explore&explore=leaderboard`);
    await pageShare.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    assert.equal(new URL(pageShare.url()).search, "?tab=leaderboard");
    await expect(pageShare.locator("#leaderboardSection")).toBeVisible();

    // 3. Listings -> Subdomains updates URL, supports direct deep-link, and copies via #marketCopyLink
    await pageShare.locator("#tabMarket").click();
    assert.equal(new URL(pageShare.url()).search, "?tab=listings");
    await pageShare.locator("#marketTabSubdomains").click();
    assert.equal(new URL(pageShare.url()).search, "?tab=listings&listings=subdomains");
    await pageShare.locator("#marketCopyLink").click();
    const copiedSubUrl = await pageShare.evaluate(() => navigator.clipboard.readText());
    assert.equal(new URL(copiedSubUrl).search, "?tab=listings&listings=subdomains");

    // Direct load of ?tab=listings&listings=subdomains lands straight on Subdomains tab
    await pageShare.goto(`${h.url}/?tab=listings&listings=subdomains`);
    await pageShare.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageShare.locator("#marketTabSubdomains")).toHaveAttribute("aria-selected", "true");
    await expect(pageShare.locator("#marketPanelSubdomains")).toBeVisible();

    // Direct load of ?tab=manage&manage=subdomains activates Manage Sub Domains tab
    await pageShare.goto(`${h.url}/?tab=manage&manage=subdomains`);
    await pageShare.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pageShare.locator("#manageTabSubdomains")).toHaveAttribute("aria-selected", "true");
    await expect(pageShare.locator("#managePanelSubdomains")).toBeVisible();

    await auditUiGeometry(pageShare, "desktop-1280:shareable-tabs-and-stats");
    assert.deepEqual(errsShare, []);
    await ctxShare.close();
  }

  // Thin COUPON airdrop bar beneath scrolling status bar: prompt copy, /d/coupon link, and persistent × dismiss
  {
    const ctxPromo = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ["clipboard-read", "clipboard-write"] });
    const pagePromo = await ctxPromo.newPage();
    const errsPromo = [];
    pagePromo.on("pageerror", (e) => errsPromo.push(e.message));
    await pagePromo.route("https://**", (r) => r.abort());

    await pagePromo.goto(h.url);
    await pagePromo.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await pagePromo.locator("#termsAgreeBtn").click();

    const bar = pagePromo.locator("#couponPromoBar");
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("coupon has been airdropped to everyone that has mined over +1M POA!");
    const copyBtn = pagePromo.locator("#couponPromoCopyBtn");
    await expect(copyBtn).toBeVisible();
    await expect(copyBtn).toContainText("📋");
    await expect(copyBtn).toContainText("claim via agent prompt");
    const link = pagePromo.locator("#couponPromoLink");
    await expect(link).toHaveAttribute("href", "/d/coupon");

    // Positioned directly below #recentActions and above .section-navigation with 12px gaps
    const barGeom = await pagePromo.evaluate(() => {
      const tk = document.getElementById("recentActions").getBoundingClientRect();
      const pr = document.getElementById("couponPromoBar").getBoundingClientRect();
      const nv = document.querySelector(".section-navigation").getBoundingClientRect();
      return { topGap: pr.top - tk.bottom, botGap: nv.top - pr.bottom, height: pr.height };
    });
    assert.ok(Math.abs(barGeom.topGap - 12) <= 1.5 && Math.abs(barGeom.botGap - 12) <= 1.5, `Expected 12px gaps around COUPON bar, got ${JSON.stringify(barGeom)}`);
    assert.ok(barGeom.height <= 46, `Expected thin single-row bar on desktop, got height ${barGeom.height}`);

    // Clicking "claim via agent prompt" copies the full validate/claim/redeem prompt and flashes Copied!
    await copyBtn.click();
    await expect(copyBtn).toContainText("Copied!");
    const copiedPrompt = await pagePromo.evaluate(() => navigator.clipboard.readText());
    assert.match(copiedPrompt, /\/v1\/coupons\/eligibility\?address=/);
    assert.match(copiedPrompt, /redeemCoupon/);
    assert.match(copiedPrompt, /build_metadata_witness/);
    assert.match(copiedPrompt, /simulate_intent/);
    assert.match(copiedPrompt, /Never paste or reveal my private key/);

    await auditUiGeometry(pagePromo, "desktop-1280:coupon-promo-bar");

    // Clicking × closes the bar, snaps #recentActions -> .section-navigation back to 12px, and persists across reload
    await pagePromo.locator("#couponPromoDismiss").click();
    await expect(bar).toBeHidden();
    const afterCloseGap = await pagePromo.evaluate(() => {
      const tk = document.getElementById("recentActions").getBoundingClientRect();
      const nv = document.querySelector(".section-navigation").getBoundingClientRect();
      return nv.top - tk.bottom;
    });
    assert.ok(Math.abs(afterCloseGap - 12) <= 1.5, `Expected 12px gap after closing COUPON bar, got ${afterCloseGap}`);
    await pagePromo.reload();
    await pagePromo.waitForFunction(() => document.body.dataset.registryStatus === "ready");
    await expect(pagePromo.locator("#couponPromoBar")).toBeHidden();

    assert.deepEqual(errsPromo, []);
    await ctxPromo.close();
  }

  console.log("PASS Cart copy regression + full-site UI spacing & alignment audit across desktop (1280) and mobile (390)");
} finally {
  await h.close();
  await browser.close();
}
