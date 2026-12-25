import { DEFAULTS, load } from "./settings.js";
import { validateSettings } from "./validation.js";
const $ = (id) => document.getElementById(id);
const say = (message, state = "idle") => {
  $("status").textContent = message;
  $("statusTitle").textContent = state === "ok" ? "Daemon bağlantısı hazır" : state === "error" ? "Bağlantı kurulamadı" : state === "checking" ? "Bağlantı kontrol ediliyor" : "Bağlantı kontrol edilmedi";
  $("statusIcon").textContent = state === "ok" ? "✓" : state === "error" ? "!" : "↗";
  $("statusIcon").dataset.state = state;
};
const updateCount = () => { $("goalCount").textContent = $("goal").value.length + " / 1000"; };
load().then((settings) => { Object.keys(DEFAULTS).forEach((key) => { const field = $(key); if (field.type === "checkbox") field.checked = settings[key]; else field.value = settings[key]; }); $("extensionId").textContent = chrome.runtime.id; updateCount(); }).catch((error) => say("Ayarlar yüklenemedi: " + error.message, "error"));
$("goal").addEventListener("input", updateCount);
function read() {
  const settings = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, $(key).type === "checkbox" ? $(key).checked : $(key).value.trim()]));
  settings.port = Number(settings.port);
  settings.age_new_port = Number(settings.age_new_port);
  return validateSettings(settings);
}
async function save(testConnection) {
  try {
    const settings = read();
    await chrome.storage.local.set(settings);
    if (!testConnection) { say("Ayarlar bu Chrome profiline kaydedildi.", "ok"); return; }
    say("Yerel daemon yanıtı bekleniyor…", "checking");
    const response = await fetch("http://" + settings.host + ":" + settings.port + "/health", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || result.status !== "ok") throw new Error(result.error || "daemon_unavailable");
    say("Bağlantı doğrulandı. Servis yanıt veriyor.", "ok");
  } catch (error) { say("Hata: " + error.message, "error"); }
}
$("save").addEventListener("click", () => save(false));
$("test").addEventListener("click", () => save(true));
