const LOOPBACK_HOST = (host) => host === "localhost" ||
  (/^127(?:\.\d{1,3}){3}$/.test(host) && host.split(".").slice(1).every((part) => Number(part) <= 255));

export function validateSettings(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("invalid_settings");
  if (typeof s.host !== "string" || !LOOPBACK_HOST(s.host)) throw new Error("invalid_host");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("invalid_port");
  for (const [key, max] of [["goal", 1000], ["selector", 500]]) {
    if (typeof s[key] !== "string" || s[key].length > max) throw new Error("invalid_" + key);
  }
  if (!s.goal.trim()) throw new Error("empty_required_setting");
  return s;
}

export function validatePage(page, sender) {
  if (!sender || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) throw new Error("untrusted_sender");
  if (!page || typeof page !== "object" || Array.isArray(page) ||
      Object.keys(page).sort().join(",") !== "origin,page_url,reason,sequence,session_id,slots")
    throw new Error("invalid_page");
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
      senderUrl.origin !== documentUrl.origin || senderUrl.pathname !== documentUrl.pathname ||
      senderUrl.search !== documentUrl.search || pageOrigin.username || pageOrigin.password)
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
    if (!slot || Object.keys(slot).sort().join(",") !== "id,kind,label,text" ||
        typeof slot.id !== "string" || !/^slot-[1-9][0-9]{0,5}$/.test(slot.id) ||
        ids.has(slot.id) || !["input", "output"].includes(slot.kind))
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
      !["low", "medium", "high"].includes(out.risk)) throw new Error("invalid_model_output");
  const labels = page.slots.map((s) => s.label).join(" ");
  const risky = page.slots.some((slot) => slot.text === "[REDACTED]") ||
    /(password|passcode|otp|cvv|cvc|card|iban|token|secret|şifre|sifre|parola|kart|tckn)/i.test(labels) ||
    /https?:\/\/|www\./i.test(out.advice);
  const risk = risky ? "high" : out.risk;
  return { advice: out.advice.trim(), risk };
}
