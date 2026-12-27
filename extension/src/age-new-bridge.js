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

const SAFE_COMMAND_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_PAGE_ID = /^chrome-document-[A-Za-z0-9._:-]{1,112}$/;

export async function sendAgeNewCommandPoll(
  observation,
  contextSourceId,
  settings,
  fetchImpl = fetch,
  timeoutMs = 12000,
) {
  if (settings?.age_new_enabled !== true) return null;
  if (typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_token_required");
  if (
    !observation || typeof observation !== "object" ||
    typeof observation.tab_id !== "string" || !/^chrome-tab-[0-9]{1,12}$/.test(observation.tab_id) ||
    typeof observation.browser_session_id !== "string" ||
      !/^[a-f0-9]{32}$/.test(observation.browser_session_id) ||
    typeof observation.page_id !== "string" || !SAFE_PAGE_ID.test(observation.page_id) ||
    !Number.isSafeInteger(observation.sequence) || observation.sequence < 1 ||
    !Number.isSafeInteger(observation.revision) || observation.revision < 1 ||
    typeof observation.snapshot_hash !== "string" || !/^[a-f0-9]{64}$/.test(observation.snapshot_hash) ||
    typeof observation.event_id !== "string" || !SAFE_COMMAND_ID.test(observation.event_id) ||
    typeof contextSourceId !== "string" || !/^[a-f0-9]{32}$/.test(contextSourceId) ||
    !Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 20000
  ) throw new Error("invalid_age_new_command_poll_scope");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      \`http://127.0.0.1:\${settings.age_new_port}/v1/browser/commands/poll\`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": \`Bearer \${settings.age_new_token}\`,
        },
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify({
          tab_id: observation.tab_id,
          browser_session_id: observation.browser_session_id,
          page_id: observation.page_id,
          sequence: observation.sequence,
          revision: observation.revision,
          snapshot_hash: observation.snapshot_hash,
          observation_event_id: observation.event_id,
          context_source_id: contextSourceId,
          wait_seconds: Math.min(10, Math.max(0, (timeoutMs - 1000) / 1000)),
        }),
      },
    );
    let result;
    try { result = await response.json(); }
    catch { throw new Error("age_new_command_poll_invalid_response"); }
    if (!response.ok) throw new Error(\`age_new_command_poll_http_\${response.status}\`);
    if (!result || !Object.hasOwn(result, "command") ||
        (result.command !== null && typeof result.command !== "object"))
      throw new Error("age_new_command_poll_invalid_response");
    return result.command;
  } finally {
    clearTimeout(timeout);
  }
}

export async function sendAgeNewCommandResult(
  commandResult,
  settings,
  fetchImpl = fetch,
  timeoutMs = 2500,
) {
  if (settings?.age_new_enabled !== true) return null;
  if (typeof settings.age_new_token !== "string" || settings.age_new_token.length < 32)
    throw new Error("age_new_token_required");
  const required = ["operation_id", "action_id", "tab_id", "browser_session_id", "page_id", "dispatch_state"];
  if (!commandResult || typeof commandResult !== "object" ||
      required.some((key) => typeof commandResult[key] !== "string") ||
      !SAFE_COMMAND_ID.test(commandResult.operation_id) ||
      !SAFE_COMMAND_ID.test(commandResult.action_id) ||
      !/^chrome-tab-[0-9]{1,12}$/.test(commandResult.tab_id) ||
      !/^[a-f0-9]{32}$/.test(commandResult.browser_session_id) ||
      !SAFE_PAGE_ID.test(commandResult.page_id) ||
      !["succeeded", "not_dispatched", "outcome_unknown"].includes(commandResult.dispatch_state) ||
      (commandResult.observation_event_id !== undefined &&
        (typeof commandResult.observation_event_id !== "string" ||
         !SAFE_COMMAND_ID.test(commandResult.observation_event_id))) ||
      (commandResult.error_code !== undefined &&
        (typeof commandResult.error_code !== "string" ||
         !/^[a-z][a-z0-9_]{0,63}$/.test(commandResult.error_code))) ||
      (commandResult.dispatch_state === "succeeded" &&
        typeof commandResult.observation_event_id !== "string") ||
      (commandResult.dispatch_state === "not_dispatched" &&
        commandResult.observation_event_id !== undefined) ||
      !Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 20000)
    throw new Error("invalid_age_new_command_result");

  const payload = {
    operation_id: commandResult.operation_id,
    action_id: commandResult.action_id,
    tab_id: commandResult.tab_id,
    browser_session_id: commandResult.browser_session_id,
    page_id: commandResult.page_id,
    dispatch_state: commandResult.dispatch_state,
    ...(commandResult.observation_event_id
      ? { observation_event_id: commandResult.observation_event_id } : {}),
    ...(commandResult.error_code ? { error_code: commandResult.error_code } : {}),
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      \`http://127.0.0.1:\${settings.age_new_port}/v1/browser/commands/results\`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": \`Bearer \${settings.age_new_token}\`,
        },
        cache: "no-store",
        signal: controller.signal,
        body: JSON.stringify(payload),
      },
    );
    let result;
    try { result = await response.json(); }
    catch { throw new Error("age_new_command_result_invalid_response"); }
    if (!response.ok) throw new Error(\`age_new_command_result_http_\${response.status}\`);
    if (result?.accepted !== true ||
        result.operation_id !== payload.operation_id ||
        result.state !== payload.dispatch_state)
      throw new Error("age_new_command_result_not_acknowledged");
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

