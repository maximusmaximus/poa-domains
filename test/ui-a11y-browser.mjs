// Public GET-only loopback fixtures. No financial actions, keys, signatures or upstream I/O.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium, firefox, webkit, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { uiHarness } from "./fixtures/ui-harness.mjs";
import {
  startBuiltSite,
  createSyntheticBaselineResponder,
  installIsolatedTransportGuard,
} from "./emoji-format-product-adapter.mjs";
const report = { scans: [], keyboard: [], writes: [], upstreamRequests: [] };
const save = () => {
  mkdirSync("test-results", { recursive: true });
  writeFileSync(
    "test-results/a11y-results.json",
    JSON.stringify(report, null, 2) + "\n",
  );
};
async function scan(page, label) {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((x) =>
    ["serious", "critical"].includes(x.impact),
  );
  report.scans.push({
    label,
    serious: serious.length,
    violations: results.violations.map((x) => ({
      id: x.id,
      impact: x.impact,
      nodes: x.nodes.map((n) => ({
        target: n.target,
        summary: n.failureSummary,
      })),
    })),
    incomplete: results.incomplete.map((x) => x.id),
  });
  save();
  if(label.startsWith("explorer"))assert.equal(results.violations.some(v=>v.id==="heading-order"),false,label+" heading hierarchy");
  assert.deepEqual(
    serious.map((x) => ({
      id: x.id,
      nodes: x.nodes.map((n) => ({
        target: n.target,
        summary: n.failureSummary,
      })),
    })),
    [],
    label,
  );
}
async function tabTo(page, id, direction = "Tab") {
  for (let i = 0; i < 160; i++) {
    if (await page.evaluate((id) => document.activeElement?.id === id, id))
      return;
    await page.keyboard.press(direction);
  }
  console.error("Keyboard reachability", await page.evaluate(()=>({active:document.activeElement?.outerHTML,tabs:[...document.querySelectorAll(".section-tab")].map(n=>({id:n.id,index:n.tabIndex,selected:n.getAttribute("aria-selected")})),inert:[...document.querySelectorAll("[inert]")].map(n=>n.id)})));
  throw Error("Not keyboard reachable: " + id);
}
const h = await uiHarness();
let browser;
async function setup(page, { scanGateLabel = "", keyboardOnly = false } = {}) {
  await page.route("https://**", (r) => {
    report.upstreamRequests.push(r.request().url());
    return r.abort();
  });
  await page.addInitScript(() => {
    window.__a11yCopied = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text) => window.__a11yCopied.push(text) },
    });
  });
  await page.goto(h.url);
  await page.waitForFunction(
    () => document.body.dataset.registryStatus === "ready",
  );
  if (await page.locator("#termsAgreeBtn").isVisible()) {
    if (scanGateLabel) await scan(page, scanGateLabel);
    if (keyboardOnly) {
      await expect(page.locator("#termsAgreeBtn")).toBeFocused();
      await page.keyboard.press("Enter");
    } else {
      await page.locator("#termsAgreeBtn").click();
    }
  }
}
try {
  browser = await chromium.launch();
  for (const width of [390, 1440]) {
    const context = await browser.newContext({
        viewport: { width, height: 900 },
      }),
      page = await context.newPage();
    await setup(page, { scanGateLabel: `explorer ${width} terms-gate` });
    // Public enabled/unpaused escrow UI, no signed account request and no financial button activation.
    await page.route("**/v1/escrow/**", async (r) => {
      assert.equal(r.request().method(), "GET");
      const path = new URL(r.request().url()).pathname;
      await r.fulfill({
        json: path.endsWith("/capabilities")
          ? {
              enabled: true,
              paused: false,
              held: false,
              address: "poa1jHQCeVa5Px8zUovaVytLin8eL1yw3RPStW1sAtCpiRf",
              limits: {
                perTransaction: "250000.000000",
                daily: "1000000.000000",
              },
              serverTime: Date.now(),
            }
          : { items: [] },
      });
    });
    await page.reload();
    await page.waitForFunction(
      () => document.body.dataset.registryStatus === "ready",
    );
    for (const id of [
      "tabFind",
      "tabAuctions",
      "tabMarket",
      "tabExplore",
      "tabEscrow",
    ]) {
      await page.locator("#" + id).click();
      await scan(page, `explorer ${width} ${id}`);
      assert.equal(
        await page.locator("#homeMain > [role=tabpanel]:visible").count(),
        1,
      );
    }
    await page.locator("#advancedLink").click();
    await expect(page.locator("#handoffSection")).toBeVisible();
    await expect(page.locator("#advancedLink")).toHaveAttribute("aria-current", "page");
    assert.equal(await page.locator('.section-tab[tabindex="0"]').count(), 1);
    await scan(page, `explorer ${width} advancedLink`);
    await page.locator("#tabFind").click();
    await page.locator("#searchInput").fill("a11yalpha");
    await page.locator("#searchInput").press("Enter");
    await expect(page.locator("#searchResultStatus")).toContainText(
      "a11yalpha",
    );
    await page.locator("#addToCartBtn").click();
    await expect(page.locator("#copyCartPrompt")).toBeEnabled();
    await page.locator("#advancedLink").click();
    await page.locator("#floatingCartBtn").click();
    await scan(page, `cart dialog ${width}`);
    await page.keyboard.press("Escape");
    await page.locator("#tabFind").click();
    // Motion is controlled by interaction, not refresh/play buttons. Focus stops it; gentle motion resumes off focus even with OS reduced motion.
    assert.equal(await page.locator("#ideasPause,#ideasShuffle").count(),0);
    const row=page.locator('#ideasStrip .ideas-row').first();await row.focus();
    await expect(row).toHaveAttribute('data-motion','paused');
    const before=await row.evaluate(n=>n.scrollLeft);await page.waitForTimeout(100);
    assert.equal(await row.evaluate(n=>n.scrollLeft),before);
    await page.emulateMedia({reducedMotion:'reduce'});await page.locator('#searchInput').focus();await page.mouse.move(0,0);
    await expect(row).toHaveAttribute('data-motion','running',{timeout:4000});
    await page.emulateMedia({reducedMotion:'no-preference'});await expect(row).toHaveAttribute('data-motion','running',{timeout:4000});
    await context.close();
  }
  await browser.close();
  browser = null;
  for (const [name, kind] of Object.entries({ chromium, firefox, webkit }).filter(([n])=>!process.env.UI_IDEAS_BROWSER||process.env.UI_IDEAS_BROWSER===n)) {
    browser = await kind.launch();
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
    });
    await setup(page, { keyboardOnly: true });
    // No .focus(), click() or mouse operations in this search → add → copy journey.
    await tabTo(page, "searchInput");
    await page.keyboard.type("keyboardalpha");
    await page.keyboard.press("Enter");
    await tabTo(page, "addToCartBtn");
    await page.keyboard.press("Enter");
    await expect(page.locator("#copyCartPrompt")).toBeEnabled();
    await tabTo(page, "copyCartPrompt");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => window.__a11yCopied.length), 1);
    assert.match(
      await page.evaluate(() => window.__a11yCopied[0]),
      /poa-domains.agent-cart.v2/,
    );
    // The shortcut does not cover the visible inline cart. Select another panel by keyboard.
    await tabTo(page, "tabFind", "Shift+Tab");
    await page.keyboard.press("End");
    await expect(page.locator("#escrowSection")).toBeVisible();
    await tabTo(page, "floatingCartBtn");
    await page.keyboard.press("Enter");
    await expect(page.locator("#floatingCartClose")).toBeFocused();
    await expect(page.locator("#floatingCartClearTop")).toBeEnabled();
    await expect(page.locator("#floatingCartCloseBottom")).toBeEnabled();
    await expect(page.locator("#homeMain")).toHaveAttribute("inert", "");
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#floatingCartCloseBottom")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("#floatingCartClose")).toBeFocused();
    for (let i = 0; i < 16; i++) {
      await page.keyboard.press("Tab");
      assert.ok(
        await page.evaluate(() =>
          document
            .getElementById("floatingCartPanel")
            .contains(document.activeElement),
        ),
      );
    }
    await page.locator("#floatingCartList button").first().focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#floatingCartClose")).toBeFocused();
    await expect(page.locator("#copyCheckoutBtn")).toBeDisabled();
    await expect(page.locator("#floatingCartClearTop")).toBeDisabled();
    await expect(page.locator("#floatingCartNotice")).toBeVisible();
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#floatingCartCloseBottom")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator("#floatingCartClose")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#floatingCartBtn")).toBeHidden();
    await expect(page.locator("#tabEscrow")).toBeFocused();
    assert.equal(await page.locator("#homeMain").getAttribute("inert"), null);
    // Component setup may focus a tab: actual selection uses only APG keyboard keys.
    await page.locator("#tabFind").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#tabAuctions")).toBeFocused();
    await expect(page.locator("#auctionsSection")).toBeVisible();
    await page.keyboard.press("End");
    await expect(page.locator("#tabEscrow")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#tabFind")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(page.locator("#tabEscrow")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(page.locator("#tabFind")).toBeFocused();
    assert.equal(await page.locator('.section-tab[tabindex="0"]').count(), 1);
    await page.locator("#advancedLink").focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#handoffSection")).toBeVisible();
    await expect(page.locator("#handoffSection")).toBeFocused();
    assert.equal(await page.locator('.section-tab[tabindex="0"]').count(), 1);
    await page.locator("#tabFind").click();
    await page.locator("#tabAuctions").click();
    await page.locator("#auctionTabCurrent").focus();
    await page.keyboard.press("End");
    await expect(page.locator("#auctionTabPast")).toBeFocused();
    await expect(page.locator("#auctions")).toHaveAttribute(
      "aria-labelledby",
      "auctionTabPast",
    );
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#auctionTabCurrent")).toBeFocused();
    assert.equal(await page.locator('.auction-tab[tabindex="0"]').count(), 1);
    // Real detail handler, return focus to opener, and a stable fallback if a poll removed it.
    await page.locator("#tabFind").click();
    await page.locator("#searchBtn").focus();
    await page.evaluate(async () => {
      const q = new URL(document.querySelector('script[src*="app.js"]').src)
        .search;
      const { openDetail } = await import("/ui-render.js" + q);
      openDetail({ label: "Read-only history", kind: "event" });
    });
    await expect(page.locator("#detailClose")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#searchBtn")).toBeFocused();
    await page.evaluate(async () => {
      const q = new URL(document.querySelector('script[src*="app.js"]').src)
        .search;
      const { openDetail } = await import("/ui-render.js" + q);
      const b = document.createElement("button");
      b.id = "temporary-opener";
      document.body.append(b);
      b.focus();
      openDetail({ label: "Read-only history", kind: "event" });
      b.remove();
    });
    await page.keyboard.press("Escape");
    await expect(page.locator("#tabFind")).toBeFocused();
    report.keyboard.push({
      browser: name,
      searchAddCopy: "keyboard-only",
      tabKeys: "wrap/Home/End/roving/panel relationship",
      cart: "forward/backward trap/Escape/restore/inert cleanup",
      detail: "Escape/opener return/removed-opener fallback",
    });
    save();
    await browser.close();
    browser = null;
  }
  const site = await startBuiltSite();
  try {
    browser = await chromium.launch();
    for (const width of [390, 1440]) {
      const context = await browser.newContext({
          viewport: { width, height: 900 },
        }),
        synthetic = createSyntheticBaselineResponder();
      const transport = await installIsolatedTransportGuard(
          context,
          site,
          synthetic,
        ),
        page = await context.newPage();
      await page.goto(site.url);
      await expect(page.locator("#refresh")).toBeEnabled();
      await expect(page.locator("#refreshAnnouncement")).toContainText(
        "Live PoA network reading",
      );
      await scan(page, `Pages ${width}`);
      assert.equal(
        await page
          .locator("#status[role],#error[role],#network-status[role]")
          .count(),
        0,
      );
      assert.equal(await page.locator("[role=status]").count(), 1);
      await page.keyboard.press("Tab");
      await expect(page.locator(".skip-link")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("#pagesMain")).toBeFocused();
      assert.equal(
        await page.locator(".hero-cta [aria-hidden=true]").count(),
        1,
      );
      await page.locator("#refresh").click();
      await expect(page.locator("#refresh")).toBeEnabled();
      await page.goto(site.url + "registry/");
      await expect(page.locator("#directoryTitle")).toBeVisible();
      await expect(page.locator("#directoryStatus")).not.toContainText("Loading");
      await scan(page, `Pages Registry ${width}`);
      await page.locator("#viewHoldersBtn").click();
      await expect(page.locator("#viewHoldersBtn")).toHaveAttribute("aria-selected", "true");
      await transport.settle();
      assert.deepEqual(transport.blocked, []);
      assert.ok(
        transport.observations.every(
          (x) => x.method === "GET" && !x.hasBody && !x.hasCredentials,
        ),
      );
      await context.close();
    }
    await browser.close();
    browser = null;
  } finally {
    await site.close();
  }
  assert.deepEqual(h.writes, []);
  assert.deepEqual(report.upstreamRequests, []);
  report.result =
    "PASS: zero serious/critical axe violations; all keyboard, motion, live-region and GET-only guards pass";
  save();
  console.log(
    report.result,
    JSON.stringify({
      scans: report.scans.length,
      keyboards: report.keyboard.length,
    }),
  );
} finally {
  await browser?.close();
  await h.close();
  save();
}
