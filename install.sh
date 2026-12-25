#!/usr/bin/env bash
set -Eeuo pipefail
APP_DIR="$HOME/.local/share/age-work"
CONFIG_DIR="$HOME/.config/age-work"
SERVICE_DIR="$HOME/.config/systemd/user"
DESKTOP_DIR="$HOME/.local/share/applications"
say(){ printf '\n[age_work] %s\n' "$*"; }
die(){ printf '\n[age_work] HATA: %s\n' "$*" >&2; exit 1; }
as_root(){ if [[ $EUID -eq 0 ]]; then "$@"; elif command -v sudo >/dev/null 2>&1; then sudo "$@"; else die "Yönetici yetkisi için sudo gerekli."; fi; }
[[ "$(uname -s)" == Linux ]] || die "Bu paket yalnızca Linux içindir."
[[ "$(uname -m)" == x86_64 ]] || die "Şimdilik yalnızca x86_64 Linux destekleniyor."
[[ $EUID -ne 0 ]] || die "install.sh dosyasını sudo olmadan çalıştırın; paket kurulumu gerektiğinde sudo kendiliğinden çağrılır."
[[ -d daemon && -f extension/dist/manifest.json ]] || die "Paket yapısı eksik. Arşivi tamamen çıkarıp install.sh çalıştırın."
command -v systemctl >/dev/null 2>&1 || die "systemd kullanıcı servisleri gereklidir."
[[ -f /etc/os-release ]] || die "Dağıtım bilgisi okunamadı."
. /etc/os-release
DISTRO="$ID"
say "Dağıtım algılandı: $PRETTY_NAME"
case "$DISTRO" in
  ubuntu|debian|linuxmint|pop)
    as_root apt-get update
    as_root apt-get install -y ca-certificates curl python3
    if ! command -v google-chrome-stable >/dev/null 2>&1 && ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
      TMP_DEB="$(mktemp --suffix=.deb)"
      trap 'rm -f "$TMP_DEB"' EXIT
      curl -fL --retry 3 https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$TMP_DEB"
      as_root apt-get install -y "$TMP_DEB"
      rm -f "$TMP_DEB"
      trap - EXIT
    fi
    ;;
  kali)
    # Kali is Debian-derived but publishes its own Chromium package; do not
    # route it through Google's Debian Chrome package.
    as_root apt-get update
    as_root apt-get install -y ca-certificates curl python3 chromium
    ;;
  fedora) as_root dnf install -y ca-certificates curl python3 chromium ;;
  arch|manjaro|endeavouros) as_root pacman -Sy --needed --noconfirm ca-certificates curl python chromium ;;
  *) die "Desteklenmeyen dağıtım: $DISTRO. Ubuntu, Debian, Linux Mint, Pop!_OS, Kali Linux, Fedora, Arch, Manjaro ve EndeavourOS desteklenir." ;;
esac
PYTHON="$(command -v python3 || command -v python || true)"
[[ -n "$PYTHON" ]] || die "Python 3 bulunamadı."
"$PYTHON" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,10) else 1)' || die "Python 3.10 veya üzeri gerekli."
if ! command -v google-chrome-stable >/dev/null 2>&1 && ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then die "Chrome/Chromium kurulumu doğrulanamadı."; fi
say "Uygulama dosyaları kuruluyor…"
mkdir -p "$APP_DIR/daemon" "$APP_DIR/extension" "$CONFIG_DIR" "$SERVICE_DIR" "$DESKTOP_DIR"
cp -a daemon/. "$APP_DIR/daemon/"
# Replace the old build; copying onto an existing directory would create dist/dist.
rm -rf "$APP_DIR/extension/dist"
cp -a extension/dist "$APP_DIR/extension/dist"
cp -a LICENSE "$APP_DIR/LICENSE"
chmod -R u=rwX,go=rX "$APP_DIR"
if [[ ! -s "$CONFIG_DIR/daemon.env" ]]; then
  TOKEN="$("$PYTHON" -c 'import secrets; print(secrets.token_urlsafe(32))')"
  umask 077
  printf 'LLAMA_API_KEY=%s\n' "$TOKEN" > "$CONFIG_DIR/daemon.env"
fi
# Keep operator-selected model endpoint across upgrades; default only when absent.
if ! grep -q '^LLAMA_BASE_URL=' "$CONFIG_DIR/daemon.env"; then
  printf 'LLAMA_BASE_URL=http://127.0.0.1:8080\n' >> "$CONFIG_DIR/daemon.env"
fi
chmod 600 "$CONFIG_DIR/daemon.env"
cat > "$APP_DIR/start-llama-server.sh" <<'LAUNCHER'
#!/usr/bin/env bash
set -Eeuo pipefail
ENV_FILE="$HOME/.config/age-work/daemon.env"
[[ -r "$ENV_FILE" ]] || { echo "age_work yapılandırması bulunamadı; önce install.sh çalıştırın." >&2; exit 1; }
source "$ENV_FILE"
export LLAMA_API_KEY
LLAMA_BASE_URL="${LLAMA_BASE_URL:-http://127.0.0.1:8080}"
LLAMA_PORT="$(python3 -c 'import ipaddress,sys; from urllib.parse import urlsplit; u=urlsplit(sys.argv[1]); host=u.hostname or ""; port=u.port or 80; ok=u.scheme=="http" and (host=="localhost" or ipaddress.ip_address(host).is_loopback) and u.username is None and u.password is None and u.path in ("","/") and not u.query and not u.fragment and 1 <= port <= 65535; print(port) if ok else sys.exit("LLAMA_BASE_URL must be a loopback HTTP URL")' "$LLAMA_BASE_URL")"
command -v llama-server >/dev/null 2>&1 || { echo "llama-server bulunamadı. llama.cpp'yi ayrıca kurup PATH'e ekleyin." >&2; exit 127; }
[[ $# -ge 1 && -f "$1" ]] || { echo "Kullanım: $0 /tam/yol/model.gguf" >&2; exit 2; }
exec llama-server --model "$1" --host 127.0.0.1 --port "$LLAMA_PORT" --api-key "$LLAMA_API_KEY"
LAUNCHER
chmod 700 "$APP_DIR/start-llama-server.sh"
cat > "$SERVICE_DIR/age-work.service" <<SERVICE
[Unit]
Description=age_work local browser advisor daemon
After=default.target
[Service]
Type=simple
EnvironmentFile=%h/.config/age-work/daemon.env
WorkingDirectory=%h/.local/share/age-work/daemon
ExecStart=$PYTHON %h/.local/share/age-work/daemon/server.py --host 127.0.0.1 --port 8765 --model local-model
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=%h/.local/share/age-work/daemon
[Install]
WantedBy=default.target
SERVICE
cat > "$DESKTOP_DIR/age-work-extension.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=age_work Extension Setup
Comment=Open Chrome extension management
Exec=sh -c 'if command -v google-chrome-stable >/dev/null 2>&1; then google-chrome-stable chrome://extensions; elif command -v chromium >/dev/null 2>&1; then chromium chrome://extensions; else chromium-browser chrome://extensions; fi'
Terminal=false
Categories=Utility;
DESKTOP
chmod 644 "$DESKTOP_DIR/age-work-extension.desktop"
systemctl --user daemon-reload
systemctl --user enable age-work.service
# restart (not just start) so that upgrades load the new daemon code.
systemctl --user restart age-work.service
sleep 1
if ! systemctl --user is-active --quiet age-work.service; then systemctl --user status age-work.service --no-pager || true; die "Daemon servisi başlatılamadı. Günlük: journalctl --user -u age-work.service"; fi
say "Kurulum tamamlandı."
printf '\n1) Chrome/Chromium uzantı sayfası açılıyor. Geliştirici modu > Paketlenmemiş öğe yükle > %s/extension/dist\n' "$APP_DIR"
printf '2) llama.cpp kurduktan sonra modelini şu komutla başlat: %s/start-llama-server.sh /tam/yol/model.gguf\n' "$APP_DIR"
printf '3) Servis: systemctl --user status age-work.service\n   Günlük: journalctl --user -u age-work.service -f\n   Token dosyası: %s/daemon.env (600 izinleri)\n\n' "$CONFIG_DIR"
if command -v xdg-open >/dev/null 2>&1; then xdg-open chrome://extensions >/dev/null 2>&1 || true; fi
