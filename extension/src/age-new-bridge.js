const LOOPBACK_URL = (port) => `http://127.0.0.1:${port}/v1/browser/observations`;

export function buildAgeNewObservation(page, sender, observedAt = new Date(), contextSourceId = null) {
  if (!page || typeof page !== "object" ||
      !Number.isInteger(sender?.tab?.id) || sender.tab.id < 0 ||
      typeof sender.documentId !== "string" || !sender.documentId.trim() ||
      sender.documentId.length > 112)
    throw new Error("browser_document_identity_unavailable");
  if (page.conversation_ref !== undefined &&
      (typeof page.conversation_ref !== "string" ||
       !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(page.conversation_ref)))
    throw new Error("invalid_conversation_ref");
  if (!Number.isSafeInteger(page.revision) || page.revision < 1)
    throw new Error("browser_page_revision_unavailable");
  if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime()))
    throw new Error("invalid_observation_timestamp");
  let sanitizedPageUrl;
  try {
    const parsedPageUrl = new URL(page.page_url);
    if (parsedPageUrl.origin !== page.origin || parsedPageUrl.username || parsedPageUrl.password ||
        !["http:", "https:"].includes(parsedPageUrl.protocol))
      throw new Error("invalid_page_url");
    parsedPageUrl.search = "";
    parsedPageUrl.hash = "";
    sanitizedPageUrl = parsedPageUrl.toString();
  } catch {
    throw new Error("invalid_browser_page_url");
  }

  if (contextSourceId !== null &&
      (typeof contextSourceId !== "string" || !/^[a-f0-9]{32}$/.test(contextSourceId)))
    throw new Error("invalid_context_source_id");

  return {
    browser_session_id: page.session_id,
    ...(contextSourceId ? { context_source_id: contextSourceId } : {}),
    tab_id: `chrome-tab-${sender.tab.id}`,
    page_id: `chrome-document-${sender.documentId}`,
    origin: page.origin,
    page_url: sanitizedPageUrl,
    sequence: page.sequence,
    revision: page.revision,
    reason: page.reason,
    ...(page.conversation_ref ? { conversation_ref: page.conversation_ref } : {}),
    observed_at: observedAt.toISOString(),
    slots: page.slots.map((slot) => ({
      slot_ref: slot.id,
      kind: slot.kind,
      role: slot.role,
      label: slot.label,
      text: slot.text,
      sensitive: slot.text === "[REDACTED]" || slot.label === "[REDACTED]",
    })),
  };
}

export async function sendAgeNewObservation(
  page,
  sender,
  settings,
  fetchImpl = fetch,
  timeoutMs = 2500,
  contextSourceId = null,
) {
  if (settings?.age_new_enabled !== true) return null;
  if (typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_token_required");
  const payload = buildAgeNewObservation(page, sender, new Date(), contextSourceId);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(LOOPBACK_URL(settings.age_new_port), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${settings.age_new_token}`,
      },
      cache: "no-store",
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    let result;
    try { result = await response.json(); }
    catch { throw new Error("age_new_ingress_invalid_response"); }
    if (!response.ok) throw new Error(`age_new_ingress_http_${response.status}`);
    if (result?.accepted !== true) throw new Error("age_new_ingress_not_acknowledged");
    return result;
  } finally {
    clearTimeout(timeout);
  }
}


export async function sendAgeNewContextLifecycle(
  signal,
  contextSourceId,
  operationId,
  settings,
  fetchImpl = fetch,
  timeoutMs = 2500,
) {
  if (settings?.age_new_enabled !== true) return null;
  if (typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_token_required");
  if (!["started", "reset", "terminated"].includes(signal) ||
      typeof contextSourceId !== "string" || !/^[a-f0-9]{32}$/.test(contextSourceId) ||
      typeof operationId !== "string" || !/^[a-f0-9]{32}$/.test(operationId))
    throw new Error("invalid_context_lifecycle_request");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      `http://127.0.0.1:${settings.age_new_port}/v1/browser/contexts/lifecycle`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${settings.age_new_token}`,
        },
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          context_source_id: contextSourceId,
          signal,
          operation_id: operationId,
        }),
      },
    );
    let result;
    try { result = await response.json(); }
    catch { throw new Error("age_new_ingress_invalid_response"); }
    if (!response.ok) throw new Error(`age_new_ingress_http_${response.status}`);
    if (result?.accepted !== true || result?.signal !== signal)
      throw new Error("age_new_context_lifecycle_not_acknowledged");
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendAgeNewTabClosed(
  tabId,
  browserSessionId,
  settings,
  fetchImpl = fetch,
  timeoutMs = 2500,
) {
  if (settings?.age_new_enabled !== true) return null;
  if (typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_token_required");
  if (!Number.isInteger(tabId) || tabId < 0 ||
      typeof browserSessionId !== "string" || !/^[a-f0-9]{32}$/.test(browserSessionId))
    throw new Error("invalid_browser_tab_close_identity");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${settings.age_new_port}/v1/browser/tabs/closed`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${settings.age_new_token}`,
      },
      cache: "no-store",
      signal: controller.signal,
      body: JSON.stringify({
        tab_id: `chrome-tab-${tabId}`,
        browser_session_id: browserSessionId,
      }),
    });
    let result;
    try { result = await response.json(); }
    catch { throw new Error("age_new_ingress_invalid_response"); }
    if (!response.ok) throw new Error(`age_new_ingress_http_${response.status}`);
    if (result?.accepted !== true) throw new Error("age_new_ingress_not_acknowledged");
    return result;
  } finally {
    clearTimeout(timeout);
  }
}
