# mouse-zoom

Full-screen zoom in / zoom out for GNOME Shell 48 that follows the mouse pointer.
Built because the stock GNOME magnifier wasn't working on this Debian 13 machine.

## Shortcuts

| Action    | Keys                         |
|-----------|------------------------------|
| Zoom in   | `Super` + `=` (or keypad `+`) |
| Zoom out  | `Super` + `-` (or keypad `-`) |
| Reset 1×  | `Super` + `0` (or keypad `0`), or `Super` + `Space` |
| Zoom with wheel | `Super` + scroll up / down |

There is also a magnifier icon in the top bar showing the current zoom level, with the same actions in its menu.

Just move the mouse to pan: the spot under the cursor always stays under the cursor, so clicks land where you see them.
Only the monitor the pointer is on is zoomed.

`Super` + `Space` is GNOME's default "switch keyboard layout" shortcut. Remove it from
`org.gnome.desktop.wm.keybindings switch-input-source` (or Settings → Keyboard) so the reset works.

On X11, Super+scroll uses a small helper (`extension/scroll-grab.py`, Python 3 + libX11, no extra
packages) that the extension starts and stops by itself.

## Screenshots

![Sample color palette on the left and Zoom share magnifying the Sunset swatch around the pointer on the right](screenshots/mirror.png)

Zoom share mirrors the sample window at 2× using a simulated zoom level.

## Cursor size

The cursor stays its normal size while zoomed (also in Zoom share). To have it drawn enlarged
by the zoom level instead (handy when sharing your whole screen), run
`gsettings $S set magnify-cursor true` (see Settings below).

## Sharing a single window (Meet, Zoom, OBS)

Sharing **the entire screen** already shows the zoom. Sharing **one window or a browser tab** doesn't:
those are captured from the app's own pixels, which the compositor never touches.

For that, use **Zoom share**: top-bar magnifier icon → *Share a window with zoom…*
(or run `python3 extension/zoom-share.py`). Pick the window, and a "Zoom share: …" window
opens that mirrors it with your zoom and the cursor. In Meet/Zoom choose
**Window → "Zoom share: …"**. The mirror can sit behind other windows or on your other
monitor, but not minimized. Right-click it to switch windows. X11 only; needs `python3-gi`,
`python3-cairo` and `python3-numpy` (installed by default on Debian GNOME).

Browser **tab** sharing can't show the zoom; share the browser window through Zoom share instead.

## Install

```bash
./install.sh
```

On X11 then press `Alt+F2`, type `r`, press Enter (restarts GNOME Shell, keeps your windows). On Wayland, log out and back in.

`install.sh` symlinks `extension/` into `~/.local/share/gnome-shell/extensions/mouse-zoom@local`, so after editing code you only need to restart the shell again.

## Uninstall

```bash
./uninstall.sh
```

## Settings

All settings live under `org.gnome.shell.extensions.mouse-zoom`. Change them with `gsettings`:

```bash
S="--schemadir $HOME/Applications/mouse-zoom/extension/schemas org.gnome.shell.extensions.mouse-zoom"
gsettings $S set zoom-step 1.5          # bigger steps (default 1.25)
gsettings $S set max-zoom 16            # default 10
gsettings $S set pixelated true         # sharp pixels instead of smooth (applies on next zoom-in from 1x)
gsettings $S set show-indicator false   # hide top-bar icon
gsettings $S set scroll-zoom false      # turn off Super+scroll
gsettings $S set zoom-in "['<Super>equal']"
```

Keybinding changes take effect after a shell restart.

## Logs

```bash
journalctl --user -b -o cat /usr/bin/gnome-shell | grep -iE "mouse-zoom|JS ERROR"
```
