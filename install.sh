#!/usr/bin/env bash
# Installs the Mouse Zoom GNOME Shell extension by symlinking it into
# ~/.local/share/gnome-shell/extensions, so edits here take effect after a shell restart.
set -euo pipefail

UUID="mouse-zoom@local"
SRC="$(cd "$(dirname "$0")" && pwd)/extension"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

glib-compile-schemas "$SRC/schemas"
mkdir -p "$(dirname "$DEST")"
if [ -e "$DEST" ] && [ ! -L "$DEST" ]; then
    echo "Refusing to overwrite non-symlink $DEST" >&2
    exit 1
fi
ln -sfn "$SRC" "$DEST"
echo "Linked $DEST -> $SRC"

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Enabled $UUID"
else
    # The running shell doesn't know about the new extension yet: add it to the
    # enabled list so it loads on the next shell restart / login.
    python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = subprocess.check_output(["gsettings", "get", "org.gnome.shell", "enabled-extensions"], text=True).strip()
lst = ast.literal_eval(cur.replace("@as ", "")) if cur else []
if uuid not in lst:
    lst.append(uuid)
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", "enabled-extensions", str(lst)])
PY
    echo "Marked $UUID as enabled."
    if [ "${XDG_SESSION_TYPE:-}" = "x11" ]; then
        echo "Now restart GNOME Shell: press Alt+F2, type r, press Enter."
    else
        echo "Now log out and back in."
    fi
fi
