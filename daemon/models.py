from __future__ import annotations

import hashlib
import hmac
import re
import secrets
from dataclasses import dataclass, field

_KEY = secrets.token_bytes(32)  # süreç ömürlü; diske yazılmaz

_LABEL_RE = re.compile(
    r"(?<![a-zçğıöşü])(password|passwd|passcode|pwd|otp|2fa|cvv|cvc|card|credit|iban|"
    r"secret|token|api.?key|authorization|credential|cookie|session|csrf|xsrf|bearer|database.?url|connection.?string|webhook.?secret|account.?number|bank.?account|routing.?number|sort.?code|recovery.?code|backup.?code|security.?answer|security.?question|ssn|social.?security|passport|pasaport|national.?id|tax.?id|postal|postcode|zip|posta.?kodu|vergi|şifre|sifre|parola|kart|doğrulama|dogrulama|tckn|"
    r"e-?mail|phone|telephone|mobile|telefon|gsm|address|adres|birth|birthday|doğum|"
    r"isim|name|surname|soyad|identity|kimlik)")
_VALUE_RE = re.compile(
    r"eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|\bsk-[\w-]{16,}|"
    r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9_]{20,}\b|"
    r"\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b|(?:^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,48}(?=$|[^A-Za-z0-9-])|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\bTR\d{2}(?: ?\d{4}){5} ?\d{2}\b|"
    r"[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:\+?90|0)? ?5\d{2}(?:[ -]?\d){7}\b|\b\d{11}\b|\b\d{3}-\d{2}-\d{4}\b",
    re.I)
_CARD_RE = re.compile(r"\b\d(?:[ -]?\d){12,18}\b")
_SECRET_ASSIGNMENT_RE = re.compile(
    r"\b(password|passwd|passcode|pwd|otp|one[-_ ]?time(?:[-_ ]+code)?|cvv|cvc|"
    r"api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|refresh[-_ ]?token|auth(?:entication)?[-_ ]?token|csrf[-_ ]?token|xsrf[-_ ]?token|session(?:[-_ ]?id)?|cookie|bearer|"
    r"authorization|credential(?:s)?|database[-_ ]?url|connection[-_ ]?string|webhook[-_ ]?secret|secret[-_ ]?key|"
    r"secret|private[-_ ]key|iban|ssn|social[-_ ]security|"
    r"passport|tckn)\b[\"']?\s*(?:is|=|:|->)\s*[\"']?\S+",
    re.I,
)


def digest(text: str) -> str:
    """Anahtarlı özet: düşük entropili sırlar (PIN, parola) çevrimdışı denenemez."""
    return hmac.new(_KEY, text.encode("utf-8", "replace"), hashlib.sha256).hexdigest()[:24]


def sensitive_label(text: str) -> bool:
    text = re.sub(r"([a-z])([A-Z])", r"\1 \2", text).replace("İ", "i")  # cardNumber -> card Number
    return bool(_LABEL_RE.search(text.lower()))


def _luhn(number: str) -> bool:
    """Luhn (MOD 10) checksum validation."""
    if not number or not number.isdigit():
        return False
    d = [int(c) for c in number if c.isdigit()][::-1]
    return (sum(d[0::2]) + sum(sum(divmod(2 * x, 10)) for x in d[1::2])) % 10 == 0


def sensitive_value(text: str) -> bool:
    normalized = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", text)
    return (bool(_VALUE_RE.search(text)) or any(_luhn(m) for m in _CARD_RE.findall(text))
            or bool(_SECRET_ASSIGNMENT_RE.search(normalized)))


_HIGH_RISK_ACTION_RE = re.compile(
    r"\b(delete|remove|erase|destroy|revoke|reset|clear|discard|logout|save|update|create|disable|deactivate|"
    r"purchase|buy|pay|transfer|send|cancel|unsubscribe|publish|post|order|checkout|confirm|"
    r"share|grant|enable|approve|accept|invite|connect|download|upload|import|export|restore|overwrite|"
    r"unlock|reveal|allow|authorize|delegate|withdraw|refund|subscribe|install|uninstall|"
    r"sil|kaldir|temizle|sifirla|cikar|kapat|kaydet|guncelle|olustur|arsivle|satin|ode|gonder|"
    r"iptal|yayinla|siparis|onayla|paylas|izin ver|etkinlestir|kabul et|davet et|bagla|indir|yukle|"
    r"ice aktar|disari aktar|geri yukle|uzerine yaz|kilit ac|yetkilendir|iade et|abone ol|imzala|"
    r"giris yap|cikis yap)\b",
    re.I,
)


def high_risk_action_label(text: str) -> bool:
    normalized = text.translate(str.maketrans("ıİğĞşŞçÇöÖüÜ", "iIgGsScCoOuU")).casefold()
    return bool(_HIGH_RISK_ACTION_RE.search(normalized))


def excerpt_of(text: str, head: int = 100, tail: int = 200) -> str:
    """Baş + son: sohbet/log çıktılarında yeni bilgi çoğunlukla sondadır."""
    t = re.sub(r"[\x00-\x1f\x7f\s]+", " ", text).strip()
    return t if len(t) <= head + tail else f"{t[:head]} … {t[-tail:]}"


@dataclass
class Slot:
    slot_id: str
    kind: str              # input | output | action
    role: str
    label: str
    ax_ref: str
    bbox: tuple
    digest: str = ""
    excerpt: str = ""
    masked: bool = False
    changed_at: float = 0.0
    dirty_since: float | None = None
    missing_since: float | None = None

    def view(self) -> dict:
        """Modele giden görünüm: etiket ve içerik var; özet ve koordinat yok."""
        return {"slot_id": self.slot_id, "kind": self.kind, "role": self.role, "label": self.label,
                "text": "[REDACTED]" if self.masked else self.excerpt}


@dataclass
class Delta:
    origin: str
    reasons: list[str]
    changed: list[dict]
    inputs: list[dict]
    lost: list[str]
    fingerprint: dict[str, str] = field(default_factory=dict)  # bayatlık kontrolü
    sent: dict[str, tuple] = field(default_factory=dict)         # modele giden sürüm
