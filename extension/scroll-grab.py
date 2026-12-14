#!/usr/bin/env python3
# X11 helper for Mouse Zoom: grabs Super+scroll-wheel on the root window and
# prints "in" / "out" per wheel notch on stdout. The extension spawns it and
# reads its stdout. Needed because on X11 scroll events over app windows go to
# the app, never to GNOME Shell, and GJS has no API for an X passive grab.
#
# Uses only ctypes + libX11 (no python3-xlib dependency).
# Exits when its parent (the shell) dies or stops reading stdout.

import ctypes
import ctypes.util
import os
import select
import signal
import sys

ButtonPress = 4
Button4, Button5 = 4, 5           # wheel up / down
LockMask, Mod2Mask, Mod4Mask = 1 << 1, 1 << 4, 1 << 6   # Caps, NumLock, Super
ButtonPressMask = 1 << 2
GrabModeAsync = 1


class XButtonEvent(ctypes.Structure):
    _fields_ = [
        ('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int),
        ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('root', ctypes.c_ulong),
        ('subwindow', ctypes.c_ulong), ('time', ctypes.c_ulong),
        ('x', ctypes.c_int), ('y', ctypes.c_int), ('x_root', ctypes.c_int), ('y_root', ctypes.c_int),
        ('state', ctypes.c_uint), ('button', ctypes.c_uint), ('same_screen', ctypes.c_int),
    ]


class XEvent(ctypes.Union):
    _fields_ = [('type', ctypes.c_int), ('xbutton', XButtonEvent), ('pad', ctypes.c_long * 24)]


class XErrorEvent(ctypes.Structure):
    _fields_ = [
        ('type', ctypes.c_int), ('display', ctypes.c_void_p), ('resourceid', ctypes.c_ulong),
        ('serial', ctypes.c_ulong), ('error_code', ctypes.c_ubyte),
        ('request_code', ctypes.c_ubyte), ('minor_code', ctypes.c_ubyte),
    ]


def main():
    # Die with the parent (prctl PR_SET_PDEATHSIG = 1).
    libc = ctypes.CDLL(ctypes.util.find_library('c'), use_errno=True)
    libc.prctl(1, signal.SIGTERM, 0, 0, 0)

    x = ctypes.CDLL('libX11.so.6')
    x.XOpenDisplay.restype = ctypes.c_void_p
    x.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x.XDefaultRootWindow.restype = ctypes.c_ulong
    x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
    x.XGrabButton.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong,
                              ctypes.c_int, ctypes.c_uint, ctypes.c_int, ctypes.c_int,
                              ctypes.c_ulong, ctypes.c_ulong]
    x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    x.XPending.argtypes = [ctypes.c_void_p]
    x.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.POINTER(XEvent)]
    x.XConnectionNumber.argtypes = [ctypes.c_void_p]

    errors = []
    HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.POINTER(XErrorEvent))

    def on_error(_dpy, ev):
        errors.append(ev.contents.error_code)
        return 0
    handler = HANDLER(on_error)
    x.XSetErrorHandler(handler)

    dpy = x.XOpenDisplay(None)
    if not dpy:
        print('error: cannot open X display', file=sys.stderr)
        return 1
    root = x.XDefaultRootWindow(dpy)

    # Grab with every combination of CapsLock / NumLock so they don't block it.
    for button in (Button4, Button5):
        for extra in (0, LockMask, Mod2Mask, LockMask | Mod2Mask):
            x.XGrabButton(dpy, button, Mod4Mask | extra, root, 0, ButtonPressMask,
                          GrabModeAsync, GrabModeAsync, 0, 0)
    x.XSync(dpy, 0)
    if errors:
        # BadAccess (10): another client already holds the grab.
        print(f'error: XGrabButton failed (X error {errors[0]})', file=sys.stderr)
        return 1

    out = sys.stdout.fileno()
    poller = select.poll()
    poller.register(x.XConnectionNumber(dpy), select.POLLIN)
    # Watching the write end of the pipe reports POLLERR once the reader is
    # gone (e.g. the shell restarted with Alt+F2 r and exec'd itself).
    poller.register(out, 0)

    ev = XEvent()
    while True:
        for fd, flags in poller.poll():
            if fd == out and flags & (select.POLLERR | select.POLLHUP):
                return 0
        while x.XPending(dpy):
            x.XNextEvent(dpy, ctypes.byref(ev))
            if ev.type != ButtonPress:
                continue
            word = {Button4: 'in', Button5: 'out'}.get(ev.xbutton.button)
            if word:
                try:
                    os.write(out, (word + '\n').encode())
                except OSError:
                    return 0


if __name__ == '__main__':
    sys.exit(main())
