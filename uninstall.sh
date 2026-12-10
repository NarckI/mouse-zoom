#!/usr/bin/env bash
set -euo pipefail
UUID="mouse-zoom@local"
gnome-extensions disable "$UUID" 2>/dev/null || true
rm -f "$HOME/.local/share/gnome-shell/extensions/$UUID"
echo "Removed $UUID (restart GNOME Shell to fully unload)."
