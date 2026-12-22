import { load } from "./settings.js";
import { validatePage, validateAdvice, validateFeedback, validateActionRequest } from "./validation.js";
import { SessionCoordinator } from "./session.js";
chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

chrome.action.onClicked.addListener((tab) =>
  chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] })
    .catch(() => chrome.runtime.openOptionsPage()));

const sessions = new SessionCoordinator();

function errorCode(error, fallback = "request_failed") {
  const candidates = [
    typeof error === "string" ? error : null,
    error?.code, error?.message, error?.error?.code, error?.error?.message, error?.detail,
  ];
  const value = candidates.find((item) => typeof item === "string" && item.trim());
  return (value || fallback).replace(/[\\r\\n\\t]/g, " ").slice(0, 200);
}

async function readJsonResponse(response, fallback) {
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`${fallback}_invalid_json_http_${response.status}`); }
  if (!response.ok) {
    const detail = errorCode(result?.detail ?? result?.error, fallback);
    throw new Error(`${detail}_http_${response.status}`);
  }
  return result;
}

async function stopRemote(sessionId, sequence) {
  if (!sessionId) return false;
  try {
    const settings = await load();
    const response = await fetch(`http://${settings.host}:${settings.port}/v1/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      keepalive: true,
      body: JSON.stringify({ session_id: sessionId, sequence }),
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result?.data?.stopped === true;
  } catch { return false; }
}
function invalidateTab(tabId, { stopRemoteSession = true } = {}) {
  const sessionId = sessions.sessionIdFor(tabId);
  const sequence = sessions.sequenceFor(tabId);
  sessions.remove(tabId);
  if (stopRemoteSession) void stopRemote(sessionId, sequence);
}
chrome.tabs.onRemoved.addListener(invalidateTab);
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  invalidateTab(removedTabId);
  invalidateTab(addedTabId);
});
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) invalidateTab(details.tabId);
});
// SPA history and fragment navigation keep the document/session alive, but must
// trigger a fresh observation even when the framework leaves the DOM unchanged.
function notifySpaNavigation(details) {
  if (details.frameId !== 0 || !Number.isInteger(details.tabId)) return;
  void chrome.tabs.sendMessage(details.tabId, {
    type: "spaNavigation",
    url: details.url,
  }).catch(() => {});
}
chrome.webNavigation.onHistoryStateUpdated.addListener(notifySpaNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(notifySpaNavigation);
// Full document navigations still invalidate the tab session above.

async function advise(page, signal) {
  const settings = await load();
  const { page_url, ...observation } = page;
  const response = await fetch(`http://${settings.host}:${settings.port}/v1/observe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    signal,
    body: JSON.stringify({
      ...observation,
      goal: page.goal
        ? settings.goal.slice(0, 1000) + "\n\nKonuşma geçmişi:\n" + page.goal
        : settings.goal
    }),
  });
  const result = await readJsonResponse(response, "daemon_request_failed");
  if (result.pending) return { pending: true };
  if (!result.data) throw new Error("invalid_daemon_response");
  return validateAdvice(result.data, page);
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0) return;
  if (msg?.type === "stop") {
    if (!Number.isInteger(sender.tab?.id) || typeof msg.session_id !== "string") {
      reply({ error: "invalid_stop_request" });
      return;
    }
    const sequence = Math.max(sessions.sequenceFor(sender.tab.id),
      Number.isSafeInteger(msg.sequence) && msg.sequence >= 0 ? msg.sequence : 0);
    sessions.remove(sender.tab.id, msg.session_id);
    // Keep the MV3 service worker alive until the daemon confirms cancellation.
    // Replying before this fetch completes can let the worker suspend and leave
    // an in-flight inference running after the UI claims it was stopped.
    stopRemote(msg.session_id, sequence).then((stopped) => {
      reply({ data: { stopped } });
    }, () => reply({ error: "stop_transport_failed" }));
    return true;
  }
  if (msg?.type === "config") {
    load().then((s) => reply({ data: { selector: s.selector } }),
      (e) => reply({ error: String(e.message || "settings_error").slice(0, 200) }));
    return true;
  }
  if (msg?.type === "authorizeAction") {
    let action;
    try { action = validateActionRequest(msg.action, sender); }
    catch (e) { reply({ error: String(e.message || "invalid_action").slice(0, 200) }); return; }
    (async () => {
      try {
        const settings = await load();
        const response = await fetch(`http://${settings.host}:${settings.port}/v1/authorize_action`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          body: JSON.stringify(action),
        });
        const result = await response.json();
        if (!response.ok || result?.data?.authorized !== true)
          throw new Error(result.error || "action_authorization_failed");
        reply({ data: result.data });
      } catch (e) {
        reply({ error: String(e.message || "action_authorization_error").slice(0, 200) });
      }
    })();
    return true;
  }
  if (msg?.type === "feedback") {
    let feedback;
    try { feedback = validateFeedback(msg.feedback, sender); }
    catch (e) { reply({ error: String(e.message || "invalid_feedback").slice(0, 200) }); return; }
    // Service workers are ephemeral: the in-memory SessionCoordinator may be empty
    // after suspension. The daemon validates the session, sequence, origin and
    // one-time advice ID against its authoritative session state.
    (async () => {
      try {
        const settings = await load();
        const response = await fetch(`http://${settings.host}:${settings.port}/v1/feedback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          body: JSON.stringify(feedback),
        });
        const result = await response.json();
        if (!response.ok || result?.data?.recorded !== true)
          throw new Error(result.error || "feedback_request_failed");
        reply({ data: result.data });
      } catch (e) {
        reply({ error: String(e.message || "feedback_error").slice(0, 200) });
      }
    })();
    return true;
  }
  if (msg?.type !== "advise") return;
  let page;
  try { page = validatePage(msg.page, sender); }
  catch (e) { reply({ error: String(e.message || "invalid_request").slice(0, 200) }); return; }
  const tabId = sender.tab.id;
  const lease = sessions.begin(tabId, page);
  if (!lease.accepted) { reply({ error: lease.reason }); return; }
  const { controller } = lease;
  advise(page, controller.signal).then((data) => {
    if (!sessions.isCurrent(tabId, page.session_id, page.sequence, controller)) {
      reply({ error: "superseded_observation" }); return;
    }
    reply({ data });
  }, (e) => {
    if (!sessions.isCurrent(tabId, page.session_id, page.sequence, controller)) {
      reply({ error: "superseded_observation" }); return;
    }
    const code = errorCode(e, "advice_error");
    console.warn("[age-work] advice request failed:", code);
    reply({ error: code });
  });
  return true;
});
