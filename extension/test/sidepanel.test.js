import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../static/panel.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../static/panel.css", import.meta.url), "utf8");
const js = readFileSync(new URL("../src/panel.js", import.meta.url), "utf8");
const background = readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
const content = readFileSync(new URL("../static/content.js", import.meta.url), "utf8");

test("Side Panel exposes the P0 chat, status, stop, settings and approval surfaces", () => {
  for (const id of ["connection", "scopeText", "transcript", "statusText", "stop", "composer", "message", "send", "settings", "contextState", "contextStart", "contextReset", "contextEnd", "contextRetry", "contextHelp"])
    assert.match(html, new RegExp('id="' + id + '"'));
  assert.match(html, /role="log"/);
  assert.match(css, /\.approval/);
});

test("Side Panel uses a named runtime Port and routes only allow-listed commands", () => {
  assert.match(js, /chrome\.runtime\.connect\(\{ name: "age-work-sidepanel" \}\)/);
  assert.match(js, /port\.onDisconnect\.addListener/);
  assert.match(js, /window\.setTimeout\(connectPort/);
  assert.match(background, /chrome\.runtime\.onConnect\.addListener/);
  assert.match(background, /sidePanelPrompt.*sidePanelStop.*sidePanelConfirmAction.*sidePanelReady/s);
  assert.match(background, /sidePanelContextStatus.*sidePanelContextStart.*sidePanelContextReset.*sidePanelContextEnd.*sidePanelContextRetry.*sidePanelContextJoin/s);
  assert.match(js, /contextLifecycleStatus/);
  assert.match(js, /contextLifecycleError/);
  assert.match(js, /contextCommandInFlight/);
  assert.match(js, /sendContextCommand/);
  assert.match(js, /sidePanelContextJoin/);
  assert.match(background, /attached_tabs\.includes\(sender\.tab\?\.id\)/);
  assert.match(background, /explicit_user_action|sidePanelContextStart/);
  assert.match(background, /sendAgeNewContextLifecycle/);
  assert.match(background, /message\.sequence.*message\.advice_id/s);
  assert.match(background, /"snapshot"/);
  assert.match(content, /has_history: chatHistory\.length > 0/);
  assert.match(js, /event\.has_history/);
  assert.match(content, /message\.sequence !== currentAdviceEvent\.sequence/);
});

test("content script forwards agent events and accepts bounded Side Panel commands", () => {
  assert.match(content, /type: "agentEvent"/);
  assert.match(content, /invalidate: true/);
  assert.match(js, /event\.invalidate/);
  assert.match(content, /sidePanelPrompt/);
  assert.match(content, /sidePanelStop/);
  assert.match(content, /sidePanelConfirmAction/);
  assert.match(content, /sidePanelFeedback/);
  assert.match(js, /feedback-controls/);
  assert.match(background, /sidePanelFeedback/);
  assert.match(content, /age-work-test-widget/);
  assert.match(content, /display:none/);
  assert.match(content, /restoredHistory/);
});


test("observer injection is idempotent and navigation reattaches only within granted tab access", () => {
  assert.match(background, /async function ensureObserver\(tabId, documentId\)/);
  assert.match(background, /func: \(\) => typeof window\.__slotAgent === "function"/);
  assert.match(background, /ensureObserver\(message\.tabId\)/);
  assert.match(background, /ensureObserver\(details\.tabId, details\.documentId\)/);
  assert.match(background, /no broad host access is requested/);
  assert.match(content, /if \(window\.__slotAgent\) return/);
  assert.match(js, /Sayfa gözlemcisi doğrulanıyor/);
  assert.match(js, /Bu sekmede uzantı simgesine tıklayarak erişim izni ver/);
  assert.match(background, /sidePanelPorts = new Map\(\)/);
  assert.match(background, /pendingPanelWindowIds\.push\(pendingPanel\)/);
  assert.match(background, /takePendingPanelWindowId\(\)/);
  assert.match(background, /chrome\.sidePanel\.onOpened\.addListener/);
  assert.match(background, /waitForPanelWindowId\(port, panelInstanceId\)/);
  assert.match(background, /sidePanelWindow:\$\{panelInstanceId\}/);
  assert.match(background, /message\.panelInstanceId/);
  assert.match(background, /message\.extensionTabWindowId/);
  assert.match(background, /port\.sender\?\.tab\?\.windowId === extensionTabWindowId/);
  assert.match(js, /chrome\.tabs\.getCurrent\(\)/);
  assert.doesNotMatch(background, /port\.sender\?\.documentId/);
  assert.match(js, /const panelInstanceId = crypto\.randomUUID\(\)/);
  assert.match(js, /dataset\.panelInstanceId = panelInstanceId/);
  assert.match(js, /crypto\.randomUUID\(\)/);
  assert.match(js, /panelInstanceId/);
  assert.match(background, /chrome\.tabs\.onActivated\.addListener/);
  assert.match(background, /chrome\.windows\.onFocusChanged\.addListener/);
  assert.match(background, /activeTabForWindow\(windowId\)/);
  assert.match(background, /sendPanelEvent\(sender\.tab\.id, sender\.tab\.windowId, event\)/);
  assert.match(background, /async function sendPanelCommandError\(tabId, command, error\)/);
  assert.match(background, /chrome\.storage\.session\.get/);
  assert.match(background, /chrome\.storage\.session\.set/);
  assert.match(background, /panelWindowId !== tab\.windowId/);
  assert.doesNotMatch(js, /chrome\.windows\.onFocusChanged/);
  assert.doesNotMatch(js, /chrome\.tabs\.onActivated/);
});
