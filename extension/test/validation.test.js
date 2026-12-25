import test from "node:test";
import assert from "node:assert/strict";
import { validateSettings, validatePage, validateAdvice, validateFeedback, validateActionRequest } from "../src/validation.js";

const settings = { host: "127.0.0.1", port: 8765, goal: "Test", selector: "", age_new_enabled: false, age_new_port: 8766, age_new_token: "" };
const sender = { frameId: 0, tab: { id: 1 }, url: "https://example.com/form" };
const page = { origin: "https://example.com", page_url: "https://example.com/form", session_id: "0123456789abcdef0123456789abcdef", sequence: 1, revision: 1, reason: "output_change", slots: [{ id: "slot-1", kind: "input", role: "input", label: "Search", text: "query" }] };
const noAction = { type: "none", target_slot_id: null, value: null };

test("accepts valid local settings", () => assert.equal(validateSettings(settings), settings));
test("validates optional Age New bridge settings without enabling them by default", () => {
  assert.equal(validateSettings(settings).age_new_enabled, false);
  assert.throws(() => validateSettings({ ...settings, age_new_port: 0 }), /invalid_age_new_port/);
  assert.throws(() => validateSettings({ ...settings, age_new_enabled: "true" }), /invalid_age_new_enabled/);
  assert.throws(() => validateSettings({ ...settings, age_new_enabled: true }), /age_new_token_required/);
  assert.throws(() => validateSettings({ ...settings, age_new_token: "short" }), /invalid_age_new_token/);
  const token = "A".repeat(48);
  assert.equal(validateSettings({ ...settings, age_new_enabled: true, age_new_token: token }).age_new_token, token);
});
test("rejects invalid host and port", () => {
  assert.throws(() => validateSettings({ ...settings, host: "http://127.0.0.1" }), /invalid_host/);
  assert.throws(() => validateSettings({ ...settings, port: 70000 }), /invalid_port/);
  assert.throws(() => validateSettings({ ...settings, host: "example.com" }), /invalid_host/);
  assert.throws(() => validateSettings({ ...settings, host: "192.168.1.10" }), /invalid_host/);
  assert.throws(() => validateSettings({ ...settings, host: "127.0.0.2" }), /invalid_host/);
  assert.equal(validateSettings({ ...settings, host: "localhost" }).host, "localhost");
});
test("rejects subframes and cross-origin page payloads", () => {
  assert.throws(() => validatePage(page, { ...sender, frameId: 1 }), /untrusted_sender/);
  assert.throws(() => validatePage({ ...page, origin: "https://evil.test" }, sender), /origin_or_document_mismatch/);
});
test("accepts only explicit bounded conversation identity markers", () => {
  const identified = { ...page, conversation_ref: "thread-123" };
  assert.equal(validatePage(identified, sender).conversation_ref, "thread-123");
  for (const value of ["", "contains spaces", "x".repeat(129), "../unsafe"]) {
    assert.throws(() => validatePage({ ...page, conversation_ref: value }, sender), /invalid_conversation_ref/);
  }
  assert.throws(() => validatePage({ ...page, conversation_ref: 42 }, sender), /invalid_conversation_ref/);
});

test("validates optional independent page revision", () => {
  assert.equal(validatePage({ ...page, revision: 3 }, sender).revision, 3);
  assert.throws(() => validatePage({ ...page, revision: 0 }, sender), /invalid_revision/);
  assert.throws(() => validatePage({ ...page, revision: 1.5 }, sender), /invalid_revision/);
});
test("bounds page slots and text", () => {
  assert.throws(() => validatePage({ ...page, slots: Array(41).fill(page.slots[0]) }, sender), /invalid_slots/);
  assert.throws(() => validatePage({ ...page, slots: [{ ...page.slots[0], text: "x".repeat(1001) }] }, sender), /invalid_slot_text/);
});
test("account, permission, data-transfer and consent actions force high risk", () => {
  const labels = [
    "Share account", "Grant access", "Enable public access", "Approve request",
    "Download archive", "Upload file", "Transfer funds", "Pay invoice",
    "Paylaş", "İzin ver", "Etkinleştir", "Kabul et", "Dışarı aktar", "Geri yükle",
    "Abone ol", "İmzala",
  ];
  for (const label of labels) {
    const actionPage = {
      ...page,
      slots: [{ id: "slot-8", kind: "action", role: "button", label, text: label }],
    };
    const advice = validateAdvice({
      advice: "Devam et", risk: "low", advice_id: "e".repeat(32), sequence: 1,
      action: { type: "click", target_slot_id: "slot-8", value: null },
    }, actionPage);
    assert.equal(advice.risk, "high", label);
  }
  for (const label of ["Open results", "Search", "View details", "Next page"]) {
    const actionPage = {
      ...page,
      slots: [{ id: "slot-9", kind: "action", role: "button", label, text: label }],
    };
    const advice = validateAdvice({
      advice: "Aç", risk: "low", advice_id: "f".repeat(32), sequence: 1,
      action: { type: "click", target_slot_id: "slot-9", value: null },
    }, actionPage);
    assert.equal(advice.risk, "low", label);
  }
});

test("destructive action labels force high risk", () => {
  const destructivePage = {
    ...page,
    slots: [{ id: "slot-2", kind: "action", role: "button", label: "Delete account", text: "Delete" }],
  };
  const advice = validateAdvice({
    advice: "Sil", risk: "low", advice_id: "a".repeat(32), sequence: 1,
    target_slot_id: null,
    action: { type: "click", target_slot_id: "slot-2", value: null },
  }, destructivePage);
  assert.equal(advice.risk, "high");
  const resetAdvice = validateAdvice({
    advice: "Sıfırla", risk: "low", advice_id: "a".repeat(32), sequence: 1,
    target_slot_id: null,
    action: { type: "click", target_slot_id: "slot-2", value: null },
  }, { ...destructivePage, slots: [{ id: "slot-2", kind: "action", role: "button", label: "Reset form", text: "Reset" }] });
  assert.equal(resetAdvice.risk, "high");
});

test("raises risk for sensitive page fields", () => {
  const sensitive = { ...page, slots: [{ id: "slot-1", kind: "input", label: "Password", text: "[REDACTED]" }] };
  assert.equal(validateAdvice({
    advice: "Devam et", risk: "low", advice_id: "a".repeat(32), sequence: 1, action: noAction
  }, sensitive).risk, "high");
});
test("raises risk for passport, postal, and tax identity labels", () => {
  const sensitive = {
    ...page,
    slots: [{ id: "slot-1", kind: "input", label: "Passport number", text: "[REDACTED]" }]
  };
  assert.equal(validateAdvice({
    advice: "Belgeyi kontrol et", risk: "low", advice_id: "a".repeat(32), sequence: 1, action: noAction
  }, sensitive).risk, "high");
});
test("preserves only observed output slots for action-result verification", () => {
  const outputPage = {
    ...page,
    slots: [...page.slots, {
      id: "slot-2", kind: "output", role: "output", label: "Result", text: "Ready"
    }],
  };
  const valid = validateAdvice({
    advice: "Sonucu kontrol et", risk: "low", advice_id: "9".repeat(32), sequence: 1,
    expected_output_slot: "slot-2", action: noAction,
  }, outputPage);
  assert.equal(valid.expected_output_slot, "slot-2");
  assert.equal(validateAdvice({
    advice: "Devam et", risk: "low", advice_id: "8".repeat(32), sequence: 1,
    action: noAction,
  }, page).expected_output_slot, null);
  for (const invalid of ["missing", "slot-1", 42, {}]) {
    assert.throws(() => validateAdvice({
      advice: "Devam et", risk: "low", advice_id: "7".repeat(32), sequence: 1,
      expected_output_slot: invalid, action: noAction,
    }, outputPage), /invalid_expected_output_slot/);
  }
});

test("rejects malformed model advice", () => {
  assert.throws(() => validateAdvice({ advice: "", risk: "low" }, page), /invalid_model_output/);
  assert.throws(() => validateAdvice({ advice: "go", risk: "low", advice_id: "a".repeat(32), sequence: 1,
    action: { type: "fill", target_slot_id: "missing", value: "x" } }, page), /invalid_action_target/);
});

test("rejects duplicate or missing slot identities", () => {
  assert.throws(() => validatePage({ ...page, slots: [page.slots[0], page.slots[0]] }, sender), /invalid_slot/);
  assert.throws(() => validatePage({ ...page, session_id: "bad" }, sender), /invalid_session/);
});

test("rejects stale sequence, unsupported reason, and oversized aggregate payload", () => {
  assert.throws(() => validatePage({ ...page, sequence: 0 }, sender), /invalid_sequence/);
  assert.throws(() => validatePage({ ...page, reason: "execute_action" }, sender), /invalid_reason/);
  assert.throws(() => validatePage({ ...page, slots: Array.from({ length: 21 }, (_, i) =>
    ({ id: "slot-" + (i + 1), kind: "output", role: "output", label: "x".repeat(80), text: "y".repeat(900) })) }, sender),
    /page_payload_too_large/);
});

test("rejects unknown envelope fields and empty observations", () => {
  assert.throws(() => validatePage({ ...page, debug: true }, sender), /invalid_page/);
  assert.throws(() => validatePage({ ...page, slots: [] }, sender), /invalid_slots/);
  assert.throws(() => validatePage({ ...page, slots: [{ ...page.slots[0], extra: true }] }, sender), /invalid_slot/);
  assert.throws(() => validatePage({ ...page, slots: [{ ...page.slots[0], role: "submit" }] }, sender), /invalid_slot/);
});

test("accepts same-origin SPA routes when sender retains the original document URL", () => {
  const spaPage = { ...page, page_url: "https://example.com/spa-route?private_query=still-private", sequence: 2 };
  assert.equal(validatePage(spaPage, sender), spaPage);
});
test("rejects a page URL that changes origin independently of the declared origin", () => {
  assert.throws(() => validatePage({ ...page, page_url: "https://evil.test/form" }, sender), /origin_or_document_mismatch/);
});

test("validates action requests against sender origin and bounded identifiers", () => {
  const action = {
    origin: "https://example.com", session_id: "a".repeat(32), sequence: 1,
    advice_id: "b".repeat(32), action_type: "navigate", target_slot_id: "slot-1",
    confirmed: true, high_risk_confirmed: false,
  };
  assert.deepEqual(validateActionRequest(action, sender), action);
  const autonomous = { ...action, confirmed: false };
  assert.deepEqual(validateActionRequest(autonomous, sender), autonomous);
  assert.throws(() => validateActionRequest({ ...action, origin: "https://evil.test" }, sender), /action_origin_mismatch/);
  assert.throws(() => validateActionRequest(action, {
    ...sender, tab: { ...sender.tab, url: "https://evil.test/page" },
  }), /action_tab_origin_mismatch/);
  assert.throws(() => validateActionRequest({ ...action, confirmed: "yes" }, sender), /invalid_confirmation/);
  assert.throws(() => validateActionRequest({ ...action, target_slot_id: "missing" }, sender), /invalid_action_target/);
  assert.throws(() => validateActionRequest({ ...action, high_risk_confirmed: "yes" }, sender), /invalid_confirmation/);
  assert.throws(() => validateActionRequest(action, { ...sender, frameId: 1 }), /untrusted_sender/);
});

test("accepts only link targets for typed navigation and forces high risk", () => {
  const linkPage = {
    ...page,
    slots: [{ id: "slot-4", kind: "action", role: "link", label: "Open result", text: "Open result" }],
  };
  const advice = validateAdvice({
    advice: "Bağlantıyı aç", risk: "low", advice_id: "d".repeat(32), sequence: 1,
    action: { type: "navigate", target_slot_id: "slot-4", value: null },
  }, linkPage);
  assert.equal(advice.risk, "high");
  assert.equal(advice.action.type, "navigate");
  assert.throws(() => validateAdvice({
    advice: "Bağlantıyı aç", risk: "low", advice_id: "d".repeat(32), sequence: 1,
    action: { type: "navigate", target_slot_id: "slot-1", value: null },
  }, page), /invalid_click_action/);
});

test("rejects click proposals targeting submit-only controls", () => {
  const advice = {
    advice: "Tıkla", risk: "low", advice_id: "c".repeat(32), sequence: 1,
    target_slot_id: null,
    action: { type: "click", target_slot_id: "slot-3", value: null },
  };
  const submitOnlyPage = {
    ...page,
    slots: [{ id: "slot-3", kind: "action", role: "submit", label: "Submit", text: "Submit" }],
  };
  assert.throws(() => validateAdvice(advice, submitOnlyPage), /invalid_click_action/);
});

test("validates explicit feedback against sender origin and bounded identifiers", () => {
  const feedback = {
    origin: "https://example.com",
    session_id: "a".repeat(32),
    sequence: 1,
    advice_id: "b".repeat(32),
    rating: "helpful",
  };
  assert.equal(validateFeedback(feedback, sender), feedback);
  assert.throws(() => validateFeedback({ ...feedback, rating: "execute" }, sender), /invalid_feedback_rating/);
  assert.throws(() => validateFeedback({ ...feedback, origin: "https://evil.test" }, sender), /feedback_origin_mismatch/);
  assert.throws(() => validateFeedback({ ...feedback, extra: true }, sender), /invalid_feedback/);
});

test("accepts bounded optional conversation goal and rejects malformed goals", () => {
  assert.equal(validatePage({ ...page, goal: "Search for current prices" }, sender).goal,
    "Search for current prices");
  assert.throws(() => validatePage({ ...page, goal: " " }, sender), /invalid_goal/);
  assert.throws(() => validatePage({ ...page, goal: "x".repeat(6001) }, sender), /invalid_goal/);
  assert.throws(() => validatePage({ ...page, goal: 42 }, sender), /invalid_goal/);
});
