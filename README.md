# age_work — Slot Danışmanı

Yerel `llama-server` ile çalışan, tarayıcı durumunu gözlemleyen ve kullanıcı onayına bağlı kontrollü tarayıcı eylemleri sunan danışman.

## Çalıştırma

Üç ayrı terminal kullanın.

**1. Yerel model sunucusu**

Önce bir terminalde rastgele token üretin:

```bash
python -c 'import secrets; print(secrets.token_urlsafe(32))'
```

Üretilen aynı token'ı iki terminalde de `LLAMA_API_KEY` olarak tanımlayın.

```bash
export LLAMA_API_KEY='üretilen-token'
llama-server -m model.gguf --host 127.0.0.1 --port 8080 --api-key "$LLAMA_API_KEY"
```

**2. Python politika ve orkestrasyon daemon'u**

```bash
export LLAMA_API_KEY='aynı-token'
cd daemon
python server.py --host 127.0.0.1 --port 8765 --llm-url http://127.0.0.1:8080 --model local-model
```

API anahtarı verilmezse istemci geriye dönük uyumluluk için kimlik doğrulamasız bağlantı kurar; yerel kullanımda önerilen yapılandırma iki süreçte de aynı rastgele token'ı kullanmaktır.

Daemon varsayılan olarak yalnızca loopback arayüzüne bağlanır. Tarayıcı oturumlarını, sıralı gözlem zarflarını, slot durumunu, gizlilik filtresini, model çağrılarını ve eski yanıtların iptalini yönetir.

**3. Chrome eklentisi**

```bash
cd extension
npm ci
npm test
npm run build
```

`chrome://extensions` → Geliştirici modu → Paketlenmemiş öğe yükle → `extension/dist`.

Eklenti seçeneklerinde daemon host/port değerini girin (varsayılan `127.0.0.1:8765`), hedefi belirleyin ve izlenecek sekmede eklenti simgesine tıklayın. Simgeye tekrar tıklamak gözlemi durdurur.

## Mimari

- Eklenti: input/output ve eylem hedeflerini tipli gözlemler. Model none/click/fill/submit/navigate önerir; kullanıcı eklenti kartındaki güvenilir onay düğmesine bastıktan ve daemon güncel oturum/hedef/slot denetimini geçtikten sonra eylem uygulanır. Form gönderimi, bağlantı gezinmesi ve yüksek riskli öneriler ikinci onay ister.
- Python daemon: tek politika/orkestrasyon otoritesidir. Oturum sıralaması, slot uzlaştırma, hassas veri maskeleme, stale-response iptali ve model yanıtı doğrulaması burada yapılır. Tipli eylem önerileri, tek kullanımlık deterministik yetkilendirme ve hedefin güncellik denetiminden geçmeden yürütülmez.
- llama-server: yalnızca yerel çıkarım sağlayıcısıdır; tarayıcı eklentisi doğrudan llama-server'a bağlanmaz.
- `/health`, `/v1/observe`, `/v1/stop`, `/v1/feedback` ve `/v1/authorize_action` yerel HTTP uçlarıdır. Gözlem gövdeleri sınırlandırılır; audit kaydı sayfa metni veya model yanıtı saklamaz.

Ayrıntılı durum makinesi, güvenlik değişmezleri ve kalan release gate'leri için [ARCHITECTURE.md](ARCHITECTURE.md) belgesine bakın.

## Testler

```bash
cd daemon
python -m unittest discover -s . -v
```

Geri bildirimleri ham kayıtları açığa çıkarmadan toplulaştırmak için:

```bash
cd daemon
python evaluate_feedback.py audit_slots.jsonl
```

Bu rapor yalnızca yararlı/yararlı değil sayıları ile risk ve kaba güven düzeyi gruplarını üretir; sayfa metni veya öneri metni göstermez. Araç etkin günlük dosyasını ve tek döndürülmüş yedek dosyayı birlikte okur. Audit saklama alanı 10 MiB etkin dosya + bir yedekle sınırlıdır; eski kayıtlar döndürme sırasında silinebilir. Sonuçlar otomatik model eğitimi veya güven kalibrasyonu değildir.

```bash
cd extension
npm test
npm run build
```

`daemon/main.py` içindeki `DemoObserver` yalnızca sentetik CLI denemesidir; eklentinin gerçek gözlem yolu değildir. GitHub-hosted CI, gerçek Chromium + uzantı + daemon akışını deterministik sahte LLM HTTP sunucusuyla doğrular. Ayrı `llama.cpp integration` workflow'u sabitlenmiş llama.cpp commit'i ve gerçek GGUF test modeliyle JSON Schema, Bearer API key, SSE ve yanıt doğrulamasını çalıştırır. Bu smoke testi anlamsal model kalitesini ölçmez; performans/stres ölçümleri final release gate'tir.


## License and permissions

Copyright (c) 2026 no1xo. All rights reserved. This repository is public for inspection and collaboration through GitHub, but its contents are proprietary. No permission is granted to use, reproduce, modify, distribute, sublicense, or create derivative works from this software except where applicable law or GitHub's Terms of Service expressly permits it. Any other use requires prior written permission from the copyright holder. See [LICENSE](LICENSE).
