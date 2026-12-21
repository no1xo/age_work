#!/usr/bin/env bash
set -Eeuo pipefail
SERVICE_DIR="$HOME/.config/systemd/user"
systemctl --user disable --now age-work.service 2>/dev/null || true
rm -f "$SERVICE_DIR/age-work.service" "$HOME/.local/share/applications/age-work-extension.desktop"
systemctl --user daemon-reload 2>/dev/null || true
rm -rf "$HOME/.local/share/age-work" "$HOME/.config/age-work"
echo "age_work daemon ve yerel dosyaları kaldırıldı. Chrome/Chromium uzantısını chrome://extensions sayfasından ayrıca kaldırın."
