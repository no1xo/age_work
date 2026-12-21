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
