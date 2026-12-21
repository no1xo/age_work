const HOST = /^(?=.{1,253}$)(?:localhost|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*)$/;

export function validateSettings(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("invalid_settings");
  if (typeof s.host !== "string" || !HOST.test(s.host)) throw new Error("invalid_host");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("invalid_port");
  for (const [key, max] of [["model", 120], ["goal", 1000], ["selector", 500], ["apiKey", 4096]]) {
    if (typeof s[key] !== "string" || s[key].length > max) throw new Error("invalid_" + key);
  }
  if (!s.model.trim() || !s.goal.trim()) throw new Error("empty_required_setting");
  return s;
}

export function validatePage(page, sender) {
  if (!sender || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) throw new Error("untrusted_sender");
  if (!page || typeof page !== "object" || Array.isArray(page)) throw new Error("invalid_page");
  let senderOrigin;
  try { senderOrigin = new URL(sender.url).origin; } catch { throw new Error("invalid_sender_url"); }
  let pageOrigin;
  try { pageOrigin = new URL(page.origin).origin; } catch { throw new Error("invalid_page_origin"); }
  if (!["http:", "https:"].includes(new URL(pageOrigin).protocol) || pageOrigin !== senderOrigin)
    throw new Error("origin_mismatch");
  if (typeof page.session_id !== "string" || page.session_id.length > 80) throw new Error("invalid_session");
  if (!Array.isArray(page.slots) || page.slots.length > 40) throw new Error("invalid_slots");
  const ids = new Set();
  for (const slot of page.slots) {
    if (!slot || typeof slot.id !== "string" || slot.id.length > 80 || ids.has(slot.id) ||
        !["input", "output"].includes(slot.kind)) throw new Error("invalid_slot");
    ids.add(slot.id);
    for (const key of ["label", "text"]) {
      if (typeof slot[key] !== "string" || slot[key].length > 1000) throw new Error("invalid_slot_" + key);
    }
  }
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
