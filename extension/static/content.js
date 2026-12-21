(() => {
  if (window.__slotAgent) {
    window.__slotAgent();
    return;
  }

  const SECRET = /(password|passcode|otp|one-time|cvv|cvc|card|cc-|iban|secret|token|api.?key|ssn|social.?security|passport|pasaport|national.?id|tax.?id|postal|postcode|zip|posta.?kodu|şifre|sifre|parola|kart|doğrulama|tckn)/i;
  const PERSONAL = /(e-?mail|phone|telephone|mobile|telefon|gsm|address|adres|birth|birthday|doğum|isim|name|surname|soyad|identity|kimlik)/i;
  const PERSONAL_INPUT_TYPES = new Set(["email", "tel", "date", "datetime-local", "month", "week"]);
  const luhn = (text) => (text.match(/\d(?:[ -]?\d){12,18}/g) || []).some((match) =>
    [...match.replace(/\D/g, "")].reverse().reduce((sum, char, i) =>
      sum + (i % 2 ? [0,2,4,6,8,1,3,5,7,9][char] : +char), 0) % 10 === 0);
  const hidden = new WeakSet();
  const slotIds = new WeakMap();
  const slotElements = new Map();
  const sensitiveValue = (value) =>
    luhn(value) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(value) ||
    /\bTR\s?\d{2}(?:[\s-]*\d){22}\b/i.test(value) ||
    /\b(?:\+?90|0)?\s?5\d{2}(?:[\s-]*\d){7}\b/.test(value) ||
    /\b\d{11}\b|\b\d{3}-\d{2}-\d{4}\b/.test(value) ||
    /eyJ[\w-]+\.[\w-]+\.|sk-[\w-]{16,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b|(?:^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,48}(?=$|[^A-Za-z0-9-])|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(value);
  let nextSlotId = 0;
  const sessionId = Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
  const card = host.attachShadow({ mode: "closed" }).appendChild(document.createElement("div"));
  card.style.cssText = "max-width:320px;padding:12px;border-radius:8px;background:#1f2430;color:#fff;font:13px system-ui";
  document.documentElement.append(host);
  const clearFeedbackIdentity = () => {
    delete host.dataset.feedbackId;
    delete host.dataset.feedbackSequence;
    delete host.dataset.sessionId;
    delete host.dataset.feedbackState;
    delete host.dataset.actionType;
    delete host.dataset.actionState;
    delete host.dataset.actionError;
    delete host.dataset.actionButtonX;
    delete host.dataset.actionButtonY;
  };
  const show = (message) => {
    clearFeedbackIdentity();
    card.replaceChildren();
    const text = document.createElement("div");
    text.textContent = String(message).slice(0, 700);
    card.append(text);
  };
  function showAdvice(data, snapshotFingerprint) {
    clearFeedbackIdentity();
    card.replaceChildren();
    host.dataset.feedbackId = data.advice_id;
    host.dataset.feedbackSequence = String(data.sequence);
    host.dataset.sessionId = sessionId;
    host.dataset.feedbackState = "pending";
    host.dataset.actionType = data.action?.type || "none";
    host.dataset.actionState = data.action?.type === "none" ? "none" : "pending";

    const text = document.createElement("div");
    const actionText = data.action?.type === "none" ? "" :
      ` Eylem önerisi: ${data.action.type}${data.action.value ? ` → ${data.action.value}` : ""}.`;
    text.textContent = `[${data.risk}] ${data.advice}${actionText}`;
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:8px;margin-top:10px";
    const status = document.createElement("div");
    let actionButton = null;
    status.style.cssText = "margin-top:8px;color:#cbd5e1;font-size:11px";
    const makeButton = (label) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = "border:1px solid #64748b;border-radius:5px;padding:5px 8px;background:#334155;color:#fff;font:12px system-ui;cursor:pointer";
      return button;
    };
    const helpful = makeButton("Yararlı");
    const notHelpful = makeButton("Yararlı değil");
    const send = async (rating) => {
      helpful.disabled = true;
      notHelpful.disabled = true;
      host.dataset.feedbackState = "sending";
      status.textContent = "Geri bildirim gönderiliyor…";
      const result = await chrome.runtime.sendMessage({
        type: "feedback",
        feedback: {
          origin: location.origin,
          session_id: sessionId,
          sequence: data.sequence,
          advice_id: data.advice_id,
          rating
        }
      }).catch(() => ({ error: "feedback_transport_failed" }));
      host.dataset.feedbackState = result?.data?.recorded ? "recorded" : "failed";
      status.textContent = result?.data?.recorded
        ? "Geri bildirimin kaydedildi."
        : "Geri bildirim kaydedilemedi.";
    };
    if (data.action?.type && data.action.type !== "none") {
      const actionTarget = slotElements.get(data.action.target_slot_id);
      const highRisk = data.risk === "high" || data.action.type === "submit" ||
        data.action.type === "click" && (actionTarget instanceof HTMLAnchorElement || actionTarget?.getAttribute("role") === "link");
      const apply = makeButton(highRisk ? "Yüksek riskli eylemi onayla" : "Onayla ve uygula");
      actionButton = apply;
      apply.addEventListener("click", () => { void authorizeAndExecute(); }, { once: true });
      actions.append(apply);

      async function authorizeAndExecute() {
        const reject = (code, message) => {
          host.dataset.actionState = "rejected";
          host.dataset.actionError = code;
          status.textContent = message;
        };
        apply.disabled = true;
        delete host.dataset.actionError;
        host.dataset.actionState = "authorizing";
        status.textContent = "Eylem yetkisi doğrulanıyor…";
        const current = scan();
        if (location.origin !== data.origin || fingerprint(current) !== snapshotFingerprint) {
          reject("stale_snapshot", "Sayfa değişti; eski eylem iptal edildi.");
          return;
        }
        const currentSlot = current.find((item) => item.id === data.action.target_slot_id);
        const target = slotElements.get(data.action.target_slot_id);
        const targetError = !currentSlot ? "target_slot_not_observed" :
          !target ? "target_element_not_mapped" :
          !target.isConnected ? "target_element_disconnected" :
          !target.getClientRects().length ? "target_element_not_visible" :
          target.disabled ? "target_element_disabled" :
          currentSlot.text === "[REDACTED]" ? "target_slot_redacted" : null;
        if (targetError) {
          reject(targetError, "Eylem hedefi artık geçerli değil.");
          return;
        }
        if (data.action.type === "fill" &&
            (currentSlot.kind !== "input" || target.readOnly || (!target.isContentEditable &&
              !(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLSelectElement) &&
              !(target instanceof HTMLInputElement && ["text", "search", "url", "number"].includes(target.type))))) {
          reject("invalid_fill_target", "Metin girişi hedefi geçersiz.");
          return;
        }
        if (data.action.type === "click" && currentSlot.kind !== "action") {
          reject("invalid_click_target", "Tıklama hedefi geçersiz.");
          return;
        }
        if (data.action.type === "submit" &&
            (currentSlot.role !== "submit" || !target.form || typeof target.form.requestSubmit !== "function")) {
          reject("invalid_submit_target", "Form gönderme hedefi geçersiz.");
          return;
        }
        if (data.action.type === "click" && target instanceof HTMLAnchorElement) {
          let destination;
          try { destination = new URL(target.href); } catch { destination = null; }
          if (!destination || !["http:", "https:"].includes(destination.protocol)) {
            reject("unsafe_link_target", "Güvenli olmayan bağlantı hedefi engellendi.");
            return;
          }
        }
        const authorization = await chrome.runtime.sendMessage({
          type: "authorize_action",
          action: {
            origin: location.origin,
            session_id: sessionId,
            sequence: data.sequence,
            advice_id: data.advice_id,
            action_type: data.action.type,
            target_slot_id: data.action.target_slot_id,
            confirmed: true,
            high_risk_confirmed: highRisk
          }
        }).catch(() => ({ error: "action_authorization_transport_failed" }));
        if (authorization?.data?.authorized !== true) {
          reject(authorization?.error || "action_authorization_failed", "Eylem yetkilendirilmedi.");
          return;
        }
        const finalSnapshot = scan();
        if (location.origin !== data.origin || fingerprint(finalSnapshot) !== snapshotFingerprint ||
            !target.isConnected || !target.getClientRects().length) {
          reject("stale_after_authorization", "Sayfa yetkilendirme sırasında değişti; eylem uygulanmadı.");
          return;
        }
        try {
          if (data.action.type === "click") {
            target.click();
          } else if (data.action.type === "fill") {
            if (typeof data.action.value !== "string" || !data.action.value.trim() ||
                sensitiveValue(data.action.value)) throw new Error("unsafe_fill_value");
            if (target instanceof HTMLSelectElement && !Array.from(target.options).some((option) => option.value === data.action.value))
              throw new Error("unknown_select_option");
            if (target.isContentEditable) target.textContent = data.action.value;
            else {
              const prototype = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype :
                target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
              if (!setter) throw new Error("unsupported_fill_target");
              setter.call(target, data.action.value);
            }
            target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: data.action.value }));
            target.dispatchEvent(new Event("change", { bubbles: true }));
          } else if (data.action.type === "submit") {
            target.form.requestSubmit(target);
          } else throw new Error("unsupported_action");
          host.dataset.actionState = "applied";
          status.textContent = "Yetkilendirilen eylem uygulandı.";
        } catch {
          host.dataset.actionState = "failed";
          host.dataset.actionError = "execution_failed";
          status.textContent = "Eylem uygulanamadı; hedef veya sayfa reddetti.";
        }
      }
    }
    helpful.addEventListener("click", () => { void send("helpful"); });
    notHelpful.addEventListener("click", () => { void send("not_helpful"); });
    actions.append(helpful, notHelpful);
    card.append(text, actions, status);
    if (actionButton) requestAnimationFrame(() => {
      const rect = actionButton.getBoundingClientRect();
      host.dataset.actionButtonX = String(rect.left + rect.width / 2);
      host.dataset.actionButtonY = String(rect.top + rect.height / 2);
    });
  }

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
      element.placeholder || element.name || element.id || element.innerText || element.tagName).slice(0, 80);
    const role = kind === "action"
      ? (element.tagName === "A" ? "link" : (element.type === "submit" ? "submit" : "button"))
      : kind;
    const value = (kind === "input" ? element.value ?? element.innerText : element.innerText) || "";
    const semanticLabel = `${label} ${element.getAttribute("name") || ""} ${element.name} ${element.autocomplete}`;
    if (element.type === "password" || PERSONAL_INPUT_TYPES.has(String(element.type).toLowerCase()) ||
        SECRET.test(semanticLabel) ||
        PERSONAL.test(semanticLabel) || sensitiveValue(label) ||
        /^(current-password|new-password|one-time-code|cc-number|cc-csc)$/i.test(element.autocomplete) ||
        sensitiveValue(value)) {
      hidden.add(element);
    }
    const normalized = value.replace(/\s+/g, " ").trim().slice(0, 100000);
    return {
      id: slotIds.get(element),
      kind,
      role,
      label: sensitiveValue(label) ? "[REDACTED]" : label,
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
        const limit = kind === "input" ? 20 : 10;
        if (found.length === limit || seen.size >= 40) break;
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
      ...pick('input:not([type=hidden]):not([type=button]):not([type=submit]),textarea,select,[contenteditable="true"]', "input"),
      ...pick("[aria-live],[role=status],[role=alert],[role=log],output,h1" + extra, "output"),
      ...pick('button,[role="button"],a[href],input[type=button],input[type=submit]', "action")
    ];
  }

  const fingerprint = (slots) =>
    JSON.stringify(slots.map(({ id, kind, role, label, full }) => [id, kind, role, label, full]));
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
      show("Sayfa güncellendi; yeni öneri hazırlanıyor…");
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
        !["low", "medium", "high"].includes(response.data.risk) ||
        typeof response.data.advice_id !== "string" ||
        !/^[a-f0-9]{32}$/.test(response.data.advice_id) ||
        response.data.sequence !== currentSequence ||
        !response.data.action || !["none", "click", "fill", "submit"].includes(response.data.action.type)) {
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
    showAdvice({ ...response.data, origin: page.origin }, snapshotFingerprint);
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
