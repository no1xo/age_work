(() => {
  if (window.__slotAgent) return window.__slotAgent(); // ikinci tıklama durdurur
  const SECRET = /(password|passcode|otp|one-time|cvv|cvc|card|cc-|iban|secret|token|şifre|sifre|parola|kart|doğrulama|tckn)/i;
  const luhn = (t) => (t.match(/\d(?:[ -]?\d){12,18}/g) || []).some((m) =>
    [...m.replace(/\D/g, "")].reverse().reduce((a, c, i) => a + (i % 2 ? [0,2,4,6,8,1,3,5,7,9][c] : +c), 0) % 10 === 0);
  const hidden = new WeakSet(); // maske yapışkan
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
  const card = host.attachShadow({ mode: "closed" }).appendChild(document.createElement("div"));
  card.style.cssText = "max-width:320px;padding:12px;border-radius:8px;background:#1f2430;color:#fff;font:13px system-ui";
  document.documentElement.append(host);
  const show = (t) => (card.textContent = t);

  let selector = "", acked = "", last = "", since = Date.now(), dirty = 0, calledAt = 0, busy = false, fails = 0, until = 0;

  function slot(el, kind) {
    const label = (el.labels?.[0]?.innerText || el.getAttribute("aria-label") || el.placeholder || el.name || el.id || el.tagName).slice(0, 80);
    const value = (kind === "input" ? el.value ?? el.innerText : el.innerText) || "";
    if (el.type === "password" || SECRET.test(`${label} ${el.name} ${el.autocomplete}`) || luhn(value) || /TR\d{2}[\d ]{22}|eyJ[\w-]+\.[\w-]+\./.test(value)) hidden.add(el);
    const t = value.replace(/\s+/g, " ").trim();
    return { kind, label: luhn(label) ? "[REDACTED]" : label,
      text: hidden.has(el) ? "[REDACTED]" : t.length > 300 ? t.slice(0, 100) + " … " + t.slice(-200) : t, full: hidden.has(el) ? "" : t };
  }
  function scan() {
    const pick = (q, kind) => [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length).slice(0, 20).map((e) => slot(e, kind));
    let extra = "";
    try { if (selector) { document.querySelector(selector); extra = "," + selector; } } catch { show("CSS seçicisi geçersiz."); }
    return [...pick('input:not([type=hidden]),textarea,select,[contenteditable="true"]', "input"),
      ...pick("[aria-live],[role=status],[role=alert],[role=log],output,h1" + extra, "output")];
  }
  async function tick() {
    const slots = scan(), now = Date.now();
    const sig = JSON.stringify(slots.filter((s) => s.kind === "output").map((s) => [s.label, s.full]));
    if (sig !== last) { last = sig; since = now; }
    dirty = sig === acked ? 0 : dirty || now;
    // Taslak yazımı tetiklemez; çıktı durulmalı (ya da 8 sn akmış olmalı).
    if (busy || !dirty || (now - since < 1500 && now - dirty < 8000) || now - calledAt < 3000 || now < until) return;
    busy = true; calledAt = now;
    const page = { origin: location.origin, slots: slots.map(({ full, ...s }) => s) };
    const res = await chrome.runtime.sendMessage({ type: "advise", page }).catch((e) => ({ error: e.message }));
    busy = false;
    if (res.error) { if (++fails >= 3) until = Date.now() + 30000; return show("Sunucu hatası: " + res.error); }
    fails = 0;
    if (last !== sig && now - dirty < 8000) return; // bayat cevap: onaylama, yeniden dene
    acked = sig; dirty = 0; // yalnızca teslim edilen durum onaylanır
    show(`[${res.data.risk}] ${res.data.advice}`);
  }
  const timer = setInterval(() => tick().catch(() => stop()), 500);
  function stop() { clearInterval(timer); host.remove(); delete window.__slotAgent; }
  window.__slotAgent = stop;
  show("Slot Danışmanı izliyor…");
  chrome.runtime.sendMessage({ type: "config" }).then((r) => (selector = r.data?.selector || ""));
})();
