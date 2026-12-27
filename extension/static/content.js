(() => {
  // Injection is idempotent: an already running observer is left untouched.
  if (window.__slotAgent) return;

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
    /eyJ[\w-]+\.[\w-]+\.|sk-[\w-]{16,}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b|(?:^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,48}(?=$|[^A-Za-z0-9-])|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(value) ||
    /(?:bearer\s+[A-Za-z0-9._~+/-]{16,}|(?:\d[ -]?){13,19}|[A-Z]{2}\d{2}[A-Z0-9]{11,30})/i.test(value);
  let nextSlotId = 0;
  const seededSessionState = window.__ageWorkSessionState;
  const sessionId = seededSessionState &&
    typeof seededSessionState.browser_session_id === "string" &&
    /^[a-f0-9]{32}$/.test(seededSessionState.browser_session_id)
    ? seededSessionState.browser_session_id
    : Array.from(crypto.getRandomValues(new Uint8Array(16)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647" +
    (document.querySelector('meta[name="age-work-test-widget"]')?.content === "true" ? "" : ";display:none");
  const shadow = host.attachShadow({ mode: "closed" });
  const widgetStyles = document.createElement("style");
  widgetStyles.textContent = `
    button:focus-visible, textarea:focus-visible {
      outline: 3px solid #9ce6bd;
      outline-offset: 2px;
    }
    button:disabled { cursor: not-allowed !important; opacity: .62; }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        animation-duration: .01ms !important;
        animation-iteration-count: 1 !important;
        scroll-behavior: auto !important;
        transition-duration: .01ms !important;
      }
    }
    @media (max-width: 480px) {
      :host { right: 8px !important; bottom: 8px !important; }
    }
  `;
  shadow.append(widgetStyles);
  const card = shadow.appendChild(document.createElement("div"));
  card.setAttribute("role", "region");
  card.setAttribute("aria-label", "Age Work sayfa asistanı");
  card.style.cssText = "width:min(390px,calc(100vw - 32px));max-height:min(680px,calc(100vh - 32px));display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid #42665b;border-radius:16px;background:linear-gradient(145deg,#14231f,#101720 72%);color:#edf7f1;box-shadow:0 18px 60px #0008;font:13px/1.55 system-ui,-apple-system,sans-serif;backdrop-filter:blur(18px)";
  const header = document.createElement("div");
  header.textContent = "Age Work · Sayfa asistanı";
  header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;font-weight:700;font-size:14px;letter-spacing:.2px";
  const stopButton = document.createElement("button");
  stopButton.type = "button";
  stopButton.textContent = "Durdur";
  stopButton.disabled = true;
  stopButton.setAttribute("aria-label", "Devam eden model isteğini durdur");
  stopButton.style.cssText = "flex:none;border:1px solid #547a6a;border-radius:8px;padding:6px 9px;background:#202c31;color:#edf7f1;font:600 11px system-ui;cursor:pointer";
  const toggleButton = document.createElement("button");
  toggleButton.type = "button";
  toggleButton.textContent = "Daralt";
  toggleButton.setAttribute("aria-label", "Sohbet penceresini daralt");
  toggleButton.setAttribute("aria-expanded", "true");
  toggleButton.style.cssText = "flex:none;border:1px solid #547a6a;border-radius:8px;padding:6px 9px;background:#202c31;color:#edf7f1;font:600 11px system-ui;cursor:pointer";
  header.append(stopButton, toggleButton);
  host.dataset.widgetCollapsed = "false";
  const updateToggleControlPoint = () => {
    const rect = toggleButton.getBoundingClientRect();
    host.dataset.toggleButtonX = String(rect.left + rect.width / 2);
    host.dataset.toggleButtonY = String(rect.top + rect.height / 2);
  };
  toggleButton.addEventListener("click", () => {
    const collapsed = host.dataset.widgetCollapsed !== "true";
    host.dataset.widgetCollapsed = String(collapsed);
    transcript.hidden = collapsed;
    statusLine.hidden = collapsed;
    composer.hidden = collapsed;
    card.style.width = collapsed ? "min(230px,calc(100vw - 32px))" : "min(390px,calc(100vw - 32px))";
    card.style.maxHeight = collapsed ? "none" : "min(680px,calc(100vh - 32px))";
    toggleButton.textContent = collapsed ? "Genişlet" : "Daralt";
    toggleButton.setAttribute("aria-label", collapsed ? "Sohbet penceresini genişlet" : "Sohbet penceresini daralt");
    toggleButton.setAttribute("aria-expanded", String(!collapsed));
    updateToggleControlPoint();
  });

  const transcript = document.createElement("div");
  transcript.setAttribute("role", "log");
  transcript.setAttribute("aria-live", "polite");
  transcript.style.cssText = "display:flex;flex-direction:column;gap:8px;overflow:auto;max-height:250px;min-height:72px;padding:2px";
  const statusLine = document.createElement("div");
  statusLine.style.cssText = "color:#a9bbb4;font-size:11px;min-height:16px";
  const composer = document.createElement("form");
  composer.style.cssText = "display:flex;gap:6px;align-items:stretch";
  const chatInput = document.createElement("textarea");
  chatInput.rows = 2;
  chatInput.maxLength = 1000;
  chatInput.placeholder = "Bu sayfada ne yapmak istiyorsun?";
  chatInput.setAttribute("aria-label", "Mesaj");
  chatInput.style.cssText = "flex:1;min-width:0;resize:vertical;border:1px solid #547a6a;border-radius:9px;padding:9px;background:#101a18;color:#edf7f1;font:12px system-ui";
  const sendButton = document.createElement("button");
  sendButton.type = "submit";
  sendButton.textContent = "Gönder";
  sendButton.style.cssText = "border:1px solid #547a6a;border-radius:9px;padding:8px 11px;background:#285441;color:#fff;font:600 12px system-ui;cursor:pointer";
  composer.append(chatInput, sendButton);
  // Match familiar chat behavior while preserving multiline drafting and IME input.
  chatInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing ||
        event.keyCode === 229 || event.repeat) return;
    event.preventDefault();
    if (!chatInput.disabled && !sendButton.disabled) composer.requestSubmit();
  });
  card.append(header, transcript, statusLine, composer);
  document.documentElement.append(host);
  // The widget is bottom-anchored, so content growth moves its header and
  // toggle button. Keep the testable/assistive hit target in sync after reflow.
  const widgetLayoutObserver = new ResizeObserver(updateToggleControlPoint);
  widgetLayoutObserver.observe(card);
  updateToggleControlPoint();
  const chatHistory = [];
  let adviceCard = null;
  let currentAdviceEvent = null;
  let currentExecuteAction = null;
  let currentFeedbackSender = null;
  function publishPanelEvent(event) {
    chrome.runtime.sendMessage({ type: "agentEvent", event }).catch(() => {});
  }
  function appendMessage(role, value) {
    const bubble = document.createElement("div");
    bubble.dataset.role = role;
    bubble.textContent = String(value).slice(0, 1000);
    bubble.style.cssText = "align-self:" + (role === "user" ? "flex-end" : "flex-start") +
      ";max-width:92%;white-space:pre-wrap;overflow-wrap:anywhere;padding:8px 10px;border-radius:10px;background:" +
      (role === "user" ? "#285441" : "#202c31") + ";color:#edf7f1";
    transcript.append(bubble);
    if (role === "user")
      publishPanelEvent({ kind: "message", role, text: String(value).slice(0, 1000) });
    while (transcript.children.length > 18) transcript.firstElementChild.remove();
    transcript.scrollTop = transcript.scrollHeight;
  }
  function conversationGoal() {
    return chatHistory.map((entry) => (entry.role === "user" ? "Kullanıcı: " : "Asistan: ") + entry.text).join("\n").slice(-6000);
  }
  function formatError(value) {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
    if (value instanceof Error && value.message) return value.message.slice(0, 200);
    if (value && typeof value === "object") {
      for (const key of ["code", "message", "detail", "error"]) {
        const candidate = value[key];
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200);
        if (candidate && typeof candidate === "object" && candidate !== value) {
          const nested = formatError(candidate);
          if (nested !== "unknown_error") return nested;
        }
      }
      try { return JSON.stringify(value).slice(0, 200); } catch {}
    }
    return "unknown_error";
  }

  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    const message = chatInput.value.trim();
    if (!message || stopped || stopPending) return;
    // Keep secrets out of the history that accompanies every later request.
    if (sensitiveValue(message)) {
      chatInput.value = "";
      show("Mesaj gizli veya kişisel bilgi içeriyor; gönderilmedi.");
      return;
    }
    chatHistory.push({ role: "user", text: message });
    while (chatHistory.length > 8) chatHistory.shift();
    appendMessage("user", message);
    chatInput.value = "";
    latestSequence = ++sequence;
    pendingReason = "manual_refresh";
    dirtySince = Date.now();
    show("Mesaj sayfa bağlamıyla yerel modele gönderiliyor…");
    schedule(0);
  });
  const clearFeedbackIdentity = () => {
    delete host.dataset.feedbackId;
    delete host.dataset.feedbackSequence;
    delete host.dataset.sessionId;
    delete host.dataset.feedbackState;
    delete host.dataset.actionState;
    delete host.dataset.actionError;
    delete host.dataset.actionButtonX;
    delete host.dataset.actionButtonY;
    delete host.dataset.feedbackButtonX;
    delete host.dataset.feedbackButtonY;
  };
  const show = (message) => {
    clearFeedbackIdentity();
    if (adviceCard) {
      adviceCard.remove();
      adviceCard = null;
    }
    currentExecuteAction = null;
    currentFeedbackSender = null;
    currentAdviceEvent = null;
    statusLine.textContent = String(message).slice(0, 700);
    publishPanelEvent({ kind: "status", text: statusLine.textContent, invalidate: true });
  };
  function performAction(action, element) {
    if (!element?.isConnected || !element.getClientRects().length ||
        element.disabled || element.getAttribute("aria-disabled") === "true")
      throw new Error("stale_or_disabled_action_target");
    if (action.type === "fill") {
      const value = action.value;
      if (typeof value !== "string" || !value || value.length > 1000 ||
          hidden.has(element) || sensitiveValue(value) || element.readOnly)
        throw new Error("unsafe_fill_target");
      if (element instanceof HTMLInputElement) {
        if (!["text", "search", "url", "number"].includes(element.type))
          throw new Error("unsupported_input_type");
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (!setter) throw new Error("input_setter_unavailable");
        setter.call(element, value);
      } else if (element instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (!setter) throw new Error("textarea_setter_unavailable");
        setter.call(element, value);
      } else if (element instanceof HTMLSelectElement) {
        if (![...element.options].some((option) => option.value === value))
          throw new Error("select_option_missing");
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (!setter) throw new Error("select_setter_unavailable");
        setter.call(element, value);
      } else if (element.isContentEditable) {
        element.textContent = value;
      } else {
        throw new Error("unsupported_fill_target");
      }
      if ("value" in element && element.value !== value) throw new Error("fill_value_rejected");
      element.dispatchEvent(new InputEvent("input", {
        bubbles: true, inputType: "insertText", data: value
      }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    if (action.type === "click") {
      if (element.tagName === "A") {
        const destination = new URL(element.href);
        if (!["http:", "https:"].includes(destination.protocol))
          throw new Error("unsupported_navigation_target");
      } else if (element.type === "submit") {
        throw new Error("submit_requires_explicit_submit_action");
      }
      element.click();
      return;
    }
    if (action.type === "navigate") {
      if (element.tagName !== "A") throw new Error("invalid_navigation_target");
      const destination = new URL(element.href);
      if (!["http:", "https:"].includes(destination.protocol))
        throw new Error("unsupported_navigation_target");
      element.click();
      return;
    }
    if (action.type === "submit") {
      if (!((element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
            element.type === "submit" && element.form))
        throw new Error("invalid_submit_control");
      const destination = new URL(element.form.action || location.href, location.href);
      if (!["http:", "https:"].includes(destination.protocol))
        throw new Error("unsupported_form_destination");
      element.form.requestSubmit(element);
      return;
    }
    throw new Error("unsupported_action_type");
  }

  function showAdvice(data, snapshotFingerprint, pageOrigin, snapshotSlots) {
    clearFeedbackIdentity();
    currentAdviceEvent = { kind: "advice", advice: data.advice, risk: data.risk,
      action: data.action, advice_id: data.advice_id, sequence: data.sequence };
    delete host.dataset.navigationState;
    if (adviceCard) adviceCard.remove();
    adviceCard = document.createElement("section");
    adviceCard.style.cssText = "display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid #42665b;border-radius:10px;background:#17241f";
    host.dataset.feedbackId = data.advice_id;
    host.dataset.feedbackSequence = String(data.sequence);
    host.dataset.sessionId = sessionId;
    host.dataset.feedbackState = "pending";
    host.dataset.actionState = data.action.type === "none" ? "none" : "pending";

    const text = document.createElement("div");
    const actionText = data.action.type === "none" ? "" :
      ` Eylem önerisi: ${data.action.type}${data.action.value ? ` → ${data.action.value}` : ""}.`;
    text.textContent = `[${data.risk}] ${data.advice}${actionText}`;
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin-top:14px";
    const status = document.createElement("div");
    status.style.cssText = "margin-top:12px;padding-top:10px;border-top:1px solid #ffffff18;color:#a9bbb4;font-size:11px";
    const makeButton = (label) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.style.cssText = "border:1px solid #547a6a;border-radius:8px;padding:8px 12px;background:#20372f;color:#e4f8ee;font:600 12px system-ui;cursor:pointer;transition:background .15s";
      return button;
    };
    const helpful = makeButton("Yararlı");
    const notHelpful = makeButton("Yararlı değil");
    let actionButton = null;
    const updateControlPoints = () => {
      const feedbackRect = helpful.getBoundingClientRect();
      host.dataset.feedbackButtonX = String(feedbackRect.left + feedbackRect.width / 2);
      host.dataset.feedbackButtonY = String(feedbackRect.top + feedbackRect.height / 2);
      if (actionButton) {
        const actionRect = actionButton.getBoundingClientRect();
        host.dataset.actionButtonX = String(actionRect.left + actionRect.width / 2);
        host.dataset.actionButtonY = String(actionRect.top + actionRect.height / 2);
      }
    };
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
      if (result?.error) host.dataset.feedbackError = String(result.error).slice(0, 120);
      else delete host.dataset.feedbackError;
      status.textContent = result?.data?.recorded
        ? "Geri bildirimin kaydedildi."
        : "Geri bildirim kaydedilemedi.";
      currentAdviceEvent.feedback_state = result?.data?.recorded ? "recorded" : "failed";
      publishPanelEvent({ kind: "feedback", advice_id: data.advice_id,
        state: currentAdviceEvent.feedback_state });
    };
    currentFeedbackSender = send;
    helpful.addEventListener("click", (event) => { host.dataset.feedbackClickReceived = String(event.isTrusted); void send("helpful"); });
    notHelpful.addEventListener("click", () => { void send("not_helpful"); });

    if (data.action.type !== "none") {
      actionButton = makeButton("Uygula");
      const initialTarget = snapshotSlots.find((slot) => slot.id === data.action.target_slot_id);
      let armed = false;
      const executeAction = async (confirmed) => {
        if (actionButton.disabled) return;
        actionButton.disabled = true;
        host.dataset.actionState = "authorizing";
        publishPanelEvent({ kind: "action", state: "authorizing", detail: "Policy authorization" });
        status.textContent = confirmed
          ? "Yüksek riskli eylem için yetki doğrulanıyor…"
          : "Eylem risk politikası doğrulanıyor…";
        try {
          const authorization = await chrome.runtime.sendMessage({
            type: "authorizeAction",
            action: {
              origin: pageOrigin,
              session_id: sessionId,
              sequence: data.sequence,
              advice_id: data.advice_id,
              action_type: data.action.type,
              target_slot_id: data.action.target_slot_id,
              confirmed,
              high_risk_confirmed: confirmed,
            },
          }).catch(() => ({ error: "action_authorization_transport_failed" }));
          if (authorization?.data?.authorized !== true) {
            const code = String(authorization?.error || "action_not_authorized");
            if (!confirmed && code.includes("high_risk_confirmation_required")) {
              armed = false;
              actionButton.disabled = false;
              actionButton.textContent = "Uygula";
              host.dataset.actionState = "confirming";
              publishPanelEvent({ kind: "approval_required", sequence: data.sequence,
                detail: "Yüksek riskli eylem için açık onay gerekli." });
              status.textContent = "Yüksek riskli eylem. Devam etmek için açık onay gerekli.";
              updateControlPoints();
              return;
            }
            throw new Error(code);
          }
          const latest = scan();
          if (stopped || latestSequence !== data.sequence || location.origin !== pageOrigin ||
              fingerprint(latest) !== snapshotFingerprint)
            throw new Error("stale_action_after_authorization");
          const currentTarget = latest.find((slot) => slot.id === data.action.target_slot_id);
          const element = slotElements.get(data.action.target_slot_id);
          if (!currentTarget || !element || currentTarget.kind !== initialTarget?.kind ||
              currentTarget.role !== initialTarget?.role)
            throw new Error("action_target_changed");
          performAction(data.action, element);
          pendingActionVerification = {
            type: data.action.type,
            targetSlotId: data.action.target_slot_id,
            expectedValue: data.action.value,
            baselineTargetFingerprint: initialTarget?.full ?? null,
            expectedOutputSlotId: snapshotSlots.find((item) =>
              item.id === data.expected_output_slot)?.id ?? null,
            baselineExpectedOutputFingerprint: snapshotSlots.find((item) =>
              item.id === data.expected_output_slot)?.full ?? null,
            baselineUrl: location.href,
            startedAt: Date.now(),
            button: actionButton,
            status,
            refreshControls: updateControlPoints,
          };
          host.dataset.actionState = "verifying";
          publishPanelEvent({ kind: "action", state: "verifying", detail: "Eylem sonucu sayfada doğrulanıyor." });
          actionButton.textContent = "Sonuç doğrulanıyor…";
          status.textContent = "Eylem gönderildi; başarı bildirmeden önce sayfa yeniden gözlemleniyor…";
          updateControlPoints();
          scheduleVerification(0);
        } catch (error) {
          host.dataset.actionState = "failed";
          host.dataset.actionError = String(error.message || "action_failed").slice(0, 120);
          publishPanelEvent({ kind: "action", state: "failed", detail: host.dataset.actionError });
          status.textContent = "Eylem uygulanmadı: " + host.dataset.actionError;
          updateControlPoints();
        }
      };
      currentExecuteAction = executeAction;
      actionButton.addEventListener("click", (event) => {
        if (!event.isTrusted || actionButton.disabled) return;
        if (!armed) {
          armed = true;
          actionButton.textContent = "Onayla";
          status.textContent = "Yüksek riskli işlem. Devam etmek için tekrar onayla.";
          updateControlPoints();
          return;
        }
        void executeAction(true);
      });
      actions.append(actionButton);
      publishPanelEvent({ kind: "advice", advice: data.advice, risk: data.risk,
        action: data.action, advice_id: data.advice_id, sequence: data.sequence });
      void executeAction(false);

    }
    if (data.action.type === "none")
      publishPanelEvent({ kind: "advice", advice: data.advice, risk: data.risk,
        action: data.action, advice_id: data.advice_id, sequence: data.sequence });
    actions.append(helpful, notHelpful);
    adviceCard.append(text, actions, status);
    chatHistory.push({ role: "assistant", text: data.advice });
    while (chatHistory.length > 8) chatHistory.shift();
    appendMessage("assistant", data.advice);
    publishPanelEvent({ kind: "status", text: "Öneri hazır." });
    transcript.append(adviceCard);
    transcript.scrollTop = transcript.scrollHeight;
    updateControlPoints();
  }

  let selector = "";
  let lastOutputSignature = "[]";
  let changedAt = 0;
  let dirtySince = 0;
  let pendingReason = null;
  let sequence = Number.isSafeInteger(seededSessionState?.sequence) &&
    seededSessionState.sequence >= 0 ? seededSessionState.sequence : 0;
  let revision = Number.isSafeInteger(seededSessionState?.revision) &&
    seededSessionState.revision >= 0 ? seededSessionState.revision : 0;
  let latestSequence = sequence;
  let ageNewOnlyNext = false;
  let ageNewCommandOperationId = null;
  let lastTrustedInputAt = 0;
  const ageNewExecutedOperations = new Set();
  let lastRequestAt = 0;
  let failures = 0;
  let cooldownUntil = 0;
  let debounceTimer = 0;
  let verificationTimer = 0;
  let deadlineTimer = 0;
  let stopped = false;
  let requestInFlight = false;
  let inFlightSequence = 0;
  let pendingSince = 0;
  let stopPending = false;
  let lastObservedFingerprint = null;

  function updateStopButton(state) {
    stopButton.disabled = !requestInFlight || stopped;
    stopButton.textContent = "Durdur";
    host.dataset.inferenceState = state || (requestInFlight ? "running" : "idle");
    const rect = stopButton.getBoundingClientRect();
    host.dataset.stopButtonX = String(rect.left + rect.width / 2);
    host.dataset.stopButtonY = String(rect.top + rect.height / 2);
  }

  stopButton.addEventListener("click", async () => {
    if (!requestInFlight || stopped) return;
    const activeSequence = latestSequence;
    latestSequence = ++sequence;
    requestInFlight = false;
    pendingReason = null;
    clearTimeout(debounceTimer);
    clearTimeout(deadlineTimer);
    stopPending = true;
    chatInput.disabled = true;
    sendButton.disabled = true;
    host.dataset.stopPending = "true";
    host.dataset.composerDisabled = "true";
    updateStopButton("stopping");
    statusLine.textContent = "Model isteği durduruluyor; sayfa gözlemi açık kalacak…";
    const result = await chrome.runtime.sendMessage({
      type: "stop",
      session_id: sessionId,
      sequence: activeSequence,
    }).catch(() => ({ error: "stop_transport_failed" }));
    if (stopped) return;
    stopPending = false;
    chatInput.disabled = false;
    sendButton.disabled = false;
    delete host.dataset.stopPending;
    host.dataset.composerDisabled = "false";
    updateStopButton("idle");
    host.dataset.stopResult = result?.data?.stopped === true ? "confirmed" : "unconfirmed";
    statusLine.textContent = result?.data?.stopped === true
      ? "İstek durduruldu. Yeni mesaj gönderebilirsin."
      : "Durdurma daemon tarafından doğrulanamadı; bağlantıyı kontrol et.";
    publishPanelEvent({ kind: "status", text: statusLine.textContent });
    // Reconcile page mutations that arrived while the stop request was pending.
    schedule(0);
  });
  let pendingActionVerification = null;

  function slot(element, kind) {
    if (!slotIds.has(element)) slotIds.set(element, "slot-" + (++nextSlotId));
    slotElements.set(slotIds.get(element), element);
    const labelledBy = (element.getAttribute("aria-labelledby") || "").trim().split(/\s+/).filter(Boolean)
      .slice(0, 5).map((id) => document.getElementById(id))
      .filter(Boolean).map((node) => node.innerText || node.textContent || "").join(" ").trim();
    const associatedLabels = [...(element.labels || [])].map((labelElement) => {
      const clone = labelElement.cloneNode(true);
      clone.querySelectorAll("input,select,textarea,button,[contenteditable=true]").forEach((control) => control.remove());
      return (clone.innerText || clone.textContent || "").trim();
    }).filter(Boolean).join(" ");
    const label = (labelledBy || element.getAttribute("aria-label") || associatedLabels ||
      element.title || element.placeholder || element.name || element.id || element.innerText || element.tagName)
      .replace(/\s+/g, " ").trim().slice(0, 80);
    const role = kind === "action"
      ? (element.tagName === "A" ? "link" : (element.type === "submit" ? "submit" : "button"))
      : kind;
    const value = (kind === "input" ? element.value ?? element.innerText : element.innerText) || "";
    const semanticLabel = `${label} ${element.getAttribute("name") || ""} ${element.name} ${element.autocomplete}`;
    const semanticState = [];
    if (kind === "input" && (element.type === "checkbox" || element.type === "radio"))
      semanticState.push("checked=" + (element.checked ? "true" : "false"));
    if (kind === "input" && element instanceof HTMLSelectElement) {
      const selected = [...element.selectedOptions].map((option) =>
        option.index + ":" + option.textContent.trim().slice(0, 80) + ":" + option.value.slice(0, 80)).join("|");
      semanticState.push("selected=" + selected);
    }
    for (const attribute of ["required", "disabled", "aria-checked", "aria-expanded", "aria-selected"]) {
      const attributeValue = element.hasAttribute(attribute) ? element.getAttribute(attribute) : null;
      if ((attribute === "required" || attribute === "disabled") && element[attribute])
        semanticState.push(attribute + "=true");
      else if (attributeValue !== null)
        semanticState.push(attribute + "=" + attributeValue.slice(0, 80));
    }
    const semanticValue = [...semanticState, value].filter(Boolean).join("; ");
    if (element.type === "password" || PERSONAL_INPUT_TYPES.has(String(element.type).toLowerCase()) ||
        SECRET.test(semanticLabel) ||
        PERSONAL.test(semanticLabel) || sensitiveValue(label) ||
        /^(current-password|new-password|one-time-code|cc-number|cc-csc)$/i.test(element.autocomplete) ||
        sensitiveValue(value)) {
      hidden.add(element);
    }
    const normalized = semanticValue.replace(/\s+/g, " ").trim().slice(0, 100000);
    // Link destinations remain local; form semantics travel in the existing bounded slot text.
    const fingerprintValue = hidden.has(element)
      ? semanticState.join("; ")
      : (kind === "action" && role === "link" ? normalized + "\u0000" + element.href : normalized);
    return {
      id: slotIds.get(element),
      kind,
      role,
      label: sensitiveValue(label) ? "[REDACTED]" : label,
      text: hidden.has(element) ? "[REDACTED]" :
        normalized.length > 300 ? normalized.slice(0, 100) + " … " + normalized.slice(-200) : normalized,
      rawValue: hidden.has(element) ? "" : value.replace(/\s+/g, " ").trim(),
      full: fingerprintValue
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
    const slots = [
      ...pick('input:not([type=hidden]):not([type=button]):not([type=submit]),textarea,select,[contenteditable="true"]', "input"),
      ...pick("[aria-live],[role=status],[role=alert],[role=log],output,h1" + extra, "output"),
      ...pick('button,[role="button"],a[href],input[type=button],input[type=submit]', "action")
    ];
    const activeIds = new Set(slots.map((item) => item.id));
    for (const id of slotElements.keys()) if (!activeIds.has(id)) slotElements.delete(id);
    return slots;
  }

  const fingerprint = (slots) =>
    JSON.stringify(slots.map(({ id, kind, role, label, full }) => [id, kind, role, label, full]));
  const outputFingerprint = (slots) =>
    fingerprint(slots.filter((item) => item.kind === "output"));

  function scheduleVerification(delay = 0) {
    if (stopped || stopPending || !pendingActionVerification) return;
    clearTimeout(verificationTimer);
    verificationTimer = setTimeout(verifyPendingAction, delay);
  }

  function verifyPendingAction() {
    if (stopped || stopPending || !pendingActionVerification) return;
    const pending = pendingActionVerification;
    try {
      const slots = scan();
      const currentTarget = slots.find((item) => item.id === pending.targetSlotId);
      const targetChanged = !!currentTarget &&
        currentTarget.full !== pending.baselineTargetFingerprint;
      const targetRemoved = !currentTarget;
      const expectedOutput = pending.expectedOutputSlotId
        ? slots.find((item) => item.id === pending.expectedOutputSlotId)
        : null;
      const outputChanged = !!expectedOutput &&
        expectedOutput.full !== pending.baselineExpectedOutputFingerprint;
      const outputRemoved = !!pending.expectedOutputSlotId && !expectedOutput;
      const navigated = location.href !== pending.baselineUrl;
      const observedEffect = targetChanged || targetRemoved || outputChanged || outputRemoved || navigated;
      host.dataset.verificationTick = String(Date.now());
      host.dataset.verificationTargetFound = String(!!currentTarget);
      host.dataset.verificationTargetChanged = String(targetChanged);
      host.dataset.verificationOutputFound = String(!!expectedOutput);
      host.dataset.verificationOutputChanged = String(outputChanged);
      host.dataset.verificationObservedEffect = String(observedEffect);
      const filled = pending.type === "fill" &&
        currentTarget?.rawValue ===
          String(pending.expectedValue).replace(/\s+/g, " ").trim();
      if (filled || (pending.type !== "fill" && observedEffect)) {
        host.dataset.actionState = "executed";
        publishPanelEvent({ kind: "action", state: "executed", detail: "Eylem sonucu doğrulandı." });
        delete host.dataset.actionError;
        if (pending.button?.isConnected) pending.button.textContent = "Doğrulandı";
        pending.status.textContent = "Sayfa yeniden gözlemlendi; eylem sonucu doğrulandı.";
        pending.refreshControls?.();
        pendingActionVerification = null;
        lastOutputSignature = outputFingerprint(slots);
        lastObservedFingerprint = fingerprint(slots);
        if (ageNewOnlyNext) schedule(0);
        return;
      }
      if (Date.now() - pending.startedAt >= 5000) {
        host.dataset.actionState = "unverified";
        publishPanelEvent({ kind: "action", state: "unverified", detail: "Sonuç doğrulanamadı." });
        host.dataset.actionError = "result_not_observed";
        pending.status.textContent = "Eylem sonucu sayfada doğrulanamadı; başarı varsayılmadı.";
        pendingActionVerification = null;
        if (ageNewOnlyNext) schedule(0);
        return;
      }
    } catch (error) {
      host.dataset.verificationError = String(error?.message || "verification_failed").slice(0, 120);
    }
    scheduleVerification(250);
  }

  function schedule(delay = 180) {
    if (stopped || stopPending) return;
    if (pendingActionVerification) {
      scheduleVerification(delay);
      return;
    }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(evaluate, delay);
  }

  function scheduleAgeNewObservationOnly() {
    if (stopped || stopPending) return;
    ageNewOnlyNext = true;
    pendingReason = "manual_refresh";
    dirtySince = Date.now();
    schedule(0);
  }

  function dispatchAgeNewCommand(command) {
    const safeId = /^[A-Za-z0-9._:-]{1,128}$/;
    const validPositive = (value) => Number.isSafeInteger(value) && value > 0;
    if (!command || typeof command !== "object" || Array.isArray(command) ||
        !safeId.test(command.operation_id || "") || !safeId.test(command.action_id || "") ||
        !safeId.test(command.observation_id || "") ||
        !/^chrome-tab-[0-9]{1,12}$/.test(command.tab_id || "") ||
        !/^chrome-document-[A-Za-z0-9._:-]{1,112}$/.test(command.page_id || "") ||
        command.browser_session_id !== sessionId ||
        !/^[a-f0-9]{64}$/.test(command.expected_snapshot_hash || "") ||
        command.expected_sequence !== latestSequence || command.expected_revision !== revision ||
        command.origin !== location.origin ||
        command.action_kind !== "click" || command.risk_level !== "high" ||
        !/^slot-[1-9][0-9]{0,5}$/.test(command.target_ref || "") ||
        !command.task_id || !command.agent_id || !command.task_lease_id ||
        !validPositive(command.task_fencing_token) ||
        !command.resource_id || !command.resource_lease_id ||
        !validPositive(command.resource_fencing_token) ||
        !command.policy_decision_id || !command.idempotency_key ||
        !command.confirmation_ref ||
        !command.arguments || typeof command.arguments !== "object" ||
        Array.isArray(command.arguments) || Object.keys(command.arguments).length !== 0 ||
        !Number.isFinite(Date.parse(command.deadline)) || Date.parse(command.deadline) <= Date.now() ||
        !Number.isFinite(Date.parse(command.observed_at)) ||
        lastTrustedInputAt > Date.parse(command.observed_at))
      throw new Error("invalid_or_stale_age_new_command");

    if (pendingActionVerification || ageNewCommandOperationId)
      throw new Error("browser_action_in_progress");
    if (ageNewExecutedOperations.has(command.operation_id))
      throw new Error("duplicate_age_new_operation");

    const currentSlots = scan();
    const targetSlot = currentSlots.find((item) => item.id === command.target_ref);
    const target = slotElements.get(command.target_ref);
    if (!targetSlot || targetSlot.kind !== "action" || targetSlot.role !== "button" ||
        !target || hidden.has(target) || target.tagName === "A" || target.type === "submit")
      throw new Error("browser_target_not_clickable");

    ageNewCommandOperationId = command.operation_id;
    ageNewExecutedOperations.add(command.operation_id);
    if (ageNewExecutedOperations.size > 256)
      ageNewExecutedOperations.delete(ageNewExecutedOperations.values().next().value);
    try {
      performAction({ type: "click" }, target);
    } catch {
      return { state: "outcome_unknown", error_code: "browser_action_dispatch_exception" };
    }
    scheduleAgeNewObservationOnly();
    return { state: "dispatched" };
  }

  async function evaluate() {
    if (stopped || stopPending) return;
    const slots = scan();
    const outputState = outputFingerprint(slots);
    const pageState = fingerprint(slots);
    const now = Date.now();
    let actionVerificationFinished = false;
    if (lastObservedFingerprint !== null && pageState !== lastObservedFingerprint &&
        !pendingReason && !pendingActionVerification) {
      pendingReason = "manual_refresh";
      dirtySince = now;
    }
    lastObservedFingerprint = pageState;

    if (pendingActionVerification) {
      const pending = pendingActionVerification;
      const currentTarget = slots.find((item) => item.id === pending.targetSlotId);
      const targetChanged = !!currentTarget &&
        currentTarget.full !== pending.baselineTargetFingerprint;
      const targetRemoved = !currentTarget;
      const expectedOutput = pending.expectedOutputSlotId
        ? slots.find((item) => item.id === pending.expectedOutputSlotId)
        : null;
      const outputChanged = !!expectedOutput &&
        expectedOutput.full !== pending.baselineExpectedOutputFingerprint;
      const outputRemoved = !!pending.expectedOutputSlotId && !expectedOutput;
      const navigated = location.href !== pending.baselineUrl;
      const observedEffect = targetChanged || targetRemoved || outputChanged || outputRemoved || navigated;
      host.dataset.verificationTick = String(Date.now());
      host.dataset.verificationTargetFound = String(!!currentTarget);
      host.dataset.verificationTargetChanged = String(targetChanged);
      host.dataset.verificationOutputFound = String(!!expectedOutput);
      host.dataset.verificationOutputChanged = String(outputChanged);
      host.dataset.verificationObservedEffect = String(observedEffect);
      const filled = pending.type === "fill" &&
        currentTarget?.rawValue ===
          String(pending.expectedValue).replace(/\s+/g, " ").trim();
      if (filled || (pending.type !== "fill" && observedEffect)) {
        host.dataset.actionState = "executed";
        publishPanelEvent({ kind: "action", state: "executed", detail: "Eylem sonucu doğrulandı." });
        delete host.dataset.actionError;
        if (pending.button?.isConnected) pending.button.textContent = "Doğrulandı";
        pending.status.textContent = "Sayfa yeniden gözlemlendi; eylem sonucu doğrulandı.";
        // Verification changes the action button label and can reflow the
        // feedback controls. Refresh their hit-test coordinates before the
        // user interacts with the feedback buttons.
        pending.refreshControls?.();
        pendingActionVerification = null;
        actionVerificationFinished = true;
        // The fresh scan already includes the verified action result. Treat
        // that state as observed so it does not immediately replace the
        // advice/feedback card with a redundant follow-up request.
        lastOutputSignature = outputState;
      } else if (now - pending.startedAt < 5000) {
        pending.status.textContent = "Sayfa sonucu bekleniyor; henüz başarı doğrulanmadı…";
        scheduleVerification(250);
        return;
      } else {
        host.dataset.actionState = "unverified";
        publishPanelEvent({ kind: "action", state: "unverified", detail: "Sonuç doğrulanamadı." });
        host.dataset.actionError = "result_not_observed";
        pending.status.textContent = "Eylem sonucu sayfada doğrulanamadı; başarı varsayılmadı.";
        pendingActionVerification = null;
        actionVerificationFinished = true;
      }
    }

    if (outputState !== lastOutputSignature) {
      lastOutputSignature = outputState;
      changedAt = now;
      if (!dirtySince) {
        dirtySince = now;
        clearTimeout(deadlineTimer);
        deadlineTimer = setTimeout(() => schedule(0), 8000);
      }
      if (pendingReason !== "form_submit") pendingReason = "output_change";
      if (!pendingActionVerification && !actionVerificationFinished)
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
    const currentRevision = ++revision;
    latestSequence = currentSequence;
    lastRequestAt = now;
  function detectConversationReference() {
    const roots = [...document.querySelectorAll("main,[role=\"main\"]")]
      .filter((element) => element.getClientRects().length > 0);
    if (roots.length !== 1) return null;
    const root = roots[0];
    const markers = [
      "data-conversation-id", "data-thread-id", "data-chat-id", "data-conv-id"
    ];
    const values = new Set();
    for (const element of [root, ...root.querySelectorAll(markers.map((name) => "[" + name + "]").join(","))]) {
      if (!element.getClientRects().length) continue;
      for (const marker of markers) {
        const value = element.getAttribute(marker);
        if (value === null) continue;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) return null;
        values.add(value);
      }
    }
    return values.size === 1 ? values.values().next().value : null;
  }

    const conversationRef = detectConversationReference();
    const page = {
      origin: location.origin,
      page_url: location.href,
      session_id: sessionId,
      sequence: currentSequence,
      revision: currentRevision,
      reason,
      ...(conversationRef ? { conversation_ref: conversationRef } : {}),
      ...(chatHistory.length ? { goal: conversationGoal() } : {}),
      slots: slots.map(({ full, rawValue, ...item }) => item)
    };

    const ageNewOnly = ageNewOnlyNext;
    ageNewOnlyNext = false;
    if (ageNewOnly) {
      requestInFlight = false;
      updateStopButton("idle");
      const response = await chrome.runtime.sendMessage({
        type: "ageNewObserveOnly", page,
      }).catch((error) => ({ error: error.message }));
      if (response?.error) host.dataset.ageNewObservationError = String(response.error).slice(0, 120);
      else delete host.dataset.ageNewObservationError;
      lastOutputSignature = outputState;
      lastObservedFingerprint = pageState;
      pendingReason = null;
      dirtySince = 0;
      clearTimeout(deadlineTimer);
      return;
    }

    requestInFlight = true;
    inFlightSequence = currentSequence;
    updateStopButton("running");
    const response = await chrome.runtime.sendMessage({ type: "advise", page })
      .catch((error) => ({ error: error.message }));
    // A superseded response must not disable Stop for the newer request.
    if (inFlightSequence === currentSequence) {
      requestInFlight = false;
      updateStopButton("idle");
    }
    if (stopped || currentSequence !== latestSequence) return;

    if (response?.data?.pending) {
      // The daemon may have nothing new to analyse; do not poll forever.
      pendingSince ||= Date.now();
      if (Date.now() - pendingSince >= 20000) {
        pendingSince = 0;
        dirtySince = 0;
        clearTimeout(deadlineTimer);
        show("Yeni öneri üretilecek bir değişiklik bulunamadı.");
        return;
      }
      pendingReason = reason;
      schedule(800);
      return;
    }
    pendingSince = 0;
    // The daemon's secret filter is stricter than ours: drop the history it
    // rejected, otherwise every following request fails the same way.
    if (String(response?.error).startsWith("sensitive_goal")) {
      chatHistory.length = 0;
      dirtySince = 0;
      clearTimeout(deadlineTimer);
      show("Görev veya sohbet geçmişi gizli bilgi içeriyor; geçmiş temizlendi. Mesajı gizli bilgi olmadan yeniden yaz.");
      return;
    }
    if (response?.error || !response?.data ||
        typeof response.data.advice !== "string" ||
        !["low", "medium", "high"].includes(response.data.risk) ||
        typeof response.data.advice_id !== "string" ||
        !/^[a-f0-9]{32}$/.test(response.data.advice_id) ||
        response.data.sequence !== currentSequence ||
        !response.data.action || !["none", "click", "fill", "submit", "navigate"].includes(response.data.action.type)) {
      failures += 1;
      pendingReason = reason;
      if (failures >= 3) cooldownUntil = Date.now() + Math.min(120000, 5000 * (2 ** (failures - 3)));
      const detail = response?.error ?? response?.detail ?? "invalid_response";
      show("Danışman hatası: " + formatError(detail));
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
    showAdvice(response.data, snapshotFingerprint, page.origin, slots);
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
    attributeFilter: ["aria-label", "aria-live", "aria-labelledby", "aria-controls", "aria-checked", "aria-expanded", "aria-selected", "role", "value", "placeholder", "required", "disabled", "checked", "selected", "multiple"]
  });

  const notifyAgeNewCommandInterference = () => {
    if (!ageNewCommandOperationId) return;
    const operationId = ageNewCommandOperationId;
    ageNewCommandOperationId = null;
    chrome.runtime.sendMessage({
      type: "ageNewCommandInterference", operation_id: operationId,
    }).catch(() => {});
  };
  const onAgeNewPhysicalInput = (event) => {
    if (!event.isTrusted || host.contains(event.target)) return;
    lastTrustedInputAt = Date.now();
    notifyAgeNewCommandInterference();
  };
  const onInput = (event) => {
    // Synthetic input/change events are emitted by performAction after an
    // authorized fill. They are not manual user edits; verification schedules
    // its own fresh observation and must not invalidate the current advice.
    if (!event.isTrusted || host.contains(event.target)) return;
    lastTrustedInputAt = Date.now();
    notifyAgeNewCommandInterference();
    if (pendingActionVerification) {
      pendingActionVerification.status.textContent =
        "Doğrulama sırasında kullanıcı sayfaya müdahale etti; eylem sonucu belirsiz.";
      host.dataset.actionState = "unverified";
      host.dataset.actionError = "verification_interrupted_by_user";
      pendingActionVerification = null;
    }
    pendingReason = "manual_refresh";
    dirtySince = Date.now();
    schedule(350);
  };
  const onSubmit = (event) => {
    // Agent-triggered requestSubmit() is untrusted. Its result is handled by
    // action verification, not as a second user-initiated form submission.
    if (!event.isTrusted || host.contains(event.target)) return;
    pendingReason = "form_submit";
    dirtySince = Date.now();
    schedule(0);
  };
  const onPageHide = () => stop();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === "ageNewRefreshObservation") {
      scheduleAgeNewObservationOnly();
      return;
    }
    if (message?.type === "ageNewExecuteCommand") {
      let result;
      try {
        result = dispatchAgeNewCommand(message.command);
      } catch (error) {
        const raw = String(error?.message || "age_new_command_rejected");
        result = {
          state: "not_dispatched",
          error_code: /^[a-z][a-z0-9_]{0,63}$/.test(raw)
            ? raw : "age_new_command_rejected",
        };
      }
      sendResponse(result);
      return;
    }
    if (message?.type === "ageNewCommandResultReceived") {
      if (message.operation_id === ageNewCommandOperationId)
        ageNewCommandOperationId = null;
      return;
    }
    if (message?.type === "sidePanelReady") {
      publishPanelEvent({ kind: "snapshot", has_history: chatHistory.length > 0 });
      publishPanelEvent({ kind: "ready", url: location.href });
      const restoredHistory = currentAdviceEvent && chatHistory.at(-1)?.role === "assistant"
        ? chatHistory.slice(0, -1) : chatHistory;
      for (const entry of restoredHistory)
        publishPanelEvent({ kind: "message", role: entry.role, text: entry.text });
      if (currentAdviceEvent) publishPanelEvent(currentAdviceEvent);
      publishPanelEvent({ kind: "status", text: statusLine.textContent || (stopped
        ? "Bu sekmenin gözlemcisi durdurulmuş."
        : "Aktif sekme gözlemleniyor. Yerel daemon, görev gönderildiğinde kullanılır.") });
      return;
    }
    if (message?.type === "sidePanelPrompt") {
      if (typeof message.text !== "string" || !message.text.trim() || message.text.length > 1000) return;
      chatInput.value = message.text;
      composer.requestSubmit();
      return;
    }
    if (message?.type === "sidePanelStop") {
      if (requestInFlight && !stopped) stopButton.click();
      return;
    }
    if (message?.type === "sidePanelConfirmAction") {
      if (!Number.isSafeInteger(message.sequence) || message.sequence !== latestSequence ||
          !currentAdviceEvent || message.sequence !== currentAdviceEvent.sequence ||
          message.advice_id !== currentAdviceEvent.advice_id) return;
      if (typeof currentExecuteAction === "function") void currentExecuteAction(true);
      return;
    }
    if (message?.type === "sidePanelFeedback") {
      if (!Number.isSafeInteger(message.sequence) || message.sequence !== latestSequence ||
          !currentAdviceEvent || message.sequence !== currentAdviceEvent.sequence ||
          message.advice_id !== currentAdviceEvent.advice_id ||
          !["helpful", "not_helpful"].includes(message.rating)) return;
      if (typeof currentFeedbackSender === "function") void currentFeedbackSender(message.rating);
      return;
    }
    if (message?.type !== "spaNavigation" || typeof message.url !== "string") return;
    let navigationUrl;
    try { navigationUrl = new URL(message.url); }
    catch { return; }
    if (navigationUrl.origin !== location.origin || navigationUrl.href !== location.href) return;
    latestSequence = ++sequence;
    pendingReason = "manual_refresh";
    dirtySince = Date.now();
    show("Sayfa adresi değişti; önceki öneri geçersiz kılındı. Yeni öneri hazırlanıyor…");
    host.dataset.navigationState = "invalidated";
    schedule(0);
  });

  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onInput, true);
  document.addEventListener("submit", onSubmit, true);
  document.addEventListener("pointerdown", onAgeNewPhysicalInput, true);
  document.addEventListener("keydown", onAgeNewPhysicalInput, true);
  window.addEventListener("pagehide", onPageHide, { once: true });

  function stop() {
    if (stopped) return;
    stopped = true;
    requestInFlight = false;
    updateStopButton("idle");
    chrome.runtime.sendMessage({ type: "stop", session_id: sessionId, sequence: latestSequence }).catch(() => {});
    observer.disconnect();
    widgetLayoutObserver.disconnect();
    clearTimeout(debounceTimer);
    clearTimeout(verificationTimer);
    clearTimeout(deadlineTimer);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("change", onInput, true);
    document.removeEventListener("submit", onSubmit, true);
    document.removeEventListener("pointerdown", onAgeNewPhysicalInput, true);
    document.removeEventListener("keydown", onAgeNewPhysicalInput, true);
    host.remove();
    delete window.__slotAgent;
  }

  window.__slotAgent = stop;
  publishPanelEvent({ kind: "ready", url: location.href });
  show("Slot Danışmanı olay tabanlı gözlemde…");
  chrome.runtime.sendMessage({ type: "config" }).then((result) => {
    if (result?.data) selector = result.data.selector || "";
    schedule(0);
  }).catch(() => schedule(0));
  schedule(0);
})();
