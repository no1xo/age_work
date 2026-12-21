(() => {
  if (window.__slotAgent) {
    window.__slotAgent();
    return;
  }

  const SECRET = /(password|passcode|otp|one-time|cvv|cvc|card|cc-|iban|secret|token|api.?key|şifre|sifre|parola|kart|doğrulama|tckn)/i;
  const PERSONAL = /(e-?mail|phone|telephone|mobile|telefon|gsm|address|adres|birth|birthday|doğum|isim|name|surname|soyad|identity|kimlik)/i;
  const luhn = (text) => (text.match(/\d(?:[ -]?\d){12,18}/g) || []).some((match) =>
    [...match.replace(/\D/g, "")].reverse().reduce((sum, char, i) =>
      sum + (i % 2 ? [0,2,4,6,8,1,3,5,7,9][char] : +char), 0) % 10 === 0);
  const hidden = new WeakSet();
  const slotIds = new WeakMap();
  const sensitiveValue = (value) =>
    luhn(value) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(value) ||
    /\bTR\s?\d{2}(?:[\s-]*\d){22}\b/i.test(value) ||
    /\b(?:\+?90|0)?\s?5\d{2}(?:[\s-]*\d){7}\b/.test(value) ||
    /\b\d{11}\b/.test(value) ||
    /eyJ[\w-]+\.[\w-]+\.|sk-[\w-]{16,}|AKIA[0-9A-Z]{16}/.test(value);
  let nextSlotId = 0;
  const sessionId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
  const card = host.attachShadow({ mode: "closed" }).appendChild(document.createElement("div"));
  card.style.cssText = "max-width:320px;padding:12px;border-radius:8px;background:#1f2430;color:#fff;font:13px system-ui";
  document.documentElement.append(host);
  const show = (message) => { card.textContent = String(message).slice(0, 700); };

  let selector = "";
  let lastOutputSignature = "[]";
  let changedAt = 0;
  let dirtySince = 0;
  let pendingReason = null;
  let sequence = 0;
  let latestSequence = 0;
  let lastRequestAt = 0;
  let failures = 0;
  let cooldownUntil = 0;
  let debounceTimer = 0;
  let deadlineTimer = 0;
  let stopped = false;

  function slot(element, kind) {
    if (!slotIds.has(element)) slotIds.set(element, "slot-" + (++nextSlotId));
    const label = (element.labels?.[0]?.innerText || element.getAttribute("aria-label") ||
      element.placeholder || element.name || element.id || element.tagName).slice(0, 80);
    const value = (kind === "input" ? element.value ?? element.innerText : element.innerText) || "";
    if (element.type === "password" || SECRET.test(`${label} ${element.name} ${element.autocomplete}`) ||
        PERSONAL.test(`${label} ${element.name} ${element.autocomplete}`) ||
        /^(current-password|new-password|one-time-code|cc-number|cc-csc)$/i.test(element.autocomplete) ||
        sensitiveValue(value)) {
      hidden.add(element);
    }
    const normalized = value.replace(/\s+/g, " ").trim().slice(0, 100000);
    return {
      id: slotIds.get(element),
      kind,
      label: luhn(label) ? "[REDACTED]" : label,
      text: hidden.has(element) ? "[REDACTED]" :
        normalized.length > 300 ? normalized.slice(0, 100) + " … " + normalized.slice(-200) : normalized,
      full: hidden.has(element) ? "" : normalized
    };
  }

  function scan() {
    const seen = new Set();
    const pick = (query, kind) => {
      const found = [];
      for (const element of document.querySelectorAll(query)) {
        if (seen.has(element) || !element.getClientRects().length) continue;
        seen.add(element);
        found.push(slot(element, kind));
        if (found.length === 20) break;
      }
      return found;
    };
    let extra = "";
    if (selector) {
      try {
        document.querySelector(selector);
        extra = "," + selector;
      } catch {
        show("Ek CSS seçicisi geçersiz; varsayılan gözlem sürüyor.");
        selector = "";
      }
    }
    return [
      ...pick('input:not([type=hidden]),textarea,select,[contenteditable="true"]', "input"),
      ...pick("[aria-live],[role=status],[role=alert],[role=log],output,h1" + extra, "output")
    ];
  }

  const fingerprint = (slots) =>
    JSON.stringify(slots.map(({ id, kind, label, full }) => [id, kind, label, full]));
  const outputFingerprint = (slots) =>
    fingerprint(slots.filter((item) => item.kind === "output"));

  function schedule(delay = 180) {
    if (stopped) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(evaluate, delay);
  }

  async function evaluate() {
    if (stopped) return;
    const slots = scan();
    const outputState = outputFingerprint(slots);
    const now = Date.now();

    if (outputState !== lastOutputSignature) {
      lastOutputSignature = outputState;
      changedAt = now;
      if (!dirtySince) {
        dirtySince = now;
        clearTimeout(deadlineTimer);
        deadlineTimer = setTimeout(() => schedule(0), 8000);
      }
      if (pendingReason !== "form_submit") pendingReason = "output_change";
    }
    if (!pendingReason) return;
    if (pendingReason === "output_change" && now - changedAt < 1500 && now - dirtySince < 8000) {
      schedule(1500 - (now - changedAt));
      return;
    }
    if (now < cooldownUntil) {
      schedule(cooldownUntil - now);
      return;
    }
    if (pendingReason !== "form_submit" && now - lastRequestAt < 3000) {
      schedule(3000 - (now - lastRequestAt));
      return;
    }

    const reason = pendingReason;
    pendingReason = null;
    const snapshotFingerprint = fingerprint(slots);
    const currentSequence = ++sequence;
    latestSequence = currentSequence;
    lastRequestAt = now;
    const page = {
      origin: location.origin,
      page_url: location.href,
      session_id: sessionId,
      sequence: currentSequence,
      reason,
      slots: slots.map(({ full, ...item }) => item)
    };

    const response = await chrome.runtime.sendMessage({ type: "advise", page })
      .catch((error) => ({ error: error.message }));
    if (stopped || currentSequence !== latestSequence) return;

    if (response?.data?.pending) {
      pendingReason = reason;
      schedule(800);
      return;
    }
    if (response?.error || !response?.data ||
        typeof response.data.advice !== "string" ||
        !["low", "medium", "high"].includes(response.data.risk)) {
      failures += 1;
      pendingReason = reason;
      if (failures >= 3) cooldownUntil = Date.now() + Math.min(120000, 5000 * (2 ** (failures - 3)));
      show("Danışman hatası: " + (response?.error || "invalid_response"));
      schedule(Math.max(3000, cooldownUntil - Date.now()));
      return;
    }

    const latest = scan();
    if (fingerprint(latest) !== snapshotFingerprint || location.origin !== page.origin) {
      show("Sayfa değişti; eski öneri gösterilmedi.");
      return;
    }
    failures = 0;
    dirtySince = 0;
    clearTimeout(deadlineTimer);
    show(`[${response.data.risk}] ${response.data.advice}`);
  }

  const observer = new MutationObserver((mutations) => {
    if (mutations.some((mutation) =>
      !host.contains(mutation.target) &&
      !(mutation.target.nodeType === Node.ELEMENT_NODE && host.contains(mutation.target)))) {
      schedule();
    }
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-label", "aria-live", "role", "value", "placeholder"]
  });

  const onInput = (event) => {
    if (!host.contains(event.target)) schedule();
  };
  const onSubmit = (event) => {
    if (host.contains(event.target)) return;
    pendingReason = "form_submit";
    dirtySince = Date.now();
    evaluate();
  };
  const onPageHide = () => stop();

  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onInput, true);
  document.addEventListener("submit", onSubmit, true);
  window.addEventListener("pagehide", onPageHide, { once: true });

  function stop() {
    if (stopped) return;
    stopped = true;
    chrome.runtime.sendMessage({ type: "stop", session_id: sessionId, sequence: latestSequence }).catch(() => {});
    observer.disconnect();
    clearTimeout(debounceTimer);
    clearTimeout(deadlineTimer);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("change", onInput, true);
    document.removeEventListener("submit", onSubmit, true);
    host.remove();
    delete window.__slotAgent;
  }

  window.__slotAgent = stop;
  show("Slot Danışmanı olay tabanlı gözlemde…");
  chrome.runtime.sendMessage({ type: "config" }).then((result) => {
    if (result?.data) selector = result.data.selector || "";
    schedule(0);
  }).catch(() => schedule(0));
  schedule(0);
})();
