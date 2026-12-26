# age_work — Yerel Tarayıcı Danışmanı

age_work, Chrome/Chromium üzerinde sayfa durumunu gözlemleyen ve yerel llama.cpp modeliyle sonraki adım önerileri sunan bir tarayıcı danışmanıdır. Düşük/orta riskli eylemler daemon'ın tek kullanımlık yetkilendirmesinden sonra otomatik uygulanır; yüksek riskli eylemler açık kullanıcı onayı gerektirir.

## Linux kurulumu (x86_64)

Kurulum paketi GitHub Actions tarafından age-work-linux-x86_64 adıyla üretilir. Son başarılı Linux installer workflow çalışmasının Artifacts bölümünden age-work-linux-x86_64.tar.gz dosyasını alın.

Desteklenen dağıtımlar: Ubuntu, Debian, Linux Mint, Pop!_OS, Kali Linux, Fedora, Arch Linux, Manjaro ve EndeavourOS (x86_64). Kurulum internet bağlantısı ve yönetici yetkisi ister.

    tar -xzf age-work-linux-x86_64.tar.gz
    cd age-work-linux-x86_64
    ./install.sh

Kurulum otomatik olarak Python 3.10+, Google Chrome (Ubuntu/Debian/Linux Mint/Pop!_OS) veya Chromium (Kali/Fedora/Arch ailesi), daemon dosyaları, önceden derlenmiş Chrome uzantısı, kullanıcı systemd servisi, güvenli yerel yapılandırma ve günlüklemeyi sağlar. Node.js/npm yalnızca CI paketini üretirken kullanılır; son kullanıcı makinesinde gerekmez. Python daemon ek pip bağımlılığı gerektirmez.

## llama.cpp ve model (ayrı kurulur)

llama-server ve GGUF model dosyası kurulum paketine dahil değildir. llama.cpp'yi ayrıca kurup llama-server komutunu PATH'e ekleyin. Ardından:

    ~/.local/share/age-work/start-llama-server.sh /tam/yol/model.gguf

Kurulum daemon için rastgele bir Bearer token üretir ve ~/.config/age-work/daemon.env dosyasına yalnızca kullanıcı tarafından okunabilir izinlerle yazar. Başlatma betiği aynı token'ı llama-server'a verir. Model sunucusu varsayılan olarak 127.0.0.1:8080, daemon 127.0.0.1:8765 üzerinde çalışır. Farklı port kullanıyorsanız ~/.config/age-work/daemon.env içindeki LLAMA_BASE_URL=http://127.0.0.1:8081 değerini ayarlayın; daemon ve start-llama-server.sh aynı adresi kullanır. Kurulum mevcut LLAMA_BASE_URL değerini yükseltmelerde korur.

## Uzantıyı etkinleştirme

Kurulum Chrome/Chromium uzantı yönetim sayfasını açar. Geliştirici modu → Paketlenmemiş öğe yükle → ~/.local/share/age-work/extension/dist dizinini seçin. Uzantı ayarlarından daemon bağlantısını test edin.

## Age New gözlem köprüsü (isteğe bağlı)

Age New deposundaki loopback observation ingress ile entegrasyon varsayılan olarak kapalıdır. Etkinleştirmek için Age New'i ayrı kurup şu ortam değişkenleriyle başlatın: `AGE_NEW_DB_PATH`, `AGE_NEW_EXTENSION_ID`, `AGE_NEW_BROWSER_BRIDGE_TOKEN` ve isteğe bağlı `AGE_NEW_BROWSER_BRIDGE_PORT=8766`. Age New deposundaki `docs/browser-ingress.md` çalıştırma ve pairing adımlarını açıklar.

Uzantı ayarlarında **Age New gözlem aktarımı** seçeneğini açın, portu ve aynı pairing secret değerini girin. `AGE_NEW_EXTENSION_ID` değeri options sayfasında gösterilen Chrome uzantı kimliğiyle aynı olmalıdır.

Köprü bounded, redakte edilmiş DOM slot gözlemlerini ve yalnızca sayfa uygulamasının açıkça sunduğu, tekil ve kararlı konuşma kimliğini Age New'e yollar. Kimlik belirsizse alan gönderilmez; ham konuşma referansı Age New tarafından origin kapsamlı hash'e dönüştürülür. Sohbet geçmişi, model önerileri, action intent/arguments veya yürütme yetkisi gönderilmez. Age New tarafında gözlem event geçmişine kalıcı yazılır. Bu bağlantı eylem çalıştırmaz ve mevcut daemon'ın eylem yetkilendirme sınırını değiştirmez. Age New servisi kapalıysa mevcut Age_work danışman akışı çalışmaya devam eder; köprü hatası yalnızca sınırlı bir tanılama mesajı üretir. Sekme kapatıldığında da köprü, son gözlemden saklanan browser-session kimliğiyle kimliği doğrulanmış bir tab-close olayı yollar. Age New yalnızca en son kabul edilen session ile eşleşirse o TabId kapsamındaki Agent'ları atomik olarak suspend eder; Task'lar iptal edilmez ve başka sekmeye Agent taşınmaz.

Context yaşam döngüsü de aynı isteğe bağlı köprü üzerinden kullanıcı kontrolündedir. Side Panel'deki **Age New Context** kontrolleriyle **Başlat**, **Sıfırla** ve **Sonlandır** işlemleri açıkça gönderilir. Kaynak handle uzantının yerel profil depolamasında rastgele üretilir; sekme, sayfa, konuşma, model veya browser-session kimliklerinden türetilmez. Age New'e lifecycle komutu ayrı, kimliği doğrulanmış ve idempotent bir istekle kaydedilir. Başlatılan Context'e yalnızca kullanıcı tarafından **Bu Context'e bağla** işlemiyle açıkça eklenen sekmelerin sonraki gözlemleri handle'ı taşır; diğer sekmeler otomatik ilişkilendirilmez. Yanıt belirsiz kalırsa aynı operation ID ile **Tekrar dene** kullanılabilir. Sekme bağlantıları yalnızca mevcut tarayıcı oturumunda geçerlidir; tarayıcı yeniden başladığında aktif Context korunur ancak sekmeler yeniden açıkça bağlanmalıdır. Bu kontroller hiçbir tarayıcı eylemi çalıştırmaz ve Context yaşam döngüsü sayfa/model/sekme değişimlerinden otomatik çıkarılmaz.

## Sayfa içi sohbet ve eylem güvenliği

Uzantıyı araç çubuğundan etkinleştirdiğinizde sayfanın sağ alt köşesinde Age Work sohbet paneli açılır. Kullanıcı mesajları, o anda gözlemlenen sayfa bağlamıyla birlikte yerel daemon'a gönderilir.

- **Enter** mesajı gönderir; **Shift+Enter** çok satırlı mesaj yazmak için yeni satır açar. IME/metin kompozisyonu sırasında Enter gönderim yapmaz.
- Panel klavye odağında görünür odak göstergesi sağlar, ekran okuyucular için adlandırılmış bir bölge ve canlı sohbet günlüğü sunar; sistemin azaltılmış hareket tercihini izler.

- Sohbet geçmişi yalnızca açık belge belleğinde tutulur; en fazla 8 mesaj ve modele aktarılırken 6.000 karakterle sınırlıdır. Sayfa yeniden yüklendiğinde geçmiş kalıcı depodan geri yüklenmez.
- **Durdur** düğmesi devam eden Planner/Worker çıkarımını daemon onayıyla iptal eder. Sohbet paneli ve sayfa gözlemi açık kalır; yeni mesajla devam edebilirsiniz.
- Düşük/orta riskli click/fill eylemleri, daemon'ın tek kullanımlık risk ve güncellik yetkilendirmesinden sonra otomatik yürütülür. Submit, navigasyon, hassas bağlam ve yüksek etkili hedefler açık kullanıcı onayı gerektirir.
- Eylemden sonra sayfa yeniden gözlemlenir. Hedefte, modelin belirttiği çıktı alanında veya navigasyonda doğrulanabilir bir etki görülmezse işlem başarılı sayılmaz.
- Eylem yetkilendirme kayıtları sayfa metni, form değerleri, sırlar veya model yanıtı içermez.
- Sayfa içeriği ve önceki asistan yanıtları güvenilmeyen bağlamdır; kullanıcı görevinin veya eylem yetkilendirmesinin yerine geçemez.

## Servis yönetimi

    systemctl --user status age-work.service
    journalctl --user -u age-work.service -f
    systemctl --user restart age-work.service

Kaldırma: paket dizininden ./uninstall.sh çalıştırın. Chrome/Chromium uzantısını ayrıca chrome://extensions sayfasından kaldırın.

## Geliştirici kurulumu

Geliştirme ve test için Python 3.12 ve Node.js 22 önerilir:

    cd extension
    npm ci
    npm test
    npm run build
    cd ../daemon
    python -m unittest discover -s . -v

## Mimari

- Chrome uzantısı: input/output ve eylem hedeflerini tipli gözlemler. Model none/click/fill/submit/navigate önerir. Düşük/orta riskli eylemler otomatik; yüksek riskli eylemler açık kullanıcı onayıyla, tümü daemon yetkilendirmesi ve hedefin güncellik denetimiyle yürütülür.
- Python daemon: oturum sıralaması, slot uzlaştırma, hassas veri maskeleme, 8.000 karakterle sınırlı konuşma bağlamı, sır içeren görev metinlerinin model egress öncesi reddi, Planner/Worker için ortak 45 saniyelik çıkarım bütçesi, eski yanıtların iptali, model yanıtı doğrulaması ve tek kullanımlık eylem yetkilendirmesini yönetir.
- llama-server: yalnızca yerel çıkarım sağlayıcısıdır; tarayıcı uzantısı doğrudan llama-server'a bağlanmaz.
- Yerel API: /health, /v1/observe, /v1/stop, /v1/feedback ve /v1/authorize_action. İsteğe bağlı Age New bridge ayrı bir 127.0.0.1:8766 observation-only endpoint'ine bağlanır.

## Güven ve ağ sınırı

- Uzantı yalnızca 127.0.0.1 ve localhost daemon adreslerine erişir; daemon ve model sunucusu loopback üzerinde çalışır.
- LLAMA_API_KEY, daemon'ın llama-server'a yaptığı isteği Bearer token ile doğrular; daemon HTTP uçlarına yerel süreçler için kimlik doğrulaması sağlamaz. Aynı makinedeki yerel süreçler tehdit modelinin dışında varsayılır.
- Token'ı kaynak koda, komut geçmişine veya paylaşılan dosyalara yazmayın.
- Sayfa içeriğini güvenilir talimat olarak kabul etmeyin. Düşük/orta riskli eylemler deterministik politika kontrolünden sonra otomatik uygulanabilir; yüksek riskli işlemler kullanıcı onayı gerektirir.

## Lisans

Copyright (c) 2026 no1xo. All rights reserved. Bu depo GitHub işbirliği için açıktır; yazılım tescillidir/proprietary. Ayrıntılar için LICENSE.
