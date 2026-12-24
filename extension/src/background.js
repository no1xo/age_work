import { load } from "./settings.js";
import { validatePage, validateAdvice, validateFeedback, validateActionRequest } from "./validation.js";
import { SessionCoordinator } from "./session.js";
chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

async function ensureObserver(tabId, documentId) {
  if (!Number.isInteger(tabId)) throw new Error("invalid_tab_id");
  const target = { tabId, ...(typeof documentId === "string" ? { documentIds: [documentId] } : {}) };
  const [probe] = await chrome.scripting.executeScript({
    target,
    func: () => typeof window.__slotAgent === "function",
  });
  if (probe?.result === true) return "already_ready";
  await chrome.scripting.executeScript({ target, files: ["content.js"] });
  return "injected";
}

const supportsSidePanelOpened = typeof chrome.sidePanel.onOpened?.addListener === "function";

chrome.action.onClicked.addListener(async (tab) => {
  if (!Number.isInteger(tab?.id) || !Number.isInteger(tab?.windowId)) return;
  const pendingPanel = !supportsSidePanelOpened && ![...sidePanelPorts.values()].includes(tab.windowId)
    ? { windowId: tab.windowId, createdAt: Date.now() } : null;
  if (pendingPanel) pendingPanelWindowIds.push(pendingPanel);
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (typeof window.__slotAgent !== "function") return false;
        window.__slotAgent();
        return true;
      },
    });
    if (probe?.result !== true)
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch (error) {
    if (pendingPanel) {
      const index = pendingPanelWindowIds.indexOf(pendingPanel);
      if (index >= 0) pendingPanelWindowIds.splice(index, 1);
    }
    console.warn("[age-work] side panel activation failed:", errorCode(error, "side_panel_unavailable"));
  }
});

const sidePanelPorts = new Map();
const pendingPanelWindowIds = [];
const panelWindowResolvers = new Map();

function takePendingPanelWindowId() {
  const now = Date.now();
  while (pendingPanelWindowIds.length && now - pendingPanelWindowIds[0].createdAt > 10_000) {
    pendingPanelWindowIds.shift();
  }
  return pendingPanelWindowIds.shift()?.windowId ?? null;
}

function waitForPanelWindowId(port) {
  const queuedWindowId = takePendingPanelWindowId();
  if (Number.isInteger(queuedWindowId)) return Promise.resolve(queuedWindowId);
  if (!supportsSidePanelOpened) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      panelWindowResolvers.delete(port);
      resolve(null);
    }, 5_000);
    panelWindowResolvers.set(port, (windowId) => {
      clearTimeout(timeout);
      panelWindowResolvers.delete(port);
      resolve(windowId);
    });
  });
}

if (supportsSidePanelOpened) {
  chrome.sidePanel.onOpened.addListener(({ windowId }) => {
    if (!Number.isInteger(windowId)) return;
    void (async () => {
      try {
        // Side Panel ExtensionContext.windowId is -1. Correlate the open event
        // with the newly-created documentId and persist that exact association.
        const contexts = await chrome.runtime.getContexts({
          contextTypes: ["SIDE_PANEL"],
          documentUrls: [chrome.runtime.getURL("panel.html")],
        });
        const stored = await chrome.storage.session.get(null);
        const knownDocumentIds = new Set(Object.keys(stored)
          .filter((key) => key.startsWith("sidePanelWindow:"))
          .map((key) => key.slice("sidePanelWindow:".length)));
        const newContext = contexts.find((context) =>
          typeof context.documentId === "string" && !knownDocumentIds.has(context.documentId));
        if (newContext?.documentId) {
          const storageKey = `sidePanelWindow:${newContext.documentId}`;
          await chrome.storage.session.set({ [storageKey]: windowId });
          const matchingPort = [...sidePanelPorts.keys()].find((port) =>
            port.sender?.documentId === newContext.documentId);
          if (matchingPort) {
            sidePanelPorts.set(matchingPort, windowId);
            const resolvePending = panelWindowResolvers.get(matchingPort);
            if (resolvePending) resolvePending(windowId);
          }
          return;
        }
      } catch {}
      const waiting = panelWindowResolvers.entries().next().value;
      if (waiting) {
        waiting[1](windowId);
        return;
      }
      pendingPanelWindowIds.push({ windowId, createdAt: Date.now() });
    })();
  });
}
const panelCommands = new Set([
  "sidePanelPrompt", "sidePanelStop", "sidePanelConfirmAction", "sidePanelFeedback", "sidePanelReady",
]);

async function activeTabForWindow(windowId) {
  const query = Number.isInteger(windowId)
    ? { active: true, windowId }
    : { active: true, lastFocusedWindow: true };
  const [tab] = await chrome.tabs.query(query);
  return tab ?? null;
}

async function resolvePortWindowId(port) {
  const knownWindowId = sidePanelPorts.get(port);
  if (Number.isInteger(knownWindowId)) return knownWindowId;

  const documentId = port.sender?.documentId;
  const storageKey = typeof documentId === "string" ? `sidePanelWindow:${documentId}` : null;
  let isNativeSidePanel = false;
  if (storageKey && typeof chrome.runtime.getContexts === "function") {
    try {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["SIDE_PANEL"],
        documentUrls: [chrome.runtime.getURL("panel.html")],
      });
      isNativeSidePanel = contexts.some((context) => context.documentId === documentId);
    } catch {}
  }

  // A toolbar action gives the exact host window. Prefer it for native panels;
  // sender.tab can be absent or refer to a different browsing context there.
  if (isNativeSidePanel) {
    // Prefer the current open event over document-keyed storage: Chromium may
    // reuse a Side Panel document across windows, so its documentId is not a
    // reliable per-window identity.
    const openedWindowId = await waitForPanelWindowId(port);
    if (Number.isInteger(openedWindowId)) {
      sidePanelPorts.set(port, openedWindowId);
      if (storageKey) void chrome.storage.session.set({ [storageKey]: openedWindowId }).catch(() => {});
      return openedWindowId;
    }
  }

  // Preserve the panel's owning window across MV3 service-worker restarts.
  if (storageKey) {
    try {
      const storedWindowId = (await chrome.storage.session.get(storageKey))[storageKey];
      if (Number.isInteger(storedWindowId)) {
        sidePanelPorts.set(port, storedWindowId);
        return storedWindowId;
      }
    } catch {}
  }

  const senderWindowId = port.sender?.tab?.windowId;
  if (!isNativeSidePanel && Number.isInteger(senderWindowId)) {
    const pendingIndex = pendingPanelWindowIds.findIndex((entry) => entry.windowId === senderWindowId);
    if (pendingIndex >= 0) pendingPanelWindowIds.splice(pendingIndex, 1);
    sidePanelPorts.set(port, senderWindowId);
    if (storageKey) void chrome.storage.session.set({ [storageKey]: senderWindowId }).catch(() => {});
    return senderWindowId;
  }

  // Chrome 141+ reports the owning window in sidePanel.onOpened. Match that
  // event to the connecting native panel instead of relying on an action-order
  // FIFO, which can cross-wire panels when multiple windows open concurrently.
  const openedWindowId = await waitForPanelWindowId(port);
  if (Number.isInteger(openedWindowId)) {
    sidePanelPorts.set(port, openedWindowId);
    if (storageKey) void chrome.storage.session.set({ [storageKey]: openedWindowId }).catch(() => {});
    return openedWindowId;
  }

  const activeTab = await activeTabForWindow(null);
  const windowId = Number.isInteger(activeTab?.windowId) ? activeTab.windowId : null;
  sidePanelPorts.set(port, windowId);
  if (storageKey && Number.isInteger(windowId)) {
    void chrome.storage.session.set({ [storageKey]: windowId }).catch(() => {});
  }
  return windowId;
}

function sendPanelEvent(tabId, windowId, event) {
  for (const [port, panelWindowId] of sidePanelPorts) {
    if (panelWindowId !== windowId) continue;
    try { port.postMessage({ type: "agentEvent", tabId, event }); } catch {}
  }
}

async function sendPanelCommandError(tabId, command, error) {
  try {
    const tab = await chrome.tabs.get(tabId);
    for (const [port, panelWindowId] of sidePanelPorts) {
      if (panelWindowId !== tab.windowId) continue;
      try {
        port.postMessage({ type: "commandError", tabId, command, error });
      } catch {}
    }
  } catch {}
}

async function publishActiveTab(windowId, tabId = null) {
  if (!Number.isInteger(windowId)) return;
  let activeTabId = tabId;
  if (!Number.isInteger(activeTabId)) {
    const activeTab = await activeTabForWindow(windowId);
    activeTabId = Number.isInteger(activeTab?.id) ? activeTab.id : null;
  }
  for (const [port, panelWindowId] of sidePanelPorts) {
    if (panelWindowId !== windowId) continue;
    try { port.postMessage({ type: "activeTab", tabId: activeTabId, windowId, documentId: port.sender?.documentId }); } catch {}
  }
}

// Each Side Panel belongs to one browser window. Never route another window's
// active tab or agent events into this panel's page context.
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  void publishActiveTab(windowId, tabId);
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void publishActiveTab(windowId);
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "age-work-sidepanel" ||
      port.sender?.url !== chrome.runtime.getURL("panel.html")) return;
  sidePanelPorts.set(port, null);
  port.onDisconnect.addListener(() => {
    sidePanelPorts.delete(port);
    const resolvePending = panelWindowResolvers.get(port);
    if (resolvePending) resolvePending(null);
  });
  port.onMessage.addListener(async (message) => {
    if (message?.type === "getActiveTab") {
      try {
        const windowId = await resolvePortWindowId(port);
        const activeTab = await activeTabForWindow(windowId);
        port.postMessage({ type: "activeTab", tabId: Number.isInteger(activeTab?.id) ? activeTab.id : null, windowId, documentId: port.sender?.documentId });
      } catch {
        port.postMessage({ type: "activeTab", tabId: null });
      }
      return;
    }
    if (message?.type !== "panelCommand" ||
        !Number.isInteger(message.tabId) || !panelCommands.has(message.command)) return;
    const payload = { type: message.command };
    if (message.command === "sidePanelPrompt") {
      if (typeof message.text !== "string" || !message.text.trim() || message.text.length > 1000) return;
      payload.text = message.text;
    }
    if (message.command === "sidePanelConfirmAction" || message.command === "sidePanelFeedback") {
      if (!Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
          typeof message.advice_id !== "string" || !/^[a-f0-9]{32}$/.test(message.advice_id)) return;
      payload.sequence = message.sequence;
      payload.advice_id = message.advice_id;
    }
    if (message.command === "sidePanelFeedback") {
      if (!["helpful", "not_helpful"].includes(message.rating)) return;
      payload.rating = message.rating;
    }
    try {
      const windowId = await resolvePortWindowId(port);
      const activeTab = await activeTabForWindow(windowId);
      if (activeTab?.id !== message.tabId) return;
      if (message.command === "sidePanelReady") await ensureObserver(message.tabId);
      await chrome.tabs.sendMessage(message.tabId, payload);
    } catch (error) {
      try { port.postMessage({ type: "commandError", tabId: message.tabId, command: message.command,
        error: errorCode(error, "page_observer_unavailable") }); } catch {}
    }
  });
});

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
  if (details.frameId !== 0) return;
  invalidateTab(details.tabId);
  // Reattach only where the user has already granted access to this tab.
  // activeTab remains the permission boundary; no broad host access is requested.
  void ensureObserver(details.tabId, details.documentId).catch((error) => {
    void sendPanelCommandError(details.tabId, "sidePanelReady",
      errorCode(error, "page_observer_unavailable"));
  });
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
  if (msg?.type === "agentEvent") {
    if (!Number.isInteger(sender.tab?.id) || !msg.event || typeof msg.event !== "object") return;
    const kind = msg.event.kind;
    if (!["snapshot", "ready", "status", "message", "advice", "action", "approval_required", "feedback"].includes(kind)) return;
    const event = { kind };
    if (kind === "snapshot" && typeof msg.event.has_history === "boolean") {
      event.has_history = msg.event.has_history;
    } else if (kind === "message" && ["user", "assistant"].includes(msg.event.role) &&
        typeof msg.event.text === "string") {
      event.role = msg.event.role;
      event.text = msg.event.text.slice(0, 1000);
    } else if (kind === "status" && typeof msg.event.text === "string") {
      event.text = msg.event.text.slice(0, 700);
      event.invalidate = msg.event.invalidate === true;
    } else if (kind === "ready") {
      event.url = typeof msg.event.url === "string" ? msg.event.url.slice(0, 2000) : "";
    } else if (kind === "advice" && typeof msg.event.advice === "string" &&
        ["low", "medium", "high"].includes(msg.event.risk) &&
        msg.event.action && ["none", "click", "fill", "submit", "navigate"].includes(msg.event.action.type)) {
      event.advice = msg.event.advice.slice(0, 1000);
      event.risk = msg.event.risk;
      event.action = msg.event.action;
      event.sequence = Number.isSafeInteger(msg.event.sequence) ? msg.event.sequence : 0;
      event.advice_id = typeof msg.event.advice_id === "string" ? msg.event.advice_id.slice(0, 32) : "";
      if (["recorded", "failed"].includes(msg.event.feedback_state))
        event.feedback_state = msg.event.feedback_state;
    } else if (kind === "feedback" && typeof msg.event.advice_id === "string" &&
        /^[a-f0-9]{32}$/.test(msg.event.advice_id) &&
        ["recorded", "failed"].includes(msg.event.state)) {
      event.advice_id = msg.event.advice_id;
      event.state = msg.event.state;
    } else if (kind === "action" && typeof msg.event.state === "string") {
      event.state = msg.event.state.slice(0, 40);
      event.detail = typeof msg.event.detail === "string" ? msg.event.detail.slice(0, 200) : "";
    } else if (kind === "approval_required") {
      event.sequence = Number.isSafeInteger(msg.event.sequence) ? msg.event.sequence : 0;
      event.detail = typeof msg.event.detail === "string" ? msg.event.detail.slice(0, 200) : "Explicit confirmation required";
    } else return;
    sendPanelEvent(sender.tab.id, sender.tab.windowId, event);
    return;
  }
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
