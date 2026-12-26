#!/usr/bin/env python3
"""Installs the extension into a scratch home, runs it in a real GNOME Shell (X11)
on the private display and checks that changed settings take effect at once.

Run by run.sh. Usage: shell-test.py TMP_DIR SCREENSHOT_DIR
"""
import ast
import ctypes
import json
import os
import subprocess
import sys
import time

TMP, SHOTS = sys.argv[1:3]
if os.environ["HOME"] != f"{TMP}/home" or os.environ["GSETTINGS_BACKEND"] != "keyfile":
    sys.exit("run this through run.sh: refusing to run on the real session")

UUID = "mouse-zoom@local"
SCHEMA = "org.gnome.shell.extensions.mouse-zoom"
WHEEL_UP, WHEEL_DOWN = 4, 5
failures = 0

x11 = ctypes.CDLL("libX11.so.6")
xtst = ctypes.CDLL("libXtst.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XFlush.argtypes = [ctypes.c_void_p]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
x11.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
x11.XDefaultRootWindow.restype = ctypes.c_ulong
x11.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int,
                          ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
x11.XGetImage.restype = ctypes.c_void_p
P, UL, I, UI = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_uint
x11.XCreateWindow.argtypes = [P, UL, I, I, UI, UI, UI, I, UI, P, UL, P]
x11.XCreateWindow.restype = UL
x11.XMapRaised.argtypes = x11.XDestroyWindow.argtypes = [P, UL]
x11.XSync.argtypes = [P, I]
x11.XDefaultScreen.argtypes = [P]
x11.XDefaultGC.argtypes = [P, I]
x11.XDefaultGC.restype = P
x11.XSetForeground.argtypes = [P, P, UL]
x11.XFillRectangle.argtypes = [P, UL, P, I, I, UI, UI]
dpy = x11.XOpenDisplay(None)


def key(name, down):
    code = x11.XKeysymToKeycode(dpy, x11.XStringToKeysym(name.encode()))
    xtst.XTestFakeKeyEvent(dpy, code, down, 0)


def super_key(name):
    for step in (("Super_L", 1), (name, 1), (name, 0), ("Super_L", 0)):
        key(*step)
    x11.XFlush(dpy)


def super_scroll(button):
    key("Super_L", 1)
    xtst.XTestFakeButtonEvent(dpy, button, 1, 0)
    xtst.XTestFakeButtonEvent(dpy, button, 0, 0)
    key("Super_L", 0)
    x11.XFlush(dpy)


def ev(js):
    """Evaluate JS in the shell; None while it isn't ready or on an error."""
    out = subprocess.run(
        ["gdbus", "call", "--session", "-d", "org.gnome.Shell", "-o", "/org/gnome/Shell",
         "-m", "org.gnome.Shell.Eval", f"JSON.stringify({js})"],
        capture_output=True, text=True).stdout.strip()
    if not out.startswith("(true, "):
        return None
    value = ast.literal_eval("(True, " + out[len("(true, "):])[1]
    return json.loads(json.loads(value)) if value else None


def until(js, want, timeout=15):
    end = time.monotonic() + timeout
    while (got := ev(js)) != want and time.monotonic() < end:
        time.sleep(0.1)
    return got


def check(what, got, want):
    global failures
    failures += got != want
    print(f"ok   {what}" if got == want else f"FAIL {what} (got {got!r}, want {want!r})", flush=True)


class WindowAttributes(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulong) for n in ("bg_pixmap", "bg_pixel", "border_pixmap", "border_pixel")] + \
               [(n, ctypes.c_int) for n in ("bit_gravity", "win_gravity", "backing_store")] + \
               [(n, ctypes.c_ulong) for n in ("backing_planes", "backing_pixel")] + \
               [("save_under", ctypes.c_int), ("event_mask", ctypes.c_long), ("no_propagate", ctypes.c_long),
                ("override_redirect", ctypes.c_int), ("colormap", ctypes.c_ulong), ("cursor", ctypes.c_ulong)]


def striped_window(x, y, w, h):
    """An app window with black and white lines, each one pixel wide."""
    attrs = WindowAttributes(bg_pixel=0xFFFFFF, override_redirect=1)
    win = x11.XCreateWindow(dpy, x11.XDefaultRootWindow(dpy), x, y, w, h, 0, 0, 1, None,
                            1 << 1 | 1 << 9, ctypes.byref(attrs))
    x11.XMapRaised(dpy, win)
    x11.XSync(dpy, 0)
    time.sleep(0.3)
    gc = x11.XDefaultGC(dpy, x11.XDefaultScreen(dpy))
    x11.XSetForeground(dpy, gc, 0)
    for line in range(0, w, 2):
        x11.XFillRectangle(dpy, win, gc, line, 0, 1, h)
    x11.XSync(dpy, 0)
    return win


def changes(path):
    """Save the screen around (640, 480) as an image; count neighbouring pixels that differ."""
    w, h = 320, 100
    image = x11.XGetImage(dpy, x11.XDefaultRootWindow(dpy), 480, 430, w, h, 0xFFFFFFFF, 2)
    raw = ctypes.string_at(ctypes.cast(image + 16, ctypes.POINTER(ctypes.c_void_p))[0], w * h * 4)
    px = [raw[i:i + 3][::-1] for i in range(0, len(raw), 4)]
    with open(path, "wb") as f:
        f.write(b"P6 %d %d 255\n" % (w, h) + b"".join(px))
    return sum(px[i] != px[i + 1] for i in range(len(px) - 1) if (i + 1) % w)


def setting(name, value):
    subprocess.run(["gsettings", "set", SCHEMA, name, value], check=True)


LEVEL = "globalThis.E.stateObj._zoomer.level"
VIEW = "globalThis.E.stateObj._zoomer"

subprocess.run([f"{TMP}/install.sh"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
subprocess.run(["gsettings", "set", "org.gnome.shell", "welcome-dialog-last-shown-version", "999"], check=True)
subprocess.run(["gsettings", "set", "org.gnome.desktop.media-handling", "automount", "false"], check=True)
check("install.sh installs prefs.js",
      os.path.isfile(f"{TMP}/home/.local/share/gnome-shell/extensions/{UUID}/prefs.js"), True)

log = open(f"{TMP}/shell.log", "w")
shell = subprocess.Popen(["gnome-shell", "--x11", "--unsafe-mode"], stdout=log, stderr=log)
try:
    until("1", 1, 40)
    ev("import('resource:///org/gnome/shell/ui/main.js').then(m => { globalThis.M = m; }) && 1")
    until("!!(globalThis.E = globalThis.M?.extensionManager.lookup('%s'))" % UUID, True)
    check("extension is active and has preferences", until("[E.state, E.hasPrefs]", [1, True]), [1, True])
    if failures:
        sys.exit(1)

    until("M.layoutManager._startingUp", False)  # shortcuts are off until then
    # The first fake key makes X switch to its test keyboard, and the shell takes
    # its shortcut grabs anew; a key pressed during that is lost. Get it over with.
    key("Shift_L", 1)
    key("Shift_L", 0)
    x11.XFlush(dpy)
    time.sleep(1)
    super_key("equal")
    check("Super+= zooms in", until(LEVEL, 1.25), 1.25)
    setting("zoom-step", "2.0")
    super_key("equal")
    check("zoom-step applies to the next step", until(LEVEL, 2.5), 2.5)

    # Look at real pixels: 1 px stripes at 8x. Smoothing blends nearly every
    # pixel into its neighbour, sharp pixels come in runs of 8.
    ev("(M.overview.hide(), 1)")
    window = striped_window(540, 380, 200, 200)
    xtst.XTestFakeMotionEvent(dpy, 0, 640, 480, 0)
    x11.XFlush(dpy)
    ev(f"{VIEW}._setTarget(8)")
    until(f"{VIEW}.current", 8)
    time.sleep(1)
    smooth = changes(f"{SHOTS}/zoom-smooth.ppm")
    setting("pixelated", "true")
    time.sleep(1)
    sharp = changes(f"{SHOTS}/zoom-pixelated.ppm")
    check(f"pixelated on while zoomed ({smooth} -> {sharp} colour changes)", 0 < sharp < smooth / 2, True)
    setting("pixelated", "false")
    time.sleep(1)
    again = changes(f"{SHOTS}/zoom-smooth.ppm")
    check(f"pixelated off while zoomed ({again})", again > sharp * 2, True)
    x11.XDestroyWindow(dpy, window)
    ev(f"{VIEW}._setTarget(2.5)")
    until(f"{VIEW}.current", 2.5)

    cursor = f"[{VIEW}._cursorHolder?.scale_x ?? null, {VIEW}._view.get_n_children(), " \
             f"{VIEW}._cursorTracker.get_pointer_visible()]"
    setting("magnify-cursor", "true")
    check("magnify-cursor on while zoomed", until(cursor, [2.5, 2, False]), [2.5, 2, False])
    setting("magnify-cursor", "false")
    check("magnify-cursor off while zoomed", until(cursor, [None, 1, True]), [None, 1, True])

    setting("max-zoom", "1.5")
    check("lower max-zoom pulls the zoom down", until(LEVEL, 1.5), 1.5)
    super_key("space")
    check("Super+Space resets and removes the view", until(f"[{LEVEL}, {VIEW}._view]", [1, None]), [1, None])

    label = "E.stateObj._indicator.menu._getMenuItems().map(i => i.label?.text).filter(t => /^Zoom in/.test(t))[0]"
    check("menu shows the shortcut", ev(label), "Zoom in  (Super + =)")
    setting("max-zoom", "10.0")
    setting("zoom-in", "['<Super>F9']")
    check("menu follows a changed shortcut", until(label, "Zoom in  (Super + F9)"), "Zoom in  (Super + F9)")
    super_key("equal")
    time.sleep(0.5)
    check("old shortcut stops working without a restart", ev(LEVEL), 1)
    super_key("F9")
    check("new shortcut works without a restart", until(LEVEL, 2), 2)
    super_key("0")
    until(LEVEL, 1)

    def wheel(button, want):
        # The helper needs a moment to start and take its grab.
        end = time.monotonic() + 15
        while time.monotonic() < end and ev(LEVEL) != want:
            super_scroll(button)
            if until(LEVEL, want, 1) == want:
                break
        return ev(LEVEL)

    check("Super+scroll zooms in", wheel(WHEEL_UP, 2), 2)
    check("Super+scroll zooms out", wheel(WHEEL_DOWN, 1), 1)
    setting("scroll-zoom", "false")
    check("scroll-zoom off stops the helper", until("!E.stateObj._grabProc", True), True)
    time.sleep(0.5)
    super_scroll(WHEEL_UP)
    time.sleep(1)
    check("scroll-zoom off: scrolling does nothing", ev(LEVEL), 1)
    setting("scroll-zoom", "true")
    check("scroll-zoom on again works", wheel(WHEEL_UP, 2), 2)

    setting("show-indicator", "false")
    check("show-indicator hides the icon", until("!E.stateObj._indicator", True), True)
    setting("show-indicator", "true")
    check("show-indicator shows the icon", until("!!E.stateObj._indicator", True), True)

    ev(f"M.extensionManager.disableExtension('{UUID}') && 1")
    check("extension disables cleanly while zoomed", until("[E.state, !!E.stateObj._settings]", [2, False]), [2, False])
finally:
    shell.terminate()
    try:
        shell.wait(10)
    except subprocess.TimeoutExpired:
        shell.kill()
    log.close()

errors = [line for line in open(f"{TMP}/shell.log", errors="replace") if "mouse-zoom" in line]
check("no errors from the extension in the shell log", errors, [])
print(f"shell: {failures} FAILED" if failures else "shell: all passed")
sys.exit(1 if failures else 0)
