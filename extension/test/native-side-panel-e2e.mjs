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
  await browser.waitForTarget(
    (target) => target.type() === "service_worker" &&
      target.url() === `chrome-extension://${extension.id}/background.js`,
    { timeout: 15_000 },
  );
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
    return { url: tab?.url ?? "", id: tab?.id ?? null };
  });
  assert.ok(Number.isInteger(activeTab.id), "native_panel_active_tab_missing");
  assert.equal(activeTab.url, fixtureUrl, "native_panel_did_not_bind_to_user_tab");
  assert.match(await panel.$eval("#scopeText", (element) => element.textContent), /127\.0\.0\.1/);

  console.log("Native Chrome Side Panel E2E passed: toolbar action, native panel target, activeTab grant, Port readiness and active page binding.");
} finally {
  if (browser) await browser.close().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
}
