import { DEFAULTS, load } from "./settings.js";
import { validateSettings } from "./validation.js";
const $ = (id) => document.getElementById(id);
const say = (t) => ($("status").textContent = t);

load().then((s) => Object.keys(DEFAULTS).forEach((k) => ($(k).value = s[k])))
  .catch((e) => say("Ayarlar yüklenemedi: " + e.message));

function read() {
  const s = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, $(k).value.trim()]));
  s.port = Number(s.port);
  return validateSettings(s);
}
async function save(test) {
  try {
    const s = read();
    // Permission request must be made directly from the user's click handler.
    if (!(await chrome.permissions.request({ origins: [`http://${s.host}/*`] })))
      return say("Bu adrese erişim izni verilmedi.");
    await chrome.storage.local.set(s);
    if (!test) return say("Kaydedildi.");
    say("Daemon bağlantısı kontrol ediliyor…");
    const response = await fetch(`http://${s.host}:${s.port}/health`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || result.status !== "ok") throw new Error(result.error || "daemon_unavailable");
    say("Kaydedildi. Yerel Slot Danışmanı daemon bağlantısı tamam.");
  } catch (e) { say("Hata: " + e.message); }
}
$("save").onclick = () => save(false);
$("test").onclick = () => save(true);
