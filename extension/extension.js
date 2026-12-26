// Mouse Zoom — full-screen zoom that follows the mouse pointer.
//
// How it works: a Clutter.Clone of Main.uiGroup (everything the shell draws,
// including all windows) is placed in a clipped "view" actor that covers the
// monitor the pointer is on. The clone is scaled around the pointer so the
// point under the real cursor stays exactly under it. Because of that, clicks
// always land on what you see, and moving the mouse pans the zoomed view.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TICK_MS = 16;          // ~60 fps pointer polling while zoomed
const EASE = 0.25;           // fraction of remaining zoom distance per tick
const SNAP = 0.002;          // treat zoom as settled below this difference
const OVERLAY_GUARD_US = 15 * 1000 * 1000; // a Super+scroll suppresses the overview for one Super release within 15 s

// D-Bus interface used by zoom-share.py (the window mirror) to follow the zoom level.
const DBUS_PATH = '/local/MouseZoom';
const DBUS_IFACE = `<node>
  <interface name="local.MouseZoom">
    <method name="GetZoom"><arg type="d" direction="out" name="zoom"/></method>
    <signal name="ZoomChanged"><arg type="d" name="zoom"/></signal>
  </interface>
</node>`;

// Draws the cursor sprite texture (copied from GNOME's ui/magnifier.js, which
// doesn't export it). Its preferred size is the sprite's logical size.
const MouseSpriteContent = GObject.registerClass({
    Implements: [Clutter.Content],
}, class MouseSpriteContent extends GObject.Object {
    _init() {
        super._init();
        this._texture = null;
        this._scale = 1;
    }

    vfunc_get_preferred_size() {
        if (!this._texture)
            return [false, 0, 0];
        return [true, this._texture.get_width() / this._scale, this._texture.get_height() / this._scale];
    }

    vfunc_paint_content(actor, node, _paintContext) {
        if (!this._texture)
            return;
        const [minFilter, magFilter] = actor.get_content_scaling_filters();
        const textureNode = new Clutter.TextureNode(this._texture, null, minFilter, magFilter);
        node.add_child(textureNode);
        textureNode.add_rectangle(actor.get_content_box());
    }

    set texture(tex) {
        if (this._texture === tex)
            return;
        this._texture = tex;
        // HiDPI cursor themes ship 2x sprites; guess the factor like magnifier.js does.
        if (tex) {
            const avg = (tex.get_width() + tex.get_height()) / 2;
            this._scale = Math.max(1, Math.floor(avg / Meta.prefs_get_cursor_size() + 0.1));
        }
        this.invalidate();
        this.invalidate_size();
    }
});

// Sharp pixels: the clone is first drawn at 1x into a texture, which is then
// enlarged with nearest-neighbour filtering. (Clutter can't set a filter on a clone.)
const PixelatedEffect = GObject.registerClass(
class PixelatedEffect extends Clutter.OffscreenEffect {
    vfunc_paint_target(node, paintContext) {
        this.get_pipeline()?.set_layer_filters(0, Cogl.PipelineFilter.NEAREST, Cogl.PipelineFilter.NEAREST);
        super.vfunc_paint_target(node, paintContext);
    }
});

class Zoomer {
    constructor(settings) {
        this._settings = settings;
        this._target = 1.0;
        this._current = 1.0;
        this._monitor = null;
        this._view = null;
        this._clone = null;
        this._tickId = 0;
        this._unredirectDisabled = false;
        this._lastPointer = [NaN, NaN];
        this._lastZoom = NaN;
        this.onChanged = null;       // target level changed (indicator)
        this.onCurrentChanged = null; // animated level changed (D-Bus)
        this._cursorTracker = global.backend.get_cursor_tracker();
        this._cursorHidden = false;

        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._monitor = null;
        });

        // Settings changed while zoomed in apply to the view at once.
        this._settings.connectObject(
            'changed::pixelated', () => this._syncFilter(),
            'changed::magnify-cursor', () => this._syncCursor(),
            'changed::max-zoom', () => {
                const max = this._settings.get_double('max-zoom');
                if (this._target > max)
                    this._setTarget(max);
            }, this);
    }

    get level() {
        return this._target;
    }

    get current() {
        return this._current;
    }

    zoomIn() {
        const step = this._settings.get_double('zoom-step');
        const max = this._settings.get_double('max-zoom');
        this._setTarget(Math.min(max, this._target * step));
    }

    zoomOut() {
        const step = this._settings.get_double('zoom-step');
        let z = this._target / step;
        if (z < 1.05)
            z = 1.0;
        this._setTarget(z);
    }

    reset() {
        this._setTarget(1.0);
    }

    _setTarget(z) {
        this._target = z;
        if (z > 1.0)
            this._ensureView();
        this._startTick();
        this.onChanged?.(z);
    }

    _ensureView() {
        if (this._view)
            return;

        this._view = new St.Widget({
            reactive: false,
            clip_to_allocation: true,
            style: 'background-color: black;',
        });
        this._clone = new Clutter.Clone({source: Main.uiGroup, reactive: false});
        this._syncFilter();
        this._view.add_child(this._clone);
        this._syncCursor();
        global.stage.add_child(this._view);
        this._monitor = null;

        if (!this._unredirectDisabled) {
            // Fullscreen apps (video, games) bypass the compositor unless we
            // ask it not to; without this they would not be magnified.
            global.compositor.disable_unredirect();
            this._unredirectDisabled = true;
        }
    }

    _syncFilter() {
        if (!this._clone)
            return;
        this._clone.remove_effect_by_name('pixelated');
        if (this._settings.get_boolean('pixelated'))
            this._clone.add_effect_with_name('pixelated', new PixelatedEffect());
    }

    _syncCursor() {
        const want = this._settings.get_boolean('magnify-cursor');
        if (!this._view || want === !!this._cursorHolder)
            return;
        if (want)
            this._createCursor();
        else
            this._destroyCursor();
        this._lastZoom = NaN; // place the new cursor on the next tick
    }

    // Magnified cursor: the real cursor is hidden and its sprite is drawn in the
    // view at the pointer, scaled by the zoom level (like GNOME's magnifier).
    _createCursor() {
        this._cursorHolder = new Clutter.Actor();
        this._cursorSprite = new Clutter.Actor({request_mode: Clutter.RequestMode.CONTENT_SIZE});
        this._cursorSprite.content = new MouseSpriteContent();
        this._cursorHolder.add_child(this._cursorSprite);
        this._view.add_child(this._cursorHolder);
        this._updateCursorSprite();
        this._cursorTracker.connectObject('cursor-changed', () => this._updateCursorSprite(), this);

        this._cursorTracker.set_pointer_visible(false);
        this._cursorTracker.connectObject('visibility-changed', () => {
            if (this._cursorHidden && this._cursorTracker.get_pointer_visible())
                this._cursorTracker.set_pointer_visible(false);
        }, this);
        this._cursorHidden = true;
    }

    _updateCursorSprite() {
        const sprite = this._cursorTracker.get_sprite();
        this._cursorSprite.content.texture = sprite;
        this._cursorSprite.visible = !!sprite;
        const [xHot, yHot] = this._cursorTracker.get_hot();
        const scale = this._cursorSprite.content._scale;
        this._cursorSprite.set_position(-xHot / scale, -yHot / scale);
    }

    _destroyCursor() {
        this._cursorTracker.disconnectObject(this);
        if (this._cursorHidden) {
            this._cursorHidden = false;
            this._cursorTracker.set_pointer_visible(true);
        }
        this._cursorHolder?.destroy();
        this._cursorHolder = null;
        this._cursorSprite = null;
    }

    _destroyView() {
        this._destroyCursor();
        if (this._view) {
            this._view.destroy();
            this._view = null;
            this._clone = null;
        }
        if (this._unredirectDisabled) {
            global.compositor.enable_unredirect();
            this._unredirectDisabled = false;
        }
        this._monitor = null;
        this._lastZoom = NaN;
    }

    _startTick() {
        if (this._tickId)
            return;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_HIGH, TICK_MS, () => this._tick());
    }

    _monitorAt(x, y) {
        for (const m of Main.layoutManager.monitors) {
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _tick() {
        const diff = this._target - this._current;
        const settling = Math.abs(diff) > SNAP;
        this._current = settling ? this._current + diff * EASE : this._target;

        if (this._current <= 1.0 + SNAP && this._target <= 1.0) {
            this._current = 1.0;
            this._destroyView();
            this.onCurrentChanged?.(1.0);
            this._tickId = 0;
            return GLib.SOURCE_REMOVE;
        }

        const [x, y] = global.get_pointer();
        const z = this._current;
        if (z === this._lastZoom && x === this._lastPointer[0] && y === this._lastPointer[1])
            return GLib.SOURCE_CONTINUE;
        this._lastPointer = [x, y];
        if (z !== this._lastZoom)
            this.onCurrentChanged?.(z);
        this._lastZoom = z;

        const mon = this._monitorAt(x, y);
        if (mon !== this._monitor) {
            this._monitor = mon;
            this._view.set_position(mon.x, mon.y);
            this._view.set_size(mon.width, mon.height);
        }

        // Stage point (x, y) must be drawn at view-local (x - mon.x, y - mon.y):
        //   offset + x * z = x - mon.x   =>   offset = x - mon.x - x * z
        this._clone.set_scale(z, z);
        this._clone.set_position(
            Math.round(x - mon.x - x * z),
            Math.round(y - mon.y - y * z));

        if (this._cursorHolder) {
            // The sprite's hot spot sits at the holder's origin, so scaling
            // the holder keeps the hot spot exactly on the pointer.
            this._cursorHolder.set_position(x - mon.x, y - mon.y);
            this._cursorHolder.set_scale(z, z);
        }

        return GLib.SOURCE_CONTINUE;
    }

    destroy() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        Main.layoutManager.disconnect(this._monitorsId);
        this._settings.disconnectObject(this);
        this._destroyView();
        this.onChanged = null;
    }
}

// ['<Super>equal', '<Super>KP_Add'] -> 'Super + =' (keypad variants left out)
const KEY_SYMBOLS = {equal: '=', minus: '-', plus: '+', space: 'Space'};
function shortcutText(accels) {
    return accels.filter(a => a && !a.includes('KP_')).map(accel => {
        const mods = [...accel.matchAll(/<([^>]+)>/g)].map(m => m[1]);
        const key = accel.replace(/<[^>]+>/g, '');
        return [...mods, KEY_SYMBOLS[key] ?? key].join(' + ');
    }).join(' / ');
}

const ZoomIndicator = GObject.registerClass(
class ZoomIndicator extends PanelMenu.Button {
    _init(zoomer, settings) {
        super._init(0.0, 'Mouse Zoom');
        this._zoomer = zoomer;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box'});
        box.add_child(new St.Icon({icon_name: 'zoom-in-symbolic', style_class: 'system-status-icon'}));
        this._label = new St.Label({y_align: Clutter.ActorAlign.CENTER, text: ''});
        box.add_child(this._label);
        this.add_child(box);

        this._status = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._status);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const addZoomAction = (title, key, fn) => {
            const item = this.menu.addAction(title, fn);
            const sync = () => {
                const keys = shortcutText(settings.get_strv(key));
                item.label.text = keys ? `${title}  (${keys})` : title;
            };
            settings.connectObject(`changed::${key}`, sync, this);
            sync();
        };
        addZoomAction('Zoom in', 'zoom-in', () => zoomer.zoomIn());
        addZoomAction('Zoom out', 'zoom-out', () => zoomer.zoomOut());
        addZoomAction('Reset', 'zoom-reset', () => zoomer.reset());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Share a window with zoom…', () => this.onShareWindow?.());
        this.menu.addAction('Settings…', () => this.onOpenSettings?.());

        this.update(zoomer.level);
    }

    update(z) {
        const text = `${z.toFixed(2).replace(/\.?0+$/, '')}×`;
        this._status.label.text = `Zoom: ${text}`;
        this._label.text = z > 1.0 ? ` ${text}` : '';
    }
});

export default class MouseZoomExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._zoomer = new Zoomer(this._settings);

        const bind = (name, fn) => Main.wm.addKeybinding(
            name, this._settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.ALL, fn);
        bind('zoom-in', () => this._zoomer.zoomIn());
        bind('zoom-out', () => this._zoomer.zoomOut());
        bind('zoom-reset', () => this._zoomer.reset());

        this._startScrollGrab();
        this._scrollZoomId = this._settings.connect('changed::scroll-zoom', () => {
            this._stopScrollGrab();
            this._startScrollGrab();
        });
        this._guardOverlayKey();
        this._stageScrollId = global.stage.connect('captured-event', (_actor, event) => this._onStageEvent(event));

        this._syncIndicator();
        this._indicatorId = this._settings.connect('changed::show-indicator', () => this._syncIndicator());
        this._zoomer.onChanged = z => this._indicator?.update(z);

        this._dbus = Gio.DBusExportedObject.wrapJSObject(DBUS_IFACE, {
            GetZoom: () => this._zoomer.current,
        });
        this._dbus.export(Gio.DBus.session, DBUS_PATH);
        this._zoomer.onCurrentChanged = z =>
            this._dbus.emit_signal('ZoomChanged', new GLib.Variant('(d)', [z]));
    }

    // Opens zoom-share.py: a window that mirrors one app window with the zoom
    // applied, so it can be shared as a single window in Meet/Zoom/OBS.
    _launchShare() {
        try {
            Gio.Subprocess.new(['python3', `${this.path}/zoom-share.py`], Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notifyError('Mouse Zoom', `Cannot start zoom share: ${e.message}`);
        }
    }

    // Super+scroll. On X11, scroll over app windows never reaches the shell,
    // so scroll-grab.py holds an X passive grab and reports wheel notches on stdout.
    _startScrollGrab() {
        if (Meta.is_wayland_compositor() || !this._settings.get_boolean('scroll-zoom'))
            return;
        try {
            this._grabProc = Gio.Subprocess.new(
                ['python3', `${this.path}/scroll-grab.py`],
                Gio.SubprocessFlags.STDOUT_PIPE);
        } catch (e) {
            console.error(`mouse-zoom: cannot start scroll helper: ${e.message}`);
            return;
        }
        this._grabCancel = new Gio.Cancellable();
        this._grabStream = new Gio.DataInputStream({base_stream: this._grabProc.get_stdout_pipe()});
        this._readScrollLine();
    }

    _readScrollLine() {
        this._grabStream.read_line_async(GLib.PRIORITY_DEFAULT, this._grabCancel, (stream, res) => {
            let line;
            try {
                [line] = stream.read_line_finish_utf8(res);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`mouse-zoom: scroll helper: ${e.message}`);
                return;
            }
            if (line === null) {
                console.warn('mouse-zoom: scroll helper exited');
                return;
            }
            if (line === 'in' || line === 'out')
                this._superScrollTime = GLib.get_monotonic_time();
            if (line === 'in')
                this._zoomer?.zoomIn();
            else if (line === 'out')
                this._zoomer?.zoomOut();
            this._readScrollLine();
        });
    }

    // Releasing Super on its own opens the overview ("overlay-key"). Mutter
    // cancels that when another key or button is used while Super is held,
    // but the wheel events grabbed by scroll-grab.py never reach it, so a
    // Super+scroll would end by opening the overview. Skip the overview toggle
    // for the Super release that follows a Super+scroll.
    _guardOverlayKey() {
        this._superScrollTime = 0;
        const overview = Main.overview;
        const original = overview.toggle;
        this._hadOwnToggle = Object.prototype.hasOwnProperty.call(overview, 'toggle');
        this._origToggle = original;
        overview.toggle = (...args) => {
            if (this._superScrollTime &&
                GLib.get_monotonic_time() - this._superScrollTime < OVERLAY_GUARD_US)
                return undefined;
            return original.apply(overview, args);
        };
        // Runs after the shell's own overlay-key handler: the guard covers
        // exactly one Super release.
        global.display.connectObject('overlay-key', () => {
            this._superScrollTime = 0;
        }, this);
    }

    _unguardOverlayKey() {
        global.display.disconnectObject(this);
        if (this._hadOwnToggle)
            Main.overview.toggle = this._origToggle;
        else
            delete Main.overview.toggle;
        this._origToggle = null;
    }

    _stopScrollGrab() {
        this._grabCancel?.cancel();
        this._grabProc?.force_exit();
        this._grabCancel = this._grabProc = this._grabStream = null;
    }

    // Super+scroll over shell UI (top bar, overview) and on Wayland.
    _onStageEvent(event) {
        if (event.type() !== Clutter.EventType.SCROLL ||
            !(event.get_state() & Clutter.ModifierType.MOD4_MASK) ||
            !this._settings.get_boolean('scroll-zoom'))
            return Clutter.EVENT_PROPAGATE;
        this._superScrollTime = GLib.get_monotonic_time();
        const dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.UP)
            this._zoomer.zoomIn();
        else if (dir === Clutter.ScrollDirection.DOWN)
            this._zoomer.zoomOut();
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = event.get_scroll_delta();
            this._smoothAcc = (this._smoothAcc ?? 0) + dy;
            while (this._smoothAcc <= -1) {
                this._zoomer.zoomIn();
                this._smoothAcc += 1;
            }
            while (this._smoothAcc >= 1) {
                this._zoomer.zoomOut();
                this._smoothAcc -= 1;
            }
        }
        return Clutter.EVENT_STOP;
    }

    _syncIndicator() {
        const want = this._settings.get_boolean('show-indicator');
        if (want && !this._indicator) {
            this._indicator = new ZoomIndicator(this._zoomer, this._settings);
            this._indicator.onShareWindow = () => this._launchShare();
            this._indicator.onOpenSettings = () => this.openPreferences();
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        } else if (!want && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    disable() {
        this._dbus.unexport();
        this._dbus = null;
        Main.wm.removeKeybinding('zoom-in');
        Main.wm.removeKeybinding('zoom-out');
        Main.wm.removeKeybinding('zoom-reset');
        global.stage.disconnect(this._stageScrollId);
        this._stopScrollGrab();
        this._unguardOverlayKey();
        this._settings.disconnect(this._scrollZoomId);
        this._settings.disconnect(this._indicatorId);
        this._indicator?.destroy();
        this._indicator = null;
        this._zoomer.destroy();
        this._zoomer = null;
        this._settings = null;
    }
}
