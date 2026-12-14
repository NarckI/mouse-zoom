#!/usr/bin/env python3
"""Zoom share: mirror one app window with Mouse Zoom's zoom applied.

Screen-sharing apps (Meet, Zoom, OBS) capture a single window from the app's
own pixels, so the compositor's zoom never shows up there. This program copies
a chosen window's pixels (X11, works even when it is covered), zooms them
around the pointer by the same level as the Mouse Zoom extension (read over
D-Bus) and draws the cursor (enlarged only if magnify-cursor is on). Share *this* window instead of the app.

Right-click the mirror to pick another window. X11 only. Needs python3-gi
(GTK 3), python3-cairo and python3-numpy.
"""

import ctypes
import ctypes.util
import os
import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402

import cairo  # noqa: E402
import numpy as np  # noqa: E402

FPS = 30
DBUS_PATH = "/local/MouseZoom"
DBUS_IFACE = "local.MouseZoom"
TITLE_PREFIX = "Zoom share"
SCHEMA = "org.gnome.shell.extensions.mouse-zoom"


def load_settings():
    """The extension's GSettings (from its schemas/ folder), or None."""
    try:
        src = Gio.SettingsSchemaSource.new_from_directory(
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "schemas"),
            Gio.SettingsSchemaSource.get_default(), False)
        schema = src.lookup(SCHEMA, False)
        return Gio.Settings.new_full(schema, None, None) if schema else None
    except GLib.Error:
        return None

# ---------------------------------------------------------------- Xlib (ctypes)

c_ulong, c_long, c_int, c_uint, c_void_p = ctypes.c_ulong, ctypes.c_long, ctypes.c_int, ctypes.c_uint, ctypes.c_void_p


class XImage(ctypes.Structure):
    _fields_ = [
        ("width", c_int), ("height", c_int), ("xoffset", c_int), ("format", c_int),
        ("data", c_void_p), ("byte_order", c_int), ("bitmap_unit", c_int),
        ("bitmap_bit_order", c_int), ("bitmap_pad", c_int), ("depth", c_int),
        ("bytes_per_line", c_int), ("bits_per_pixel", c_int),
        ("red_mask", c_ulong), ("green_mask", c_ulong), ("blue_mask", c_ulong),
        ("obdata", c_void_p), ("funcs", c_void_p * 6),
    ]


class XWindowAttributes(ctypes.Structure):
    _fields_ = [
        ("x", c_int), ("y", c_int), ("width", c_int), ("height", c_int),
        ("border_width", c_int), ("depth", c_int), ("visual", c_void_p), ("root", c_ulong),
        ("class_", c_int), ("bit_gravity", c_int), ("win_gravity", c_int),
        ("backing_store", c_int), ("backing_planes", c_ulong), ("backing_pixel", c_ulong),
        ("save_under", c_int), ("colormaps", c_ulong), ("map_installed", c_int),
        ("map_state", c_int), ("all_event_masks", c_long), ("your_event_mask", c_long),
        ("do_not_propagate_mask", c_long), ("override_redirect", c_int), ("screen", c_void_p),
    ]


class XFixesCursorImage(ctypes.Structure):
    _fields_ = [
        ("x", ctypes.c_short), ("y", ctypes.c_short),
        ("width", ctypes.c_ushort), ("height", ctypes.c_ushort),
        ("xhot", ctypes.c_ushort), ("yhot", ctypes.c_ushort),
        ("cursor_serial", c_ulong), ("pixels", ctypes.POINTER(c_ulong)),
        ("atom", c_ulong), ("name", ctypes.c_char_p),
    ]


XErrorHandler = ctypes.CFUNCTYPE(c_int, c_void_p, c_void_p)


class X11:
    """The few Xlib calls we need, on our own connection (separate from GTK's)."""

    def __init__(self):
        self.x = x = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
        self.xf = xf = ctypes.CDLL(ctypes.util.find_library("Xfixes") or "libXfixes.so.3")
        self.libc = ctypes.CDLL(None)
        x.XOpenDisplay.restype = c_void_p
        x.XDefaultRootWindow.restype = c_ulong
        x.XDefaultRootWindow.argtypes = [c_void_p]
        x.XInternAtom.restype = c_ulong
        x.XInternAtom.argtypes = [c_void_p, ctypes.c_char_p, c_int]
        x.XGetImage.restype = ctypes.POINTER(XImage)
        x.XGetImage.argtypes = [c_void_p, c_ulong, c_int, c_int, c_uint, c_uint, c_ulong, c_int]
        x.XDestroyImage.argtypes = [ctypes.POINTER(XImage)]
        x.XGetWindowAttributes.argtypes = [c_void_p, c_ulong, ctypes.POINTER(XWindowAttributes)]
        x.XTranslateCoordinates.argtypes = [c_void_p, c_ulong, c_ulong, c_int, c_int,
                                            ctypes.POINTER(c_int), ctypes.POINTER(c_int),
                                            ctypes.POINTER(c_ulong)]
        x.XQueryPointer.argtypes = [c_void_p, c_ulong] + [ctypes.POINTER(c_ulong)] * 2 + \
            [ctypes.POINTER(c_int)] * 4 + [ctypes.POINTER(c_uint)]
        x.XGetWindowProperty.argtypes = [c_void_p, c_ulong, c_ulong, c_long, c_long, c_int, c_ulong,
                                         ctypes.POINTER(c_ulong), ctypes.POINTER(c_int),
                                         ctypes.POINTER(c_ulong), ctypes.POINTER(c_ulong),
                                         ctypes.POINTER(c_void_p)]
        x.XFree.argtypes = [c_void_p]
        x.XSync.argtypes = [c_void_p, c_int]
        xf.XFixesGetCursorImage.restype = ctypes.POINTER(XFixesCursorImage)
        xf.XFixesGetCursorImage.argtypes = [c_void_p]

        self.dpy = x.XOpenDisplay(None)
        if not self.dpy:
            raise RuntimeError("cannot open X display (zoom share needs an X11 session)")
        self.root = x.XDefaultRootWindow(self.dpy)
        # A window that disappears makes XGetImage fail with BadMatch/BadWindow;
        # the default handler would exit the process. Remember errors instead.
        self.error = False

        def on_error(_dpy, _ev):
            self.error = True
            return 0
        self._handler = XErrorHandler(on_error)
        x.XSetErrorHandler(self._handler)
        self._atoms = {}

    def atom(self, name):
        if name not in self._atoms:
            self._atoms[name] = self.x.XInternAtom(self.dpy, name.encode(), 0)
        return self._atoms[name]

    def prop(self, win, name, fmt_type=0):
        """Returns (format, bytes) of a window property, or (0, b"")."""
        typ, fmt, n, after, data = c_ulong(), c_int(), c_ulong(), c_ulong(), c_void_p()
        ok = self.x.XGetWindowProperty(self.dpy, win, self.atom(name), 0, 1 << 20, 0, fmt_type,
                                       ctypes.byref(typ), ctypes.byref(fmt), ctypes.byref(n),
                                       ctypes.byref(after), ctypes.byref(data))
        if ok != 0 or not data.value:
            return 0, b""
        # Format-32 items are C longs (8 bytes on 64-bit), not 4 bytes.
        size = {8: 1, 16: 2, 32: ctypes.sizeof(c_long)}.get(fmt.value, 1)
        raw = ctypes.string_at(data.value, n.value * size)
        self.x.XFree(data)
        return fmt.value, raw

    def longs(self, win, name):
        fmt, raw = self.prop(win, name)
        if fmt != 32:
            return []
        return list(np.frombuffer(raw, dtype=np.int64))

    def window_name(self, win):
        _fmt, raw = self.prop(win, "_NET_WM_NAME")
        if not raw:
            _fmt, raw = self.prop(win, "WM_NAME")
        return raw.decode("utf-8", "replace")

    def client_windows(self):
        """[(xid, title)] of normal top-level windows, in stacking order."""
        wins = self.longs(self.root, "_NET_CLIENT_LIST_STACKING") or self.longs(self.root, "_NET_CLIENT_LIST")
        normal = self.atom("_NET_WM_WINDOW_TYPE_NORMAL")
        dialog = self.atom("_NET_WM_WINDOW_TYPE_DIALOG")
        out = []
        for w in reversed(wins):
            types = self.longs(int(w), "_NET_WM_WINDOW_TYPE")
            if types and not ({normal, dialog} & set(types)):
                continue
            title = self.window_name(int(w))
            if title.startswith(TITLE_PREFIX):
                continue
            out.append((int(w), title or f"0x{int(w):x}"))
        return out

    def geometry(self, win):
        """(root_x, root_y, width, height) of the window, or None if it's gone."""
        self.error = False
        a = XWindowAttributes()
        if not self.x.XGetWindowAttributes(self.dpy, win, ctypes.byref(a)) or self.error:
            return None
        rx, ry, child = c_int(), c_int(), c_ulong()
        self.x.XTranslateCoordinates(self.dpy, win, self.root, 0, 0,
                                     ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(child))
        if self.error:
            return None
        return rx.value, ry.value, a.width, a.height, a.map_state == 2  # IsViewable

    def frame_extents(self, win):
        """GTK client-side shadow margins (left, right, top, bottom)."""
        v = self.longs(win, "_GTK_FRAME_EXTENTS")
        return tuple(int(i) for i in v) if len(v) == 4 else (0, 0, 0, 0)

    def grab(self, win, x, y, w, h):
        """Window pixels as an (h, w, 4) uint32 BGRX array, or None."""
        self.error = False
        img = self.x.XGetImage(self.dpy, win, x, y, w, h, 0xFFFFFFFF, 2)  # ZPixmap
        self.x.XSync(self.dpy, 0)
        if not img or self.error:
            return None
        try:
            im = img.contents
            if im.bits_per_pixel != 32:
                return None
            buf = (ctypes.c_uint8 * (im.bytes_per_line * im.height)).from_address(im.data)
            arr = np.frombuffer(buf, dtype=np.uint8).reshape(im.height, im.bytes_per_line)
            arr = arr[:, :im.width * 4].copy()
        finally:
            self.x.XDestroyImage(img)
        arr = arr.view(np.uint32)
        arr |= np.uint32(0xFF000000)  # ignore window alpha (ARGB visuals)
        return arr

    def pointer(self):
        r, c = c_ulong(), c_ulong()
        rx, ry, wx, wy, m = c_int(), c_int(), c_int(), c_int(), c_uint()
        self.x.XQueryPointer(self.dpy, self.root, ctypes.byref(r), ctypes.byref(c),
                             ctypes.byref(rx), ctypes.byref(ry), ctypes.byref(wx),
                             ctypes.byref(wy), ctypes.byref(m))
        return rx.value, ry.value

    def cursor(self):
        """(serial, ARGB32 premultiplied array, xhot, yhot) of the current cursor."""
        p = self.xf.XFixesGetCursorImage(self.dpy)
        if not p:
            return None
        ci = p.contents
        n = ci.width * ci.height
        px = np.ctypeslib.as_array(ci.pixels, shape=(n,)).astype(np.uint32)
        res = (ci.cursor_serial, px.reshape(ci.height, ci.width).copy(), ci.xhot, ci.yhot)
        self.x.XFree(p)
        return res


# ---------------------------------------------------------------- zoom level


class ZoomLevel:
    """Follows the extension's animated zoom level over D-Bus."""

    def __init__(self):
        self.value = 1.0
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        self.bus.signal_subscribe(None, DBUS_IFACE, "ZoomChanged", DBUS_PATH, None,
                                  Gio.DBusSignalFlags.NONE, self._on_signal)
        try:
            res = self.bus.call_sync("org.gnome.Shell", DBUS_PATH, DBUS_IFACE, "GetZoom",
                                     None, GLib.VariantType("(d)"), Gio.DBusCallFlags.NONE, 500, None)
            self.value = res.unpack()[0]
        except GLib.Error as e:
            print(f"zoom-share: extension not reachable ({e.message}); showing 1x until it zooms",
                  file=sys.stderr)

    def _on_signal(self, _conn, _sender, _path, _iface, _name, params):
        self.value = params.unpack()[0]


# ---------------------------------------------------------------- UI


class Picker(Gtk.Window):
    """Small list of open windows; calls on_pick(xid, title)."""

    def __init__(self, x11, on_pick, parent=None):
        super().__init__(title="Mouse Zoom: choose a window to share")
        self.x11, self.on_pick = x11, on_pick
        if parent:
            self.set_transient_for(parent)
        self.set_default_size(460, 380)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8, margin=12)
        label = Gtk.Label(xalign=0, wrap=True)
        label.set_markup("Pick the window to mirror. A <b>Zoom share</b> window opens: share "
                         "<b>that</b> window in Meet, Zoom or OBS. It follows your zoom and can sit "
                         "behind other windows or on another monitor, but not minimized.")
        box.pack_start(label, False, False, 0)
        self.listbox = Gtk.ListBox()
        self.listbox.connect("row-activated", self._activated)
        sw = Gtk.ScrolledWindow(vexpand=True)
        sw.add(self.listbox)
        box.pack_start(sw, True, True, 0)
        buttons = Gtk.Box(spacing=8)
        refresh = Gtk.Button(label="Refresh")
        refresh.connect("clicked", lambda *_: self.fill())
        share = Gtk.Button(label="Share")
        share.get_style_context().add_class("suggested-action")
        share.connect("clicked", lambda *_: self._activated(self.listbox, self.listbox.get_selected_row()))
        buttons.pack_end(share, False, False, 0)
        buttons.pack_end(refresh, False, False, 0)
        box.pack_start(buttons, False, False, 0)
        self.add(box)
        self.fill()

    def fill(self):
        for row in self.listbox.get_children():
            self.listbox.remove(row)
        for xid, title in self.x11.client_windows():
            row = Gtk.ListBoxRow()
            row.xid, row.title = xid, title
            row.add(Gtk.Label(label=title, xalign=0, ellipsize=3, margin=6))
            self.listbox.add(row)
        self.listbox.show_all()
        first = self.listbox.get_row_at_index(0)
        if first:
            self.listbox.select_row(first)

    def _activated(self, _lb, row):
        if row is None:
            return
        self.on_pick(row.xid, row.title)
        self.destroy()


class Mirror(Gtk.Window):
    def __init__(self, x11, zoom, xid, title):
        super().__init__()
        self.x11, self.zoom = x11, zoom
        self.settings = load_settings()
        self.surface = None
        self.cursor_cache = (None, None, 0, 0)  # serial, surface, xhot, yhot
        self.state = None  # (frame w, frame h, pointer x, pointer y, inside)
        da = Gtk.DrawingArea()
        da.connect("draw", self._draw)
        da.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
        da.connect("button-press-event", self._on_button)
        self.area = da
        self.add(da)
        self.connect("destroy", Gtk.main_quit)
        self.set_target(xid, title)
        self.timer = GLib.timeout_add(1000 // FPS, self._tick)

    def set_target(self, xid, title):
        self.xid, self.title_text = xid, title
        self.set_title(f"{TITLE_PREFIX}: {title}")
        g = self.x11.geometry(xid)
        if g:
            _x, _y, w, h, _v = g
            s = min(1.0, 960 / max(w, 1), 720 / max(h, 1))
            self.resize(max(320, int(w * s)), max(200, int(h * s)))

    def _on_button(self, _w, ev):
        if ev.button == 3:
            menu = Gtk.Menu()
            item = Gtk.MenuItem(label="Share another window…")
            item.connect("activate", lambda *_: Picker(self.x11, self.set_target, self).show_all())
            menu.append(item)
            menu.show_all()
            menu.popup_at_pointer(ev)
        return True

    def _tick(self):
        g = self.x11.geometry(self.xid)
        if not g:
            self.surface = None
            self.set_title(f"{TITLE_PREFIX}: (window closed — right-click to pick another)")
            self.area.queue_draw()
            return True
        wx, wy, w, h, viewable = g
        if not viewable:  # minimized or on another workspace: keep the last frame
            return True
        left, right, top, bottom = self.x11.frame_extents(self.xid)
        cw, ch = w - left - right, h - top - bottom
        if cw <= 0 or ch <= 0:
            left = right = top = bottom = 0
            cw, ch = w, h
        arr = self.x11.grab(self.xid, left, top, cw, ch)
        if arr is None:
            return True
        self._arr = arr  # keep the buffer alive while cairo uses it
        self.surface = cairo.ImageSurface.create_for_data(
            memoryview(arr).cast("B"), cairo.FORMAT_RGB24, cw, ch, cw * 4)
        px, py = self.x11.pointer()
        px, py = px - wx - left, py - wy - top
        self.state = (cw, ch, px, py, 0 <= px < cw and 0 <= py < ch)
        self.area.queue_draw()
        return True

    def _cursor_surface(self):
        cur = self.x11.cursor()
        if not cur:
            return None, 0, 0
        serial, px, xh, yh = cur
        if serial != self.cursor_cache[0]:
            h, w = px.shape
            surf = cairo.ImageSurface.create_for_data(memoryview(px).cast("B"), cairo.FORMAT_ARGB32, w, h, w * 4)
            self.cursor_cache = (serial, surf, xh, yh, px)
        return self.cursor_cache[1], self.cursor_cache[2], self.cursor_cache[3]

    def _draw(self, widget, cr):
        W, H = widget.get_allocated_width(), widget.get_allocated_height()
        cr.set_source_rgb(0, 0, 0)
        cr.paint()
        if self.surface is None or self.state is None:
            return
        cw, ch, px, py, inside = self.state
        z = max(1.0, self.zoom.value)
        f = min(W / cw, H / ch)
        cr.translate((W - cw * f) / 2, (H - ch * f) / 2)
        cr.scale(f, f)
        cr.rectangle(0, 0, cw, ch)
        cr.clip()
        # Same mapping as the extension: the point under the pointer stays put.
        # The pivot is kept inside the window so the view never leaves it.
        cx, cy = min(max(px, 0), cw), min(max(py, 0), ch)
        cr.translate(cx, cy)
        cr.scale(z, z)
        cr.translate(-cx, -cy)
        cr.set_source_surface(self.surface, 0, 0)
        pat = cr.get_source()
        pat.set_filter(cairo.FILTER_GOOD if z * f < 3 else cairo.FILTER_FAST)
        cr.paint()
        if inside:
            surf, xh, yh = self._cursor_surface()
            if surf:
                big = self.settings.get_boolean("magnify-cursor") if self.settings else False
                cr.translate(px, py)
                if not big:
                    cr.scale(1 / z, 1 / z)  # undo the zoom: normal-size cursor
                cr.set_source_surface(surf, -xh, -yh)
                cr.paint()


def main():
    if os.environ.get("XDG_SESSION_TYPE") == "wayland" and not os.environ.get("DISPLAY"):
        print("zoom-share needs an X11 session", file=sys.stderr)
        return 1
    x11 = X11()
    zoom = ZoomLevel()
    state = {}

    def picked(xid, title):
        state["mirror"] = Mirror(x11, zoom, xid, title)
        state["mirror"].show_all()

    picker = Picker(x11, picked)
    picker.connect("destroy", lambda *_: None if "mirror" in state else Gtk.main_quit())
    picker.show_all()
    Gtk.main()
    return 0


if __name__ == "__main__":
    sys.exit(main())
