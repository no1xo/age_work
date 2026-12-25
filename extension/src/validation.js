const LOOPBACK_HOST = (host) => host === "localhost" || host === "127.0.0.1";

export function validateSettings(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("invalid_settings");
  if (typeof s.host !== "string" || !LOOPBACK_HOST(s.host)) throw new Error("invalid_host");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("invalid_port");
  for (const [key, max] of [["goal", 1000], ["selector", 500]]) {
    if (typeof s[key] !== "string" || s[key].length > max) throw new Error("invalid_" + key);
  }
  if (!s.goal.trim()) throw new Error("empty_required_setting");
  const ageNewEnabled = s.age_new_enabled ?? false;
  const ageNewPort = s.age_new_port ?? 8766;
  const ageNewToken = s.age_new_token ?? "";
  if (typeof ageNewEnabled !== "boolean") throw new Error("invalid_age_new_enabled");
  if (!Number.isInteger(ageNewPort) || ageNewPort < 1 || ageNewPort > 65535)
    throw new Error("invalid_age_new_port");
  if (typeof ageNewToken !== "string" ||
      (ageNewToken !== "" && !/^[A-Za-z0-9_-]{32,512}$/.test(ageNewToken)))
    throw new Error("invalid_age_new_token");
  if (ageNewEnabled && ageNewToken.length < 32) throw new Error("age_new_token_required");
  s.age_new_enabled = ageNewEnabled;
  s.age_new_port = ageNewPort;
  s.age_new_token = ageNewToken;
  return s;
}

export function validatePage(page, sender) {
  if (!sender || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) throw new Error("untrusted_sender");
  const pageKeys = page && typeof page === "object" && !Array.isArray(page)
    ? Object.keys(page) : [];
  const requiredPageKeys = ["origin", "page_url", "reason", "sequence", "session_id", "slots"];
  const allowedPageKeys = new Set([...requiredPageKeys, "goal", "revision", "conversation_ref"]);
  if (requiredPageKeys.some((key) => !pageKeys.includes(key)) ||
      pageKeys.some((key) => !allowedPageKeys.has(key)))
    throw new Error("invalid_page");
  if (Object.hasOwn(page, "conversation_ref") &&
      (typeof page.conversation_ref !== "string" ||
       !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(page.conversation_ref)))
    throw new Error("invalid_conversation_ref");
  if (Object.hasOwn(page, "revision") &&
      (!Number.isSafeInteger(page.revision) || page.revision < 1))
    throw new Error("invalid_revision");
  if (Object.hasOwn(page, "goal") &&
      (typeof page.goal !== "string" || page.goal.length > 6000 || page.goal.trim().length === 0))
    throw new Error("invalid_goal");
  let senderUrl;
  try { senderUrl = new URL(sender.url); } catch { throw new Error("invalid_sender_url"); }
  if (typeof page.page_url !== "string" || page.page_url.length > 4096) throw new Error("invalid_page_url");
  let pageOrigin, documentUrl;
  try {
    pageOrigin = new URL(page.origin);
    documentUrl = new URL(page.page_url);
  } catch { throw new Error("invalid_page_url"); }
  if (
      !["http:", "https:"].includes(pageOrigin.protocol) || pageOrigin.origin !== page.origin ||
      documentUrl.origin !== pageOrigin.origin || documentUrl.username || documentUrl.password ||
      senderUrl.origin !== documentUrl.origin || pageOrigin.username || pageOrigin.password)
    throw new Error("origin_or_document_mismatch");
  if (typeof page.session_id !== "string" || !/^[a-f0-9]{32}$/.test(page.session_id))
    throw new Error("invalid_session");
  if (!Number.isSafeInteger(page.sequence) || page.sequence < 1) throw new Error("invalid_sequence");
  if (!["output_change", "form_submit", "manual_refresh"].includes(page.reason))
    throw new Error("invalid_reason");
  if (!Array.isArray(page.slots) || page.slots.length < 1 || page.slots.length > 40) throw new Error("invalid_slots");
  const ids = new Set();
  let total = 0;
  for (const slot of page.slots) {
    if (!slot || Object.keys(slot).sort().join(",") !== "id,kind,label,role,text" ||
        typeof slot.id !== "string" || !/^slot-[1-9][0-9]{0,5}$/.test(slot.id) ||
        ids.has(slot.id) || !["input", "output", "action"].includes(slot.kind) ||
        (slot.kind === "input" && slot.role !== "input") ||
        (slot.kind === "output" && slot.role !== "output") ||
        (slot.kind === "action" && !["button", "submit", "link"].includes(slot.role)))
      throw new Error("invalid_slot");
    ids.add(slot.id);
    for (const key of ["label", "text"]) {
      if (typeof slot[key] !== "string" || slot[key].length > 1000)
        throw new Error("invalid_slot_" + key);
      total += slot[key].length;
    }
  }
  if (total > 20_000) throw new Error("page_payload_too_large");
  return page;
}

export function validateAdvice(out, page) {
  if (!out || typeof out !== "object" || Array.isArray(out) ||
      typeof out.advice !== "string" || !out.advice.trim() || out.advice.length > 500 ||
      !["low", "medium", "high"].includes(out.risk) ||
      typeof out.advice_id !== "string" || !/^[a-f0-9]{32}$/.test(out.advice_id) ||
      !Number.isSafeInteger(out.sequence) || out.sequence !== page.sequence ||
      !out.action || typeof out.action !== "object" || Array.isArray(out.action) ||
      Object.keys(out.action).sort().join(",") !== "target_slot_id,type,value" ||
      !["none", "click", "fill", "submit", "navigate"].includes(out.action.type))
    throw new Error("invalid_model_output");
  const expectedOutputSlotId = out.expected_output_slot ?? null;
  if (expectedOutputSlotId !== null &&
      (typeof expectedOutputSlotId !== "string" ||
       !page.slots.some((slot) => slot.id === expectedOutputSlotId && slot.kind === "output")))
    throw new Error("invalid_expected_output_slot");
  const action = out.action;
  const actionTarget = action.target_slot_id === null ? null :
    page.slots.find((slot) => slot.id === action.target_slot_id);
  if (action.type === "none") {
    if (action.target_slot_id !== null || action.value !== null) throw new Error("invalid_none_action");
  } else if (!actionTarget) throw new Error("invalid_action_target");
  else if (action.type === "fill") {
    if (actionTarget.kind !== "input" || actionTarget.text === "[REDACTED]" ||
        typeof action.value !== "string" || !action.value.trim() || action.value.length > 1000)
      throw new Error("invalid_fill_action");
  } else {
    if (actionTarget.kind !== "action" || action.value !== null ||
        (action.type === "submit" && actionTarget.role !== "submit") ||
        (action.type === "click" && !["button", "link"].includes(actionTarget.role)) ||
        (action.type === "navigate" && actionTarget.role !== "link"))
      throw new Error("invalid_click_action");
  }
  const labels = page.slots.map((s) => s.label).join(" ");
  const risky = page.slots.some((slot) => slot.text === "[REDACTED]") ||
    /(password|passcode|otp|cvv|cvc|card|iban|token|secret|ssn|social.?security|passport|pasaport|national.?id|tax.?id|postal|postcode|zip|posta.?kodu|şifre|sifre|parola|kart|tckn)/i.test(labels) ||
    /https?:\/\/|www\./i.test(out.advice);
  const normalizedActionLabel = String(actionTarget?.label || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[ıİ]/g, "i").toLowerCase();
  const highRiskActionLabel = /\b(delete|remove|erase|destroy|revoke|reset|clear|discard|logout|save|update|create|disable|deactivate|purchase|buy|pay|transfer|send|cancel|unsubscribe|publish|post|order|checkout|confirm|share|grant|enable|approve|accept|invite|connect|download|upload|import|export|restore|overwrite|unlock|reveal|allow|authorize|delegate|withdraw|refund|subscribe|install|uninstall|sil|kaldir|temizle|sifirla|cikar|kapat|kaydet|guncelle|olustur|arsivle|satin|ode|gonder|iptal|yayinla|siparis|onayla|paylas|izin ver|etkinlestir|kabul et|davet et|bagla|indir|yukle|ice aktar|disari aktar|geri yukle|uzerine yaz|kilit ac|yetkilendir|iade et|abone ol|imzala|giris yap|cikis yap)\b/.test(normalizedActionLabel);
  const risk = risky || action.type === "submit" || action.type === "navigate" ||
    (action.type === "click" && actionTarget?.role === "link") || highRiskActionLabel ? "high" : out.risk;
  return {
    advice: out.advice.trim(),
    risk,
    advice_id: out.advice_id,
    sequence: out.sequence,
    expected_output_slot: expectedOutputSlotId,
    action: { type: action.type, target_slot_id: action.target_slot_id, value: action.value },
  };
}

export function validateActionRequest(action, sender) {
  if (!sender || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id))
    throw new Error("untrusted_sender");
  if (!action || typeof action !== "object" || Array.isArray(action) ||
      Object.keys(action).sort().join(",") !==
        "action_type,advice_id,confirmed,high_risk_confirmed,origin,sequence,session_id,target_slot_id")
    throw new Error("invalid_action_request");
  let senderUrl, origin;
  try {
    senderUrl = new URL(sender.url);
    origin = new URL(action.origin);
  } catch { throw new Error("invalid_action_origin"); }
  if (!["http:", "https:"].includes(origin.protocol) ||
      origin.origin !== action.origin || senderUrl.origin !== origin.origin)
    throw new Error("action_origin_mismatch");
  if (sender.tab.url) {
    let tabUrl;
    try { tabUrl = new URL(sender.tab.url); }
    catch { throw new Error("action_tab_origin_mismatch"); }
    if (tabUrl.origin !== origin.origin) throw new Error("action_tab_origin_mismatch");
  }
  if (typeof action.session_id !== "string" || !/^[a-f0-9]{32}$/.test(action.session_id))
    throw new Error("invalid_session");
  if (!Number.isSafeInteger(action.sequence) || action.sequence < 1)
    throw new Error("invalid_sequence");
  if (typeof action.advice_id !== "string" || !/^[a-f0-9]{32}$/.test(action.advice_id))
    throw new Error("invalid_advice_id");
  if (!["click", "fill", "submit", "navigate"].includes(action.action_type))
    throw new Error("invalid_action_type");
  if (typeof action.target_slot_id !== "string" || !/^slot-[1-9][0-9]{0,5}$/.test(action.target_slot_id))
    throw new Error("invalid_action_target");
  if (typeof action.confirmed !== "boolean" || typeof action.high_risk_confirmed !== "boolean")
    throw new Error("invalid_confirmation");
  return {
    origin: action.origin,
    session_id: action.session_id,
    sequence: action.sequence,
    advice_id: action.advice_id,
    action_type: action.action_type,
    target_slot_id: action.target_slot_id,
    confirmed: action.confirmed,
    high_risk_confirmed: action.high_risk_confirmed,
  };
}

export function validateFeedback(feedback, sender) {
  if (!sender || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id))
    throw new Error("untrusted_sender");
  if (!feedback || typeof feedback !== "object" || Array.isArray(feedback) ||
      Object.keys(feedback).sort().join(",") !== "advice_id,origin,rating,sequence,session_id")
    throw new Error("invalid_feedback");
  let senderUrl, origin;
  try {
    senderUrl = new URL(sender.url);
    origin = new URL(feedback.origin);
  } catch { throw new Error("invalid_feedback_origin"); }
  if (!["http:", "https:"].includes(origin.protocol) ||
      origin.origin !== feedback.origin || senderUrl.origin !== origin.origin)
    throw new Error("feedback_origin_mismatch");
  if (typeof feedback.session_id !== "string" || !/^[a-f0-9]{32}$/.test(feedback.session_id))
    throw new Error("invalid_session");
  if (!Number.isSafeInteger(feedback.sequence) || feedback.sequence < 1)
    throw new Error("invalid_sequence");
  if (typeof feedback.advice_id !== "string" || !/^[a-f0-9]{32}$/.test(feedback.advice_id))
    throw new Error("invalid_advice_id");
  if (!["helpful", "not_helpful"].includes(feedback.rating))
    throw new Error("invalid_feedback_rating");
  return feedback;
}
