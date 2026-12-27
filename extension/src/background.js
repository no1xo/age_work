import { load } from "./settings.js";
import { validatePage, validateAdvice, validateFeedback, validateActionRequest } from "./validation.js";
import { SessionCoordinator } from "./session.js";
import { sendAgeNewObservation, sendAgeNewTabClosed, sendAgeNewContextLifecycle } from "./age-new-bridge.js";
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
    // Clicking the icon grants activeTab access; it must never stop a running observer.
    await ensureObserver(tab.id);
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

const sidePanelInstanceIds = new Map();

async function persistPanelWindowId(panelInstanceId, windowId) {
  if (typeof panelInstanceId !== "string" || !Number.isInteger(windowId)) return;
  try {
    await chrome.storage.session.set({ [`sidePanelWindow:${panelInstanceId}`]: windowId });
  } catch {}
}

function waitForPanelWindowId(port, panelInstanceId) {
  const queuedWindowId = takePendingPanelWindowId();
  if (Number.isInteger(queuedWindowId)) {
    return persistPanelWindowId(panelInstanceId, queuedWindowId).then(() => queuedWindowId);
  }
  if (!supportsSidePanelOpened) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      panelWindowResolvers.delete(port);
      resolve(null);
    }, 5_000);
    panelWindowResolvers.set(port, (windowId) => {
      clearTimeout(timeout);
      panelWindowResolvers.delete(port);
      void persistPanelWindowId(panelInstanceId, windowId).then(() => resolve(windowId));
    });
  });
}

if (supportsSidePanelOpened) {
  chrome.sidePanel.onOpened.addListener(({ windowId }) => {
    if (!Number.isInteger(windowId)) return;
    // onOpened is authoritative. Native Side Panel Port.sender does not
    // reliably expose documentId, and getContexts() cannot map a context to
    // its Port. Pair the event with the oldest unresolved panel handshake.
    const waiting = panelWindowResolvers.entries().next().value;
    if (waiting) {
      waiting[1](windowId);
      return;
    }
    pendingPanelWindowIds.push({ windowId, createdAt: Date.now() });
  });
}
const panelCommands = new Set([
  "sidePanelPrompt", "sidePanelStop", "sidePanelConfirmAction", "sidePanelFeedback", "sidePanelReady",
  "sidePanelContextStatus", "sidePanelContextStart", "sidePanelContextReset",
  "sidePanelContextEnd", "sidePanelContextRetry", "sidePanelContextJoin",
]);

async function activeTabForWindow(windowId) {
  const query = Number.isInteger(windowId)
    ? { active: true, windowId }
    : { active: true, lastFocusedWindow: true };
  const [tab] = await chrome.tabs.query(query);
  return tab ?? null;
}

async function resolvePortWindowId(port, panelInstanceId = sidePanelInstanceIds.get(port)) {
  const knownWindowId = sidePanelPorts.get(port);
  if (Number.isInteger(knownWindowId)) return knownWindowId;
  if (typeof panelInstanceId !== "string" || !/^[0-9a-f-]{36}$/i.test(panelInstanceId))
    return null;

  // sessionStorage keeps this identity stable across reloads and MV3 worker
  // restarts, while remaining isolated between native panel documents.
  const storageKey = `sidePanelWindow:${panelInstanceId}`;
  try {
    const storedWindowId = (await chrome.storage.session.get(storageKey))[storageKey];
    if (Number.isInteger(storedWindowId)) {
      sidePanelPorts.set(port, storedWindowId);
      return storedWindowId;
    }
  } catch {}

  const openedWindowId = await waitForPanelWindowId(port, panelInstanceId);
  if (Number.isInteger(openedWindowId)) sidePanelPorts.set(port, openedWindowId);
  return openedWindowId;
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
    try { port.postMessage({ type: "activeTab", tabId: activeTabId, windowId }); } catch {}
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
    sidePanelInstanceIds.delete(port);
    const resolvePending = panelWindowResolvers.get(port);
    if (resolvePending) resolvePending(null);
  });
  port.onMessage.addListener(async (message) => {
    if (message?.type === "getActiveTab") {
      try {
        const panelInstanceId = message.panelInstanceId;
        if (typeof panelInstanceId === "string") sidePanelInstanceIds.set(port, panelInstanceId);
        // A panel.html page opened in a normal extension tab is used by the
        // browser E2E harness and can identify its own tab explicitly. Native
        // Side Panels are not tabs (tabs.getCurrent() is undefined there), so
        // they must use the authoritative sidePanel.onOpened handshake.
        const extensionTabWindowId = message.extensionTabWindowId;
        const isExtensionTab = Number.isInteger(extensionTabWindowId) &&
          port.sender?.tab?.windowId === extensionTabWindowId;
        const windowId = isExtensionTab
          ? extensionTabWindowId
          : await resolvePortWindowId(port, panelInstanceId);
        if (!Number.isInteger(windowId)) throw new Error("side_panel_window_unresolved");
        if (isExtensionTab) {
          sidePanelPorts.set(port, windowId);
          await persistPanelWindowId(panelInstanceId, windowId);
        }
        const activeTab = await activeTabForWindow(windowId);
        port.postMessage({ type: "activeTab", tabId: Number.isInteger(activeTab?.id) ? activeTab.id : null, windowId });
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
      if (!Number.isInteger(windowId)) throw new Error("side_panel_window_unresolved");
      const activeTab = await activeTabForWindow(windowId);
      if (activeTab?.id !== message.tabId) return;
      if (message.command === "sidePanelContextStatus") {
        port.postMessage({
          type: "contextLifecycleStatus", tabId: message.tabId,
          status: await getAgeNewContextStatus(message.tabId),
        });
        return;
      }
      if ([
        "sidePanelContextStart", "sidePanelContextReset",
        "sidePanelContextEnd", "sidePanelContextRetry", "sidePanelContextJoin",
      ].includes(message.command)) {
        try {
          const status = await enqueueAgeNewContextLifecycle(message.command, message.tabId);
          port.postMessage({ type: "contextLifecycleStatus", tabId: message.tabId, status });
        } catch (error) {
          port.postMessage({
            type: "contextLifecycleError", tabId: message.tabId,
            error: errorCode(error, "context_lifecycle_failed"),
            status: await getAgeNewContextStatus(message.tabId),
          });
        }
        return;
      }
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
  return (value || fallback).replace(/[\r\n\t]/g, " ").slice(0, 200);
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
const ageNewSessionStorageKey = (tabId) => `ageNewBrowserSession:${tabId}`;
const ageNewObservationDeliveries = new Map();

function enqueueAgeNewObservation(tabId, send) {
  const previous = ageNewObservationDeliveries.get(tabId) || Promise.resolve();
  const delivery = previous.catch(() => {}).then(send);
  ageNewObservationDeliveries.set(tabId, delivery);
  return delivery.finally(() => {
    if (ageNewObservationDeliveries.get(tabId) === delivery)
      ageNewObservationDeliveries.delete(tabId);
  });
}
const ageNewContextStorageKey = "ageNewContextLifecycle";
const ageNewBrowserInstanceKey = "ageNewBrowserInstanceId";

function randomContextHandle() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function getAgeNewBrowserInstanceId() {
  const stored = await chrome.storage.session.get(ageNewBrowserInstanceKey);
  const existing = stored?.[ageNewBrowserInstanceKey];
  if (typeof existing === "string" && /^[a-f0-9]{32}$/.test(existing)) return existing;
  const created = randomContextHandle();
  await chrome.storage.session.set({ [ageNewBrowserInstanceKey]: created });
  return created;
}

function ageNewContextStatus(record, tabId, browserInstanceId) {
  if (!record) return { state: "unknown", pending_signal: null };
  if (record.pending) return { state: "pending", pending_signal: record.pending.signal };
  if (record.active !== true) return { state: "unknown", pending_signal: null };
  return {
    state: record.browser_instance_id === browserInstanceId &&
      Array.isArray(record.attached_tabs) && record.attached_tabs.includes(tabId)
      ? "active" : "unlinked",
    pending_signal: null,
  };
}

async function getAgeNewContextStatus(tabId) {
  const [stored, settings, browserInstanceId] = await Promise.all([
    chrome.storage.local.get(ageNewContextStorageKey),
    load(),
    getAgeNewBrowserInstanceId(),
  ]);
  return {
    ...ageNewContextStatus(
      stored?.[ageNewContextStorageKey] || null, tabId, browserInstanceId,
    ),
    available: settings.age_new_enabled === true &&
      typeof settings.age_new_token === "string" && settings.age_new_token.length >= 32,
  };
}

let ageNewContextLifecycleQueue = Promise.resolve();

function enqueueAgeNewContextLifecycle(command, tabId) {
  const operation = ageNewContextLifecycleQueue.then(
    () => updateAgeNewContextLifecycle(command, tabId),
  );
  ageNewContextLifecycleQueue = operation.catch(() => {});
  return operation;
}

async function updateAgeNewContextLifecycle(command, tabId) {
  const settings = await load();
  if (settings.age_new_enabled !== true ||
      typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_context_bridge_not_configured");
  if (!Number.isInteger(tabId) || tabId < 0)
    throw new Error("invalid_context_tab_id");

  const browserInstanceId = await getAgeNewBrowserInstanceId();
  const stored = await chrome.storage.local.get(ageNewContextStorageKey);
  let record = stored?.[ageNewContextStorageKey] || null;
  if (command === "sidePanelContextRetry") {
    if (!record?.pending) throw new Error("no_pending_context_lifecycle_operation");
  } else if (command === "sidePanelContextJoin") {
    if (record?.pending) throw new Error("context_lifecycle_pending_retry_first");
    if (record?.active !== true) throw new Error("no_active_context_to_join");
    const attachedTabs = record.browser_instance_id === browserInstanceId &&
      Array.isArray(record.attached_tabs) ? record.attached_tabs : [];
    if (!attachedTabs.includes(tabId) || record.browser_instance_id !== browserInstanceId) {
      record = {
        ...record, browser_instance_id: browserInstanceId,
        attached_tabs: [...attachedTabs.filter((id) => id !== tabId), tabId],
      };
      await chrome.storage.local.set({ [ageNewContextStorageKey]: record });
    }
    return getAgeNewContextStatus(tabId);
  } else {
    if (record?.pending) throw new Error("context_lifecycle_pending_retry_first");
    if (command === "sidePanelContextStart") {
      if (record?.active === true)
        throw new Error(record.attached_tabs?.includes(tabId)
          ? "context_already_active" : "join_active_context_instead");
      record = {
        source_id: randomContextHandle(),
        active: false,
        browser_instance_id: browserInstanceId,
        attached_tabs: [tabId],
        pending: { signal: "started", operation_id: randomContextHandle() },
      };
    } else {
      if (record?.active !== true || record.browser_instance_id !== browserInstanceId ||
          !Array.isArray(record.attached_tabs) || !record.attached_tabs.includes(tabId))
        throw new Error("context_not_active_for_tab");
      record = {
        ...record,
        pending: {
          signal: command === "sidePanelContextReset" ? "reset" : "terminated",
          operation_id: randomContextHandle(),
        },
      };
    }
    await chrome.storage.local.set({ [ageNewContextStorageKey]: record });
  }

  const pending = record.pending;
  await sendAgeNewContextLifecycle(
    pending.signal, record.source_id, pending.operation_id, settings,
  );
  if (pending.signal === "terminated") {
    await chrome.storage.local.remove(ageNewContextStorageKey);
    return getAgeNewContextStatus(tabId);
  }
  const active = {
    source_id: record.source_id,
    active: true,
    browser_instance_id: record.browser_instance_id,
    attached_tabs: record.attached_tabs,
    pending: null,
  };
  await chrome.storage.local.set({ [ageNewContextStorageKey]: active });
  return getAgeNewContextStatus(tabId);
}

async function detachAgeNewTabContext(tabId) {
  try {
    const browserInstanceId = await getAgeNewBrowserInstanceId();
    const stored = await chrome.storage.local.get(ageNewContextStorageKey);
    const record = stored?.[ageNewContextStorageKey];
    if (record?.active !== true || record.browser_instance_id !== browserInstanceId ||
        !Array.isArray(record.attached_tabs) || !record.attached_tabs.includes(tabId)) return;
    await chrome.storage.local.set({
      [ageNewContextStorageKey]: {
        ...record,
        attached_tabs: record.attached_tabs.filter((id) => id !== tabId),
      },
    });
  } catch {}
}

async function notifyAgeNewTabClosed(tabId) {
  // A close must follow every observation already accepted for this tab.
  // The session identity is persisted only after durable-ingress acknowledgement.
  const pendingDelivery = ageNewObservationDeliveries.get(tabId);
  if (pendingDelivery) await pendingDelivery.catch(() => {});
  const key = ageNewSessionStorageKey(tabId);
  try {
    const settings = await load();
    if (settings.age_new_enabled !== true) return;
    const stored = await chrome.storage.session.get(key);
    const browserSessionId = stored?.[key];
    if (typeof browserSessionId !== "string" || !/^[a-f0-9]{32}$/.test(browserSessionId))
      return;
    await sendAgeNewTabClosed(tabId, browserSessionId, settings);
  } catch (error) {
    console.warn("[age-work] Age New tab-close bridge unavailable:",
      errorCode(error, "age_new_tab_close_failed"));
  } finally {
    try { await chrome.storage.session.remove(key); } catch {}
    await detachAgeNewTabContext(tabId);
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  invalidateTab(tabId);
  return notifyAgeNewTabClosed(tabId);
});
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  invalidateTab(removedTabId);
  invalidateTab(addedTabId);
  void detachAgeNewTabContext(removedTabId);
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

async function advise(page, signal, sender) {
  const settings = await load();
  const ageNewDelivery = settings.age_new_enabled
    ? (() => {
        const tabId = sender.tab?.id;
        const deliver = async () => {
          const contextRecord = (
            await chrome.storage.local.get(ageNewContextStorageKey)
          )?.[ageNewContextStorageKey];
          const browserInstanceId = await getAgeNewBrowserInstanceId();
          const contextSourceId = contextRecord?.active === true &&
            contextRecord.browser_instance_id === browserInstanceId &&
            Array.isArray(contextRecord.attached_tabs) &&
            contextRecord.attached_tabs.includes(sender.tab?.id)
            ? contextRecord.source_id : null;
          const result = await sendAgeNewObservation(
            page, sender, settings, fetch, 2500, contextSourceId,
          );
          if (Number.isInteger(tabId) &&
              typeof page.session_id === "string" &&
              /^[a-f0-9]{32}$/.test(page.session_id)) {
            await chrome.storage.session.set({
              [ageNewSessionStorageKey(tabId)]: page.session_id,
            });
          }
          return result;
        };
        return Number.isInteger(tabId)
          ? enqueueAgeNewObservation(tabId, deliver)
          : deliver();
      })().catch((error) => {
        console.warn("[age-work] Age New observation bridge unavailable:",
          errorCode(error, "age_new_bridge_failed"));
        return null;
      })
    : Promise.resolve(null);
  const { page_url, revision, conversation_ref, ...observation } = page;
  try {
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
  } finally {
    await ageNewDelivery;
  }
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
  advise(page, controller.signal, sender).then((data) => {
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
