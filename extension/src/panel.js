const $ = (id) => document.getElementById(id);
let port = null;
let activeTabId = null;
// Keep identity in this document's JavaScript realm. Chromium shares
// extension-page sessionStorage/window.name across native Side Panel contexts,
// so neither is a safe per-panel key. The in-memory ID survives service-worker
// restarts because the panel document remains alive while its Port reconnects.
const panelInstanceId = crypto.randomUUID();
document.documentElement.dataset.panelInstanceId = panelInstanceId;
let busy = false;
let contextLifecycleState = "unknown";
let contextCommandInFlight = false;

function setConnection(state, text) {
  $("connection").dataset.state = state;
  $("connection").textContent = text;
}
function setStatus(text, state = "ready") {
  $("statusText").textContent = String(text || "").slice(0, 700);
  $("statusDot").dataset.state = state;
  $("stop").disabled = !busy;
}

function renderContextStatus(status = {}) {
  contextCommandInFlight = false;
  const state = status.state || "unknown";
  contextLifecycleState = state;
  const labels = {
    unknown: "Bilinmiyor",
    unlinked: "Bu sekme bağlı değil",
    active: "Bu sekme bağlı",
    pending: "İşlem bekliyor",
  };
  $("contextState").textContent = labels[state] || "Bilinmiyor";
  const available = status.available !== false;
  $("contextStart").textContent = state === "unlinked" ? "Bu Context'e bağla" : "Başlat";
  $("contextStart").disabled = !available || !Number.isInteger(activeTabId) || state === "active" || state === "pending";
  $("contextReset").disabled = !available || !Number.isInteger(activeTabId) || state !== "active";
  $("contextEnd").disabled = !available || !Number.isInteger(activeTabId) || state !== "active";
  $("contextRetry").hidden = state !== "pending";
  $("contextRetry").disabled = !available || !Number.isInteger(activeTabId);
  const pending = status.pending_signal;
  const pendingLabels = { started: "başlatma", reset: "sıfırlama", terminated: "sonlandırma" };
  $("contextHelp").textContent = !available
    ? "Context kontrolleri için Ayarlar bölümünde Age New gözlem aktarımını etkinleştirip pairing bilgilerini gir."
    : state === "pending"
      ? (pendingLabels[pending] || "Context") + " işlemi sunucudan doğrulanana kadar bekliyor. Aynı işlem güvenle yeniden denenebilir."
    : state === "unlinked"
      ? "Aktif bir Context var; bu sekmenin aynı lineage'e katılması için açıkça bağla. Diğer sekmeler otomatik ilişkilendirilmez."
      : state === "active"
        ? "Context aktif. Yalnızca açıkça bağlanan sekmeler bu lineage'e gözlem ekler."
        : "Context bilinmiyor. Başlatma, sıfırlama ve sonlandırma yalnızca bu paneldeki açık kullanıcı işlemleriyle yapılır.";
}
function appendMessage(role, text) {
  const welcome = $("transcript").querySelector(".welcome");
  welcome?.remove();
  const node = document.createElement("div");
  node.className = "message " + (role === "user" ? "user" : "assistant");
  node.textContent = String(text).slice(0, 1000);
  $("transcript").append(node);
  $("transcript").scrollTop = $("transcript").scrollHeight;
}
function appendSystem(text) {
  const node = document.createElement("div");
  node.className = "message system";
  node.textContent = String(text).slice(0, 700);
  $("transcript").append(node);
  $("transcript").scrollTop = $("transcript").scrollHeight;
}
function sendCommand(command, extra = {}) {
  if (!Number.isInteger(activeTabId)) {
    setStatus("Aktif sekme bulunamadı.", "error");
    return;
  }
  if (!port) {
    setStatus("Arka plan bağlantısı yeniden kuruluyor…", "busy");
    return;
  }
  port.postMessage({ type: "panelCommand", tabId: activeTabId, command, ...extra });
}

function sendContextCommand(command) {
  if (contextCommandInFlight) return;
  if (!port || !Number.isInteger(activeTabId)) {
    sendCommand(command);
    return;
  }
  contextCommandInFlight = true;
  for (const id of ["contextStart", "contextReset", "contextEnd", "contextRetry"])
    $(id).disabled = true;
  sendCommand(command);
}
async function refreshTab() {
  setConnection("connecting", "Bağlanıyor");
  if (!port) return;
  let extensionTabWindowId = null;
  try {
    const currentTab = await chrome.tabs.getCurrent();
    if (Number.isInteger(currentTab?.windowId)) extensionTabWindowId = currentTab.windowId;
  } catch {}
  if (port) port.postMessage({ type: "getActiveTab", panelInstanceId, extensionTabWindowId });
}
function connectPort() {
  try {
    port = chrome.runtime.connect({ name: "age-work-sidepanel" });
    port.onMessage.addListener(handlePortMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      setConnection("connecting", "Yeniden bağlanıyor");
      window.setTimeout(connectPort, 1000);
    });
    refreshTab();
  } catch {
    port = null;
    setConnection("error", "Yeniden bağlanıyor");
    window.setTimeout(connectPort, 1500);
  }
}
function renderAdvice(event) {
  $("transcript").querySelector(".welcome")?.remove();
  $("transcript").querySelectorAll(".approval button, .feedback-controls button")
    .forEach((button) => { button.disabled = true; });
  const card = document.createElement("section");
  card.className = "advice";
  card.dataset.adviceId = event.advice_id;
  const head = document.createElement("div");
  head.className = "advice-head";
  const label = document.createElement("span");
  label.textContent = "Age_work önerisi";
  const risk = document.createElement("span");
  risk.className = "risk " + event.risk;
  risk.textContent = event.risk + " risk";
  head.append(label, risk);
  const body = document.createElement("div");
  body.textContent = event.advice;
  card.append(head, body);
  if (event.action?.type && event.action.type !== "none") {
    const state = document.createElement("div");
    state.className = "action-state";
    state.textContent = event.risk === "high"
      ? "Eylem, açık onay verilene kadar bekletilir."
      : "Eylem deterministic risk politikasıyla yetkilendirilir.";
    card.append(state);
    if (event.risk === "high") {
      const approval = document.createElement("div");
      approval.className = "approval";
      const explanation = document.createElement("p");
      explanation.textContent = "Yüksek riskli işlem. Devam etmek için açık onayın gerekiyor.";
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.textContent = "Eylemi onayla";
      confirm.addEventListener("click", () => {
        confirm.disabled = true;
        sendCommand("sidePanelConfirmAction", { sequence: event.sequence, advice_id: event.advice_id });
      });
      approval.append(explanation, confirm);
      card.append(approval);
    }
  }
  const feedback = document.createElement("div");
  feedback.className = "feedback-controls";
  const helpful = document.createElement("button");
  helpful.type = "button";
  helpful.textContent = "Yararlı";
  helpful.disabled = event.feedback_state === "recorded";
  const notHelpful = document.createElement("button");
  notHelpful.type = "button";
  notHelpful.textContent = "Yararlı değil";
  notHelpful.disabled = event.feedback_state === "recorded";
  const submitFeedback = (rating) => {
    helpful.disabled = true;
    notHelpful.disabled = true;
    sendCommand("sidePanelFeedback", { sequence: event.sequence, advice_id: event.advice_id, rating });
  };
  helpful.addEventListener("click", () => submitFeedback("helpful"));
  notHelpful.addEventListener("click", () => submitFeedback("not_helpful"));
  feedback.append(helpful, notHelpful);
  card.append(feedback);
  $("transcript").append(card);
  $("transcript").scrollTop = $("transcript").scrollHeight;
}
function handlePortMessage(message) {
  if (message?.type === "activeTab") {
    const nextTabId = Number.isInteger(message.tabId) ? message.tabId : null;
    if (activeTabId !== null && nextTabId !== activeTabId) {
      $("transcript").replaceChildren();
      appendSystem("Aktif sekme değişti. Yeni sayfa bağlamı bekleniyor.");
    }
    activeTabId = nextTabId;
    $("scopeText").dataset.tabId = activeTabId === null ? "" : String(activeTabId);
    $("scopeText").dataset.windowId = Number.isInteger(message.windowId) ? String(message.windowId) : "";
    $("scopeText").dataset.documentId = typeof message.documentId === "string" ? message.documentId : "";
    $("send").disabled = activeTabId === null || !$("message").value.trim();
    if (activeTabId === null) {
      setConnection("error", "Sekme yok");
      setStatus("Etkin bir tarayıcı sekmesi bulunamadı.", "error");
      return;
    }
    busy = false;
    $("stop").disabled = true;
    $("scopeText").textContent = "Aktif sekme · yerel sayfa bağlamı";
    setConnection("connecting", "Sayfa bağlanıyor");
    setStatus("Sayfa gözlemcisi doğrulanıyor…", "busy");
    sendCommand("sidePanelReady");
    sendCommand("sidePanelContextStatus");
    return;
  }
  if (message?.type === "contextLifecycleStatus" && message.tabId === activeTabId) {
    renderContextStatus(message.status);
    return;
  }
  if (message?.type === "contextLifecycleError" && message.tabId === activeTabId) {
    renderContextStatus(message.status);
    $("contextHelp").textContent = "Context işlemi başarısız: " + String(message.error || "unknown_error").slice(0, 160);
    return;
  }
  if (message?.type === "commandError" && message.tabId === activeTabId) {
    if (String(message.command || "").startsWith("sidePanelContext")) {
      $("contextHelp").textContent = "Context kontrolü başarısız: " + String(message.error || "unknown_error").slice(0, 160);
      return;
    }
    setConnection("error", "Sayfa erişimi yok");
    setStatus("Bu sekmeye erişim izni yok veya gözlemci başlatılamadı. Bu sekmede uzantı simgesine tıklayarak erişim izni ver ve yeniden dene.", "error");
    return;
  }
  if (message?.type !== "agentEvent" || message.tabId !== activeTabId) return;
  const event = message.event;
  if (event?.kind === "snapshot") {
    if (event.has_history) $("transcript").replaceChildren();
  } else if (event?.kind === "ready") {
    setConnection("ready", "Sekme bağlı");
    $("scopeText").textContent = event.url ? new URL(event.url).host : "Aktif sekme";
  } else if (event?.kind === "status") {
    if (event.invalidate)
      $("transcript").querySelectorAll(".approval button, .feedback-controls button")
        .forEach((button) => { button.disabled = true; });
    const text = event.text || "";
    busy = /gönderiliyor|hazırlanıyor|bekleniyor|durduruluyor|doğrulanıyor/i.test(text);
    setStatus(text, busy ? "busy" : "ready");
  } else if (event?.kind === "message") {
    appendMessage(event.role, event.text);
    if (event.role === "assistant") {
      busy = false;
      $("stop").disabled = true;
    }
  } else if (event?.kind === "advice") {
    renderAdvice(event);
  } else if (event?.kind === "approval_required") {
    appendSystem(event.detail || "Açık kullanıcı onayı gerekli.");
  } else if (event?.kind === "feedback") {
    const card = [...$("transcript").querySelectorAll(".advice")]
      .find((item) => item.dataset.adviceId === event.advice_id);
    if (card) card.querySelectorAll(".feedback-controls button")
      .forEach((button) => { button.disabled = event.state === "recorded"; });
    appendSystem(event.state === "recorded" ? "Geri bildirimin kaydedildi." : "Geri bildirim kaydedilemedi.");
  } else if (event?.kind === "action") {
    const stateLabels = {
      authorizing: "Eylem güvenlik politikası tarafından denetleniyor…",
      verifying: "Eylem sonucu sayfada doğrulanıyor…",
      executed: "Eylem sonucu doğrulandı.",
      unverified: "Eylem sonucu doğrulanamadı; başarı varsayılmadı.",
      failed: "Eylem başarısız: " + (event.detail || "unknown_error"),
    };
    const label = stateLabels[event.state] || event.detail || event.state;
    appendSystem(label);
    if (["executed", "unverified", "failed"].includes(event.state)) busy = false;
    setStatus(label, event.state === "failed" || event.state === "unverified" ? "error" : "ready");
  }
}
$("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = $("message").value.trim();
  if (!text || !Number.isInteger(activeTabId)) return;
  sendCommand("sidePanelPrompt", { text });
  $("message").value = "";
  $("message").focus();
  busy = true;
  setStatus("Mesaj yerel modele gönderiliyor…", "busy");
});
$("message").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !event.repeat) {
    event.preventDefault();
    $("composer").requestSubmit();
  }
});
$("message").addEventListener("input", () => {
  $("send").disabled = !activeTabId || !$("message").value.trim();
  $("message").style.height = "auto";
  $("message").style.height = Math.min($("message").scrollHeight, 150) + "px";
});
$("stop").addEventListener("click", () => {
  if (!busy) return;
  sendCommand("sidePanelStop");
  setStatus("Durdurma isteği gönderildi…", "busy");
});

$("contextStart").addEventListener("click", () => sendContextCommand(
  contextLifecycleState === "unlinked" ? "sidePanelContextJoin" : "sidePanelContextStart",
));
$("contextReset").addEventListener("click", () => sendContextCommand("sidePanelContextReset"));
$("contextEnd").addEventListener("click", () => sendContextCommand("sidePanelContextEnd"));
$("contextRetry").addEventListener("click", () => sendContextCommand("sidePanelContextRetry"));
$("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
document.querySelectorAll("[data-prompt]").forEach((button) => button.addEventListener("click", () => {
  $("message").value = button.dataset.prompt || "";
  $("send").disabled = !activeTabId;
  $("message").focus();
}));
// The background service worker routes active-tab updates per owning window.
// A panel must not query lastFocusedWindow directly: that can cross window boundaries.
connectPort();
