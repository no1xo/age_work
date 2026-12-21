import { DEFAULTS, load, client } from "./settings.js";
const $ = (id) => document.getElementById(id);
const say = (t) => ($("status").textContent = t);
load().then((s) => Object.keys(DEFAULTS).forEach((k) => ($(k).value = s[k])));

function read() {
  const s = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, $(k).value.trim()]));
  s.port = Number(s.port);
  if (!/^[a-zA-Z0-9.-]+$/.test(s.host)) throw new Error("IP / host geçersiz (http:// yazmayın)");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error("Port 1-65535 olmalı");
  return s;
}
async function save(test) {
  try {
    const s = read();
    // İzin isteği kullanıcı tıklamasıyla, başka await'ten önce yapılmalı.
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
