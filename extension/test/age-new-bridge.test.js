import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAgeNewObservation,
  sendAgeNewObservation,
  sendAgeNewContextLifecycle,
  sendAgeNewTabClosed,
} from "../src/age-new-bridge.js";

const page = {
  origin: "https://example.com",
  page_url: "https://example.com/chat?private_query=private#fragment-secret",
  session_id: "a".repeat(32),
  sequence: 4,
  revision: 2,
  reason: "output_change",
  conversation_ref: "thread-123",
  slots: [
    { id: "slot-1", kind: "input", role: "input", label: "[REDACTED]", text: "[REDACTED]" },
    { id: "slot-2", kind: "output", role: "output", label: "Answer", text: "Ready" },
  ],
};
const sender = { tab: { id: 7 }, documentId: "doc-uuid-1" };
const settings = {
  age_new_enabled: true,
  age_new_port: 8766,
  age_new_token: "pairing-token-" + "x".repeat(48),
};

test("maps extension page identity and redacted slots to the Age New contract", () => {
  const observation = buildAgeNewObservation(page, sender, new Date("2026-12-25T00:00:00Z"));
  assert.equal(observation.browser_session_id, page.session_id);
  assert.equal(observation.tab_id, "chrome-tab-7");
  assert.equal(observation.page_id, "chrome-document-doc-uuid-1");
  assert.equal(observation.sequence, 4);
  assert.equal(observation.revision, 2);
  assert.equal(observation.conversation_ref, "thread-123");
  assert.equal(observation.observed_at, "2026-12-25T00:00:00.000Z");
  assert.equal(observation.page_url, "https://example.com/chat");
  assert.equal(JSON.stringify(observation).includes("private_query"), false);
  assert.equal(JSON.stringify(observation).includes("fragment-secret"), false);
  assert.equal(observation.slots[0].sensitive, true);
  assert.equal(observation.slots[1].sensitive, false);
  assert.equal(Object.hasOwn(observation, "goal"), false);
});

test("fails closed when the browser document identity or revision is missing", () => {
  assert.throws(() => buildAgeNewObservation(page, { tab: { id: 7 } }), /document_identity_unavailable/);
  assert.throws(() => buildAgeNewObservation({ ...page, revision: 0 }, sender), /page_revision_unavailable/);
  assert.throws(() => buildAgeNewObservation({ ...page, conversation_ref: "bad id" }, sender), /invalid_conversation_ref/);
});

test("sends only the typed observation to the authenticated loopback endpoint", async () => {
  let captured;
  const result = await sendAgeNewObservation(page, sender, settings, async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return { ok: true, status: 202, json: async () => ({ accepted: true, sequence: 4 }) };
  });
  assert.equal(result.accepted, true);
  assert.equal(captured.url, "http://127.0.0.1:8766/v1/browser/observations");
  assert.equal(captured.options.headers.Authorization, "Bearer " + settings.age_new_token);
  assert.equal(captured.body.page_id, "chrome-document-doc-uuid-1");
  assert.equal(captured.body.conversation_ref, "thread-123");
  assert.equal(Object.hasOwn(captured.body, "goal"), false);
  assert.equal(Object.hasOwn(captured.body, "session_id"), false);
});

test("does not contact Age New while the optional bridge is disabled", async () => {
  let called = false;
  const result = await sendAgeNewObservation(page, sender, { age_new_enabled: false }, async () => {
    called = true;
  });
  assert.equal(result, null);
  assert.equal(called, false);
});

test("rejects non-acknowledged and unsuccessful ingress responses", async () => {
  await assert.rejects(
    sendAgeNewObservation(page, sender, settings, async () => ({
      ok: true, status: 202, json: async () => ({ accepted: false }),
    })),
    /age_new_ingress_not_acknowledged/,
  );
  await assert.rejects(
    sendAgeNewObservation(page, sender, settings, async () => ({
      ok: false, status: 403, json: async () => ({ error: "forbidden" }),
    })),
    /age_new_ingress_http_403/,
  );
});

test("attaches only a validated user-controlled Context source handle to observations", () => {
  const observation = buildAgeNewObservation(
    page, sender, new Date("2026-12-25T00:00:00Z"), "f".repeat(32),
  );
  assert.equal(observation.context_source_id, "f".repeat(32));
  assert.throws(
    () => buildAgeNewObservation(page, sender, new Date(), "invalid"),
    /invalid_context_source_id/,
  );
});

test("sends idempotent user-controlled Context lifecycle commands to Age New", async () => {
  let captured;
  const result = await sendAgeNewContextLifecycle(
    "started", "a".repeat(32), "b".repeat(32), settings,
    async (url, options) => {
      captured = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true, status: 202,
        json: async () => ({ accepted: true, signal: "started", context_id: "ctx-1" }),
      };
    },
  );
  assert.equal(result.context_id, "ctx-1");
  assert.equal(captured.url, "http://127.0.0.1:8766/v1/browser/contexts/lifecycle");
  assert.equal(captured.options.headers.Authorization, "Bearer " + settings.age_new_token);
  assert.deepEqual(captured.body, {
    context_source_id: "a".repeat(32),
    signal: "started",
    operation_id: "b".repeat(32),
  });
});

test("rejects invalid Context lifecycle commands and unacknowledged responses", async () => {
  await assert.rejects(
    sendAgeNewContextLifecycle("begin", "a".repeat(32), "b".repeat(32), settings),
    /invalid_context_lifecycle_request/,
  );
  await assert.rejects(
    sendAgeNewContextLifecycle("reset", "a".repeat(32), "b".repeat(32), settings,
      async () => ({
        ok: true, status: 202,
        json: async () => ({ accepted: true, signal: "started" }),
      })),
    /age_new_context_lifecycle_not_acknowledged/,
  );
});

test("sends an authenticated tab-close event with only tab and browser-session identity", async () => {
  let captured;
  const result = await sendAgeNewTabClosed(7, "a".repeat(32), settings, async (url, options) => {
    captured = { url, options, body: JSON.parse(options.body) };
    return { ok: true, status: 202, json: async () => ({ accepted: true, suspended_agents: "2" }) };
  });
  assert.equal(result.suspended_agents, "2");
  assert.equal(captured.url, "http://127.0.0.1:8766/v1/browser/tabs/closed");
  assert.equal(captured.options.headers.Authorization, "Bearer " + settings.age_new_token);
  assert.deepEqual(captured.body, {
    tab_id: "chrome-tab-7",
    browser_session_id: "a".repeat(32),
  });
});

test("does not send tab-close events when the optional bridge is disabled", async () => {
  let called = false;
  const result = await sendAgeNewTabClosed(7, "a".repeat(32), { age_new_enabled: false }, async () => {
    called = true;
  });
  assert.equal(result, null);
  assert.equal(called, false);
});

test("rejects invalid tab-close identity and non-acknowledged responses", async () => {
  await assert.rejects(
    sendAgeNewTabClosed(7, "invalid", settings, async () => {}),
    /invalid_browser_tab_close_identity/,
  );
  await assert.rejects(
    sendAgeNewTabClosed(7, "a".repeat(32), settings, async () => ({
      ok: false, status: 409, json: async () => ({ error: "stale_tab_close" }),
    })),
    /age_new_ingress_http_409/,
  );
});
