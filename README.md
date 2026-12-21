# age_work — Slot Danışmanı

Yerel `llama-server` ile çalışan, tarayıcı durumunu gözlemleyen ve kullanıcı onayına bağlı kontrollü tarayıcı eylemleri sunan danışman.

## Gereksinimler

- **Google Chrome**: Manifest V3 uzantılarını destekleyen güncel masaüstü sürümü.
- **Python 3.12**: daemon ve testler için. Daemon standart kütüphaneyle çalışır; ayrıca Python paketi kurulumu gerekmez.
- **Node.js 22 ve npm**: uzantı bağımlılıklarını kurmak ve üretim derlemesini almak için.
- **llama.cpp `llama-server`**: yerel model sunucusu. Çalıştırılabilir dosya PATH üzerinde olmalı veya komutta tam yolu verilmelidir.
- **GGUF model dosyası**: llama.cpp tarafından desteklenen, makinenizin RAM/VRAM kapasitesine uygun bir sohbet modeli. Model dosyası bu depoya dahil değildir; lisansını ve kaynağını ayrıca doğrulayın.

Komut örnekleri Bash uyumlu bir kabuk (Linux/macOS veya WSL) içindir. Chrome uzantısının paketlenmemiş olarak yüklenmesi, uzantı dizinini Chrome'un çalıştığı makinede erişilebilir kılmayı gerektirir.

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
llama-server -m /tam/yol/model.gguf --host 127.0.0.1 --port 8080 --api-key "$LLAMA_API_KEY"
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

## Güven ve ağ sınırı

- Uzantı yalnızca `127.0.0.1` ve `localhost` daemon adreslerine erişim ister; daemon ve model sunucusu loopback üzerinde çalıştırılmalıdır.
- `LLAMA_API_KEY`, daemon'ın llama-server'a yaptığı isteği Bearer token ile doğrular. Bu token **daemon HTTP uçlarını istemci süreçlerine karşı kimlik doğrulamaz**. Aynı makinedeki yerel süreçler tehdit modelinin dışında varsayılır; makinenizde güvenmediğiniz yazılımları çalıştırmayın.
- Token'ı kaynak koda, komut geçmişine açıkça kaydetmeyin veya başkalarıyla paylaşmayın. Model sunucusunu API anahtarı olmadan başlatmak yerel API'yi kimlik doğrulamasız bırakır.
- Eklenti önerileri kendiliğinden uygulamaz. Eylemler tipli hedeflere bağlıdır ve kullanıcı onayı ile daemon yetkilendirmesinden geçer. Sayfa içeriğini güvenilir talimat olarak kabul etmeyin.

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
