import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { chromium } from "playwright";
import puppeteer from "puppeteer-core";

const extensionDir = path.resolve(import.meta.dirname, "../dist");
const server = createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end("<!doctype html><title>Native Side Panel Fixture</title><main>fixture</main>");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
const fixtureUrl = `http://127.0.0.1:${address.port}/`;

let browser;
try {
  browser = await puppeteer.launch({
    executablePath: chromium.executablePath(),
    headless: false,
    enableExtensions: [extensionDir],
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  console.log("native-side-panel: browser launched");
  const extensions = await browser.extensions();
  const extension = [...extensions.values()].find((item) => item.name === "Age_work");
  assert.ok(extension, "age_work_extension_not_loaded");
  console.log("native-side-panel: extension loaded", extension.id);
  const serviceWorkerTarget = await browser.waitForTarget(
    (target) => target.type() === "service_worker" &&
      target.url() === `chrome-extension://${extension.id}/background.js`,
    { timeout: 15_000 },
  );
  const worker = await serviceWorkerTarget.worker();
  await worker.evaluate(() => {
    if (chrome.sidePanel.onOpened?.addListener) {
      chrome.sidePanel.onOpened.addListener(({ windowId }) => {
        void chrome.storage.session.get("testPanelOpenedEvents").then((result) => {
          const events = Array.isArray(result.testPanelOpenedEvents) ? result.testPanelOpenedEvents : [];
          return chrome.storage.session.set({ testPanelOpenedEvents: [...events, windowId] });
        });
      });
    }
  });
  // Wait for the MV3 module service worker to finish registering its action listener.
  await new Promise((resolve) => setTimeout(resolve, 500));

  const page = await browser.newPage();
  await page.goto(fixtureUrl);
  console.log("native-side-panel: fixture page ready");
  const panelUrl = `chrome-extension://${extension.id}/panel.html`;
  const panelTargetPromise = browser.waitForTarget(
    (target) => target.url() === panelUrl,
    { timeout: 30_000 },
  );

  // Puppeteer 26.3 uses Chrome's Extensions.triggerAction CDP command, which
  // emulates the toolbar action gesture instead of opening panel.html as a tab.
  console.log("native-side-panel: triggering toolbar action");
  await extension.triggerAction(page);
  console.log("native-side-panel: toolbar action returned");
  const panelTarget = await panelTargetPromise.catch((error) => {
    console.log("native-side-panel: targets after action",
      browser.targets().map((target) => ({ type: target.type(), url: target.url() })));
    throw error;
  });
  console.log("native-side-panel: panel target created");
  const panel = await panelTarget.asPage();
  assert.ok(panel, "native_side_panel_target_not_a_page");

  await panel.waitForSelector("#connection", { timeout: 10_000 });
  console.log("native-side-panel: panel document ready");
  await panel.waitForFunction(
    () => document.querySelector("#connection")?.dataset.state === "ready",
    { timeout: 10_000 },
  );
  const activeTab = await panel.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return { url: tab?.url ?? "", id: tab?.id ?? null, windowId: tab?.windowId ?? null };
  });
  assert.ok(Number.isInteger(activeTab.id), "native_panel_active_tab_missing");
  assert.equal(activeTab.url, fixtureUrl, "native_panel_did_not_bind_to_user_tab");
  assert.match(await panel.$eval("#scopeText", (element) => element.textContent), /127\.0\.0\.1/);
  assert.ok(Number.isInteger(activeTab.windowId), "native_panel_host_window_missing");
  console.log("native-side-panel: first panel binding", {
    activeTab,
    scope: await panel.$eval("#scopeText", (element) => ({
      tabId: element.dataset.tabId,
      windowId: element.dataset.windowId,
      documentId: element.dataset.documentId,
    })),
  });
  const nativeCurrentTab = await panel.evaluate(() => chrome.tabs.getCurrent());
  assert.equal(nativeCurrentTab, undefined, "native_side_panel_must_not_be_treated_as_extension_tab");
  const panelInstanceA = await panel.evaluate(() =>
    window.name.startsWith("age-work-panel:") ? window.name.slice("age-work-panel:".length) : "");
  assert.match(panelInstanceA, /^[0-9a-f-]{36}$/i, "first_panel_instance_identity_missing");
  console.log("native-side-panel: first panel target", {
    targetType: panelTarget.type(),
    targetUrl: panelTarget.url(),
    instanceId: panelInstanceA,
    windowName: await panel.evaluate(() => window.name),
  });

  // Open a second real browser window and a second native Side Panel instance.
  const windowBUrl = `${fixtureUrl}?window=b`;
  const windowB = await worker.evaluate(async (url) =>
    chrome.windows.create({ url, focused: true }), windowBUrl);
  assert.ok(Number.isInteger(windowB.id), "second_browser_window_missing");
  const pageBTarget = await browser.waitForTarget(
    (target) => target.type() === "page" && target.url() === windowBUrl,
    { timeout: 10_000 },
  );
  const pageB = await pageBTarget.asPage();
  const panelBTargetPromise = browser.waitForTarget(
    (target) => target.url() === panelUrl && target !== panelTarget,
    { timeout: 30_000 },
  );
  await extension.triggerAction(pageB);
  const panelBTarget = await panelBTargetPromise;
  const panelB = await panelBTarget.asPage();
  await panelB.waitForSelector("#connection", { timeout: 10_000 });
  await panelB.waitForFunction(
    () => document.querySelector("#connection")?.dataset.state === "ready",
    { timeout: 10_000 },
  );
  const panelInstanceB = await panelB.evaluate(() =>
    window.name.startsWith("age-work-panel:") ? window.name.slice("age-work-panel:".length) : "");
  assert.match(panelInstanceB, /^[0-9a-f-]{36}$/i, "second_panel_instance_identity_missing");
  console.log("native-side-panel: second panel target", {
    targetType: panelBTarget.type(),
    targetUrl: panelBTarget.url(),
    instanceId: panelInstanceB,
    windowName: await panelB.evaluate(() => window.name),
    targetIds: browser.targets().filter((target) => target.url() === panelUrl)
      .map((target) => ({ type: target.type(), url: target.url() })),
  });
  assert.notEqual(panelBTarget, panelTarget, "native_side_panel_targets_not_distinct");
  assert.notEqual(panelInstanceB, panelInstanceA, "native_panels_shared_instance_identity");
  const panelWindowDiagnostics = await panelB.evaluate(async () => {
    const current = await chrome.windows.getCurrent();
    const focused = await chrome.windows.getLastFocused();
    const active = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] });
    return {
      currentWindowId: current.id,
      lastFocusedWindowId: focused.id,
      activeTabId: active[0]?.id ?? null,
      contexts: contexts.map(({ documentId, windowId, tabId, documentUrl }) =>
        ({ documentId, windowId, tabId, documentUrl })),
    };
  });
  console.log("native-side-panel: second panel binding", {
    scope: await panelB.$eval("#scopeText", (element) => ({
      tabId: element.dataset.tabId,
      windowId: element.dataset.windowId,
      documentId: element.dataset.documentId,
    })),
  });
  console.log("native-side-panel: window diagnostics", panelWindowDiagnostics);
  const openedEventDiagnostics = await worker.evaluate(async () => ({
    supported: Boolean(chrome.sidePanel.onOpened?.addListener),
    events: (await chrome.storage.session.get("testPanelOpenedEvents")).testPanelOpenedEvents ?? [],
    storedPanelWindows: await chrome.storage.session.get(null),
  }));
  console.log("native-side-panel: opened event diagnostics", openedEventDiagnostics);
  const activeTabB = await worker.evaluate(async (windowId) => {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    return { id: tab?.id ?? null, windowId: tab?.windowId ?? null };
  }, windowB.id);
  assert.ok(Number.isInteger(activeTabB.id), "second_window_active_tab_missing");
  assert.notEqual(activeTabB.windowId, activeTab.windowId, "native_panel_windows_not_distinct");
  const storedPanelWindows = await worker.evaluate(async (ids) =>
    chrome.storage.session.get(ids.map((id) => `sidePanelWindow:${id}`)),
    [panelInstanceA, panelInstanceB],
  );
  assert.equal(storedPanelWindows[`sidePanelWindow:${panelInstanceA}`], activeTab.windowId,
    "first_panel_instance_window_mapping_incorrect");
  assert.equal(storedPanelWindows[`sidePanelWindow:${panelInstanceB}`], windowB.id,
    "second_panel_instance_window_mapping_incorrect");
  await panelB.waitForFunction(
    (windowId) => document.querySelector("#scopeText")?.dataset.windowId === String(windowId),
    { timeout: 10_000 },
    windowB.id,
  ).catch(async (error) => {
    console.log("native-side-panel: second panel routing mismatch", {
      panel: await panelB.$eval("#scopeText", (element) => ({
        tabId: element.dataset.tabId, windowId: element.dataset.windowId,
      })),
      expectedWindowId: windowB.id,
      activeTabB,
    });
    throw error;
  });
  await panelB.waitForFunction(
    (tabId) => document.querySelector("#scopeText")?.dataset.tabId === String(tabId),
    { timeout: 10_000 },
    activeTabB.id,
  );
  assert.equal(await panel.$eval("#scopeText", (element) => element.dataset.tabId),
    String(activeTab.id), "first_native_panel_context_leaked_from_second_window");
  assert.equal(await panel.$eval("#scopeText", (element) => element.dataset.windowId),
    String(activeTab.windowId), "first_native_panel_window_identity_lost");

  // Activate a new tab in window B. Only panel B may receive the update.
  const tabB2 = await worker.evaluate(async ({ windowId, url }) =>
    chrome.tabs.create({ windowId, url, active: true }), {
    windowId: windowB.id,
    url: `${fixtureUrl}?window=b2`,
  });
  await panelB.waitForFunction(
    (tabId) => document.querySelector("#scopeText")?.dataset.tabId === String(tabId),
    { timeout: 10_000 },
    tabB2.id,
  );
  assert.equal(await panel.$eval("#scopeText", (element) => element.dataset.tabId),
    String(activeTab.id), "first_native_panel_received_second_window_tab_event");
  assert.equal(await panel.$eval("#scopeText", (element) => element.dataset.windowId),
    String(activeTab.windowId), "first_native_panel_window_identity_lost_after_tab_switch");

  // Activate a new tab in window A. Only panel A may receive this update.
  const tabA2 = await worker.evaluate(async ({ windowId, url }) =>
    chrome.tabs.create({ windowId, url, active: true }), {
    windowId: activeTab.windowId,
    url: `${fixtureUrl}?window=a2`,
  });
  await panel.waitForFunction(
    (tabId) => document.querySelector("#scopeText")?.dataset.tabId === String(tabId),
    { timeout: 10_000 },
    tabA2.id,
  );
  assert.equal(await panelB.$eval("#scopeText", (element) => element.dataset.tabId),
    String(tabB2.id), "second_native_panel_received_first_window_tab_event");
  assert.equal(await panelB.$eval("#scopeText", (element) => element.dataset.windowId),
    String(windowB.id), "second_native_panel_window_identity_lost_after_tab_switch");

  console.log("Native Chrome Side Panel E2E passed: toolbar action, two native panel instances, per-window active-tab isolation, Port readiness and page binding.");
} finally {
  if (browser) await browser.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
}
