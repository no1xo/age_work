# age_work — Slot Danışmanı

Yerel `llama-server` ile çalışan, yalnızca öneri veren (sayfaya tıklamayan, yazmayan) tarayıcı danışmanı.

## Eklenti (`extension/`)

```bash
llama-server -m model.gguf --host 127.0.0.1 --port 8080
cd extension
npm ci
npm run build
```

`chrome://extensions` → Geliştirici modu → Paketlenmemiş öğe yükle → `extension/dist`.
Seçenekler sayfasında IP, port, model ve hedefi kaydedin; izlenecek sekmede eklenti simgesine tıklayın.

API anahtarı `chrome.storage.local` içinde şifresiz saklanır. Maskeleme sezgiseldir.

## Python daemon (`daemon/`, deneysel)

Aynı fikrin eklentisiz çekirdeği. Gerçek tarayıcı gözlemcisi henüz yok.

```bash
cd daemon
python -m unittest
python main.py --fake
```

## Mimari ve doğrulama

Sistem akışı, güvenlik değişmezleri, durum makinesi, backpressure ve sürümleme ilkeleri için [ARCHITECTURE.md](ARCHITECTURE.md) belgesine bakın.

Tarayıcı eklentisi görünür DOM değişikliklerini `MutationObserver` ve kullanıcı olaylarıyla izler; model yanıtları yalnızca öneridir. Eklenti sayfada tıklama, yazma veya form gönderme işlemi yapmaz.

Python daemon deneysel çekirdektir; gerçek tarayıcı adaptörü henüz uygulanmış değildir. Eklenti ve daemon arasında ortak, uçtan uca bir çalışma zamanı entegrasyonu da henüz yoktur.

GitHub Actions doğrulaması: Python derleme/birim testleri ve Chrome eklentisi bağımlılık/derleme/manifest kontrolleri GitHub-hosted runner üzerinde başarıyla tamamlanmıştır. Bu CI, gerçek Chrome oturumu veya gerçek llama-server ile uçtan uca doğrulama değildir.
