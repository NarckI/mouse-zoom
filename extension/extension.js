// Mouse Zoom — full-screen zoom that follows the mouse pointer.
//
// How it works: a Clutter.Clone of Main.uiGroup (everything the shell draws,
// including all windows) is placed in a clipped "view" actor that covers the
// monitor the pointer is on. The clone is scaled around the pointer so the
// point under the real cursor stays exactly under it. Because of that, clicks
// always land on what you see, and moving the mouse pans the zoomed view.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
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
        this.onChanged = null;

        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._monitor = null;
        });
    }

    get level() {
        return this._target;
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
        if (this._settings.get_boolean('pixelated'))
            this._clone.set_scaling_filters(Clutter.ScalingFilter.NEAREST, Clutter.ScalingFilter.NEAREST);
        this._view.add_child(this._clone);
        global.stage.add_child(this._view);
        this._monitor = null;

        if (!this._unredirectDisabled) {
            // Fullscreen apps (video, games) bypass the compositor unless we
            // ask it not to; without this they would not be magnified.
            global.compositor.disable_unredirect();
            this._unredirectDisabled = true;
        }
    }

    _destroyView() {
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
            this._tickId = 0;
            return GLib.SOURCE_REMOVE;
        }

        const [x, y] = global.get_pointer();
        const z = this._current;
        if (z === this._lastZoom && x === this._lastPointer[0] && y === this._lastPointer[1])
            return GLib.SOURCE_CONTINUE;
        this._lastPointer = [x, y];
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

        return GLib.SOURCE_CONTINUE;
    }

    destroy() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        Main.layoutManager.disconnect(this._monitorsId);
        this._destroyView();
        this.onChanged = null;
    }
}

const ZoomIndicator = GObject.registerClass(
class ZoomIndicator extends PanelMenu.Button {
    _init(zoomer) {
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
        this.menu.addAction('Zoom in   (Super + =)', () => zoomer.zoomIn());
        this.menu.addAction('Zoom out  (Super + -)', () => zoomer.zoomOut());
        this.menu.addAction('Reset     (Super + 0)', () => zoomer.reset());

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

        this._syncIndicator();
        this._indicatorId = this._settings.connect('changed::show-indicator', () => this._syncIndicator());
        this._zoomer.onChanged = z => this._indicator?.update(z);
    }

    _syncIndicator() {
        const want = this._settings.get_boolean('show-indicator');
        if (want && !this._indicator) {
            this._indicator = new ZoomIndicator(this._zoomer);
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        } else if (!want && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    disable() {
        Main.wm.removeKeybinding('zoom-in');
        Main.wm.removeKeybinding('zoom-out');
        Main.wm.removeKeybinding('zoom-reset');
        this._settings.disconnect(this._indicatorId);
        this._indicator?.destroy();
        this._indicator = null;
        this._zoomer.destroy();
        this._zoomer = null;
        this._settings = null;
    }
}
