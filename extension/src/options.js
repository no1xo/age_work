import { DEFAULTS, load, client } from "./settings.js";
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
    say("Bağlanılıyor…");
    const { data } = await client(s).models.list();
    say("Kaydedildi, bağlantı tamam. Sunucudaki model: " + data.map((m) => m.id).join(", "));
  } catch (e) { say("Hata: " + e.message); }
}
$("save").onclick = () => save(false);
$("test").onclick = () => save(true);
