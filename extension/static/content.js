(() => {
  if (window.__slotAgent) return window.__slotAgent();
  const SECRET = /(password|passcode|otp|one-time|cvv|cvc|card|cc-|iban|secret|token|api.?key|şifre|sifre|parola|kart|doğrulama|tckn)/i;
  const luhn = (text) => (text.match(/\d(?:[ -]?\d){12,18}/g) || []).some((match) =>
    [...match.replace(/\D/g, "")].reverse().reduce((sum, char, i) =>
      sum + (i % 2 ? [0,2,4,6,8,1,3,5,7,9][char] : +char), 0) % 10 === 0);
  const hidden = new WeakSet();
  const slotIds = new WeakMap();
  let nextSlotId = 0;
  const sessionId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
  const card = host.attachShadow({ mode: "closed" }).appendChild(document.createElement("div"));
  card.style.cssText = "max-width:320px;padding:12px;border-radius:8px;background:#1f2430;color:#fff;font:13px system-ui";
  document.documentElement.append(host);
  const show = (message) => { card.textContent = String(message).slice(0, 700); };

  let selector = "", lastSignature = "[]", acknowledged = "[]", changedAt = 0;
  let dirtySince = 0, lastRequestAt = 0, busy = false, failures = 0, cooldownUntil = 0;
  let debounceTimer = 0, deadlineTimer = 0, stopped = false;

  function slot(element, kind) {
    if (!slotIds.has(element)) slotIds.set(element, "slot-" + (++nextSlotId));
    const label = (element.labels?.[0]?.innerText || element.getAttribute("aria-label") ||
      element.placeholder || element.name || element.id || element.tagName).slice(0, 80);
    const value = (kind === "input" ? element.value ?? element.innerText : element.innerText) || "";
    if (element.type === "password" || SECRET.test(`${label} ${element.name} ${element.autocomplete}`) ||
        /^(current-password|new-password|one-time-code|cc-number|cc-csc)$/i.test(element.autocomplete) ||
        luhn(value) || /TR\d{2}[\d ]{22}|eyJ[\w-]+\.[\w-]+\.|sk-[\w-]{16,}|AKIA[0-9A-Z]{16}/.test(value)) hidden.add(element);
    const normalized = value.replace(/\s+/g, " ").trim().slice(0, 100000);
    return { id: slotIds.get(element), kind, label: luhn(label) ? "[REDACTED]" : label,
      text: hidden.has(element) ? "[REDACTED]" :
        normalized.length > 300 ? normalized.slice(0, 100) + " … " + normalized.slice(-200) : normalized,
      full: hidden.has(element) ? "" : normalized };
  }

  function scan() {
    const pick = (query, kind) => [...document.querySelectorAll(query)]
      .filter((element) => element.getClientRects().length)
      .slice(0, 20).map((element) => slot(element, kind));
    let extra = "";
    if (selector) {
      try { document.querySelector(selector); extra = "," + selector; }
      catch { show("Ek CSS seçicisi geçersiz; varsayılan gözlem sürüyor."); selector = ""; }
    }
    return [...pick('input:not([type=hidden]),textarea,select,[contenteditable="true"]', "input"),
      ...pick("[aria-live],[role=status],[role=alert],[role=log],output,h1" + extra, "output")];
  }

  function signature(slots) {
    return JSON.stringify(slots.map(({ id, kind, label, full }) => [id, kind, label, full]));
  }

  function schedule(delay = 180) {
    if (stopped) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(evaluate, delay);
  }

  async function evaluate() {
    if (stopped) return;
    const slots = scan();
    const current = signature(slots.filter((item) => item.kind === "output"));
    const now = Date.now();
    if (current !== lastSignature) {
      lastSignature = current;
      changedAt = now;
      if (!dirtySince) dirtySince = now;
      clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => schedule(0), 8000);
    }
    const outputSignature = current;
    if (!dirtySince || outputSignature === acknowledged || busy ||
        (now - changedAt < 1500 && now - dirtySince < 8000)) return;
    if (now - lastRequestAt < 3000) {
      schedule(3000 - (now - lastRequestAt));
      return;
    }
    if (now < cooldownUntil) {
      schedule(cooldownUntil - now);
      return;
    }

    busy = true;
    lastRequestAt = now;
    const page = { origin: location.origin, session_id: sessionId,
      slots: slots.map(({ full, ...item }) => item) };
    const response = await chrome.runtime.sendMessage({ type: "advise", page })
      .catch((error) => ({ error: error.message }));
    busy = false;
    if (stopped) return;
    if (response?.error || !response?.data ||
        typeof response.data.advice !== "string" ||
        !["low", "medium", "high"].includes(response.data.risk)) {
      if (++failures >= 3) cooldownUntil = Date.now() + 30000;
      show("Danışman hatası: " + (response?.error || "invalid_response"));
      schedule(3000);
      return;
    }
    failures = 0;
    const latest = scan();
    if (signature(latest.filter((item) => item.kind === "output")) !== current || location.origin !== page.origin) {
      schedule(0);
      return;
    }
    acknowledged = outputSignature;
    dirtySince = 0;
    clearTimeout(deadlineTimer);
    show(`[${response.data.risk}] ${response.data.advice}`);
  }

  const observer = new MutationObserver((mutations) => {
    if (mutations.some((mutation) => !host.contains(mutation.target) &&
        !(mutation.target.nodeType === Node.ELEMENT_NODE && host.contains(mutation.target)))) schedule();
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["aria-label", "aria-live", "role", "value", "placeholder"]
  });
  const onInput = (event) => { if (!host.contains(event.target)) schedule(); };
  const onPageHide = () => stop();
  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onInput, true);
  document.addEventListener("submit", onInput, true);
  window.addEventListener("pagehide", onPageHide, { once: true });

  function stop() {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    clearTimeout(debounceTimer);
    clearTimeout(deadlineTimer);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("change", onInput, true);
    document.removeEventListener("submit", onInput, true);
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
