#!/usr/bin/env bash
# Runs the tests on a private virtual display with a private D-Bus, scratch home
# and throw-away settings: nothing touches the desktop you are using.
#
# Needs gjs, python3, GNOME Shell 48 with X11 support, and Xvfb in PATH.
# "run.sh prefs" or "run.sh shell" runs only that test.
# Screenshots land in $SHOTS (default: a temporary folder that is deleted).
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
command -v Xvfb >/dev/null || { echo "Xvfb is not in PATH" >&2; exit 2; }

tmp="$(mktemp -d)"
xvfb=
cleanup() {
    [ -z "$xvfb" ] || kill "$xvfb" 2>/dev/null || true
    cp "$tmp/shell.log" "$shots/" 2>/dev/null || true; rm -rf "$tmp"
}
trap cleanup EXIT
mkdir -p "$tmp"/{home,run,config,cache}
chmod 700 "$tmp/run"
shots="${SHOTS:-$tmp}"
mkdir -p "$shots"

# A copy, so compiling the schema leaves the installed (symlinked) one alone.
cp -r "$repo/extension" "$repo/install.sh" "$tmp/"
ext="$tmp/extension"
glib-compile-schemas --strict "$ext/schemas"

# The test shell must not mount drives or talk to the login manager either:
# automount is turned off in shell-test.py, the system bus is replaced by the private one.

# A bus that starts no services (keyring, online accounts, portals, ...).
cat > "$tmp/bus.conf" <<XML
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=$tmp/run</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/>
  </policy>
</busconfig>
XML

Xvfb -displayfd 3 -screen 0 1280x960x24 -nolisten tcp 3>"$tmp/display" 2>"$tmp/xvfb.log" &
xvfb=$!
for _ in $(seq 400); do [ -s "$tmp/display" ] && break; sleep 0.05; done
[ -s "$tmp/display" ] || { cat "$tmp/xvfb.log" >&2; exit 1; }

# private BACKEND COMMAND...: run with an empty environment, away from the real session.
private() {
    local backend="$1"; shift
    env -i PATH="$PATH" LANG=C.UTF-8 DISPLAY=":$(cat "$tmp/display")" GDK_BACKEND=x11 \
        HOME="$tmp/home" XDG_RUNTIME_DIR="$tmp/run" XDG_CONFIG_HOME="$tmp/config" \
        XDG_DATA_HOME="$tmp/home/.local/share" XDG_CACHE_HOME="$tmp/cache" \
        GSETTINGS_BACKEND="$backend" GSETTINGS_SCHEMA_DIR="$ext/schemas" \
        LIBGL_ALWAYS_SOFTWARE=1 LP_NUM_THREADS=1 GSK_RENDERER=cairo GTK_A11Y=none NO_AT_BRIDGE=1 \
        timeout -k 5 90 dbus-run-session --config-file="$tmp/bus.conf" -- \
        bash -c 'DBUS_SYSTEM_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" exec "$@"' _ "$@"
}

status=0
[ "${1:-prefs}" != prefs ] || private memory gjs -m "$repo/tests/prefs-test.js" "$ext" "$shots" || status=1
[ "${1:-shell}" != shell ] || private keyfile python3 "$repo/tests/shell-test.py" "$tmp" "$shots" || status=1
exit $status
