import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const background = read("../src/background.js");
const content = read("../static/content.js");

test("errorCode keeps letters and only strips control whitespace", () => {
  const source = background.match(/function errorCode[\s\S]*?\n}\n/)[0];
  const errorCode = new Function(`${source}; return errorCode;`)();
  assert.equal(errorCode("daemon_request_failed"), "daemon_request_failed");
  assert.equal(errorCode("a\nb\tc"), "a b c");
});

test("slot labels collapse real whitespace", () => {
  assert.ok(content.includes('.replace(/\\s+/g, " ").trim().slice(0, 80)'));
  assert.ok(!content.includes("/\\\\s+/g"));
});

test("toolbar action never stops a running observer", () => {
  const handler = background.slice(background.indexOf("chrome.action.onClicked"),
    background.indexOf("const sidePanelPorts"));
  assert.match(handler, /ensureObserver\(tab\.id\)/);
  assert.doesNotMatch(handler, /window\.__slotAgent\(\)/);
});
