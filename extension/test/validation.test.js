import test from "node:test";
import assert from "node:assert/strict";
import { validateSettings, validatePage, validateAdvice } from "../src/validation.js";

const settings = { host: "127.0.0.1", port: 8080, model: "local-model", apiKey: "", goal: "Test", selector: "" };
const sender = { frameId: 0, tab: { id: 1 }, url: "https://example.com/form" };
const page = { origin: "https://example.com", session_id: "session-1", slots: [{ id: "slot-1", kind: "input", label: "Search", text: "query" }] };

test("accepts valid local settings", () => assert.equal(validateSettings(settings), settings));
test("rejects invalid host and port", () => {
  assert.throws(() => validateSettings({ ...settings, host: "http://127.0.0.1" }), /invalid_host/);
  assert.throws(() => validateSettings({ ...settings, port: 70000 }), /invalid_port/);
});
test("rejects subframes and cross-origin page payloads", () => {
  assert.throws(() => validatePage(page, { ...sender, frameId: 1 }), /untrusted_sender/);
  assert.throws(() => validatePage({ ...page, origin: "https://evil.test" }, sender), /origin_mismatch/);
});
test("bounds page slots and text", () => {
  assert.throws(() => validatePage({ ...page, slots: Array(41).fill(page.slots[0]) }, sender), /invalid_slots/);
  assert.throws(() => validatePage({ ...page, slots: [{ ...page.slots[0], text: "x".repeat(1001) }] }, sender), /invalid_slot_text/);
});
test("raises risk for sensitive page fields", () => {
  const sensitive = { ...page, slots: [{ id: "slot-1", kind: "input", label: "Password", text: "[REDACTED]" }] };
  assert.equal(validateAdvice({ advice: "Devam et", risk: "low" }, sensitive).risk, "high");
});
test("rejects malformed model advice", () => {
  assert.throws(() => validateAdvice({ advice: "", risk: "low" }, page), /invalid_model_output/);
});

test("rejects duplicate or missing slot identities", () => {
  assert.throws(() => validatePage({ ...page, slots: [page.slots[0], page.slots[0]] }, sender), /invalid_slot/);
  assert.throws(() => validatePage({ ...page, session_id: "" }, sender), /invalid_session/);
});
