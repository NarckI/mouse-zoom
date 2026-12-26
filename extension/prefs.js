// Mouse Zoom — preferences window (GTK 4 / libadwaita).
//
// Every setting is bound to its GSettings key, so changes apply at once and
// changes made elsewhere (e.g. with the gsettings command) show up here.
// Each control's widget name is the key it edits; tests/prefs-test.js uses that.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const {CONTROL_MASK, ALT_MASK, SUPER_MASK} = Gdk.ModifierType;

const SHORTCUTS = [
    ['zoom-in', 'Zoom in'],
    ['zoom-out', 'Zoom out'],
    ['zoom-reset', 'Reset to 1×'],
];

function parseAccel(accel) {
    const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
    return ok && keyval ? {keyval, mods} : null;
}

function accelLabel(accel) {
    const parsed = parseAccel(accel);
    if (!parsed)
        return `${accel} (not valid)`;
    return Gtk.accelerator_get_label(parsed.keyval, parsed.mods).replace(/\bKP\s/, 'Keypad ');
}

function sameAccel(a, b) {
    const [x, y] = [parseAccel(a), parseAccel(b)];
    return x && y ? x.keyval === y.keyval && x.mods === y.mods : a === b;
}

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({name: key, title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// The allowed range comes from the schema, so there is one place to change it.
function spinRow(settings, key, title, subtitle, step, digits) {
    const [, range] = settings.settings_schema.get_key(key).get_range().recursiveUnpack();
    const [lower, upper] = range;
    const row = new Adw.SpinRow({
        name: key,
        title,
        subtitle,
        digits,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 4}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.GET);
    // The row rounds to the digits it shows, even when it only loses focus.
    // Don't let that change a finer value set with gsettings (e.g. 1.333).
    row.connect('notify::value', () => {
        if (row.value.toFixed(digits) !== settings.get_double(key).toFixed(digits))
            settings.set_double(key, row.value);
    });
    return row;
}

// Asks for a key combination; calls onAccel(accel) with it. onAccel returns an
// error message to show, or null when the shortcut was accepted.
const ShortcutDialog = GObject.registerClass(
class MouseZoomShortcutDialog extends Adw.Dialog {
    _init(actionTitle, onAccel) {
        super._init({title: 'Add Shortcut', content_width: 400});
        this._onAccel = onAccel;

        this._page = new Adw.StatusPage({
            title: `Press keys for “${actionTitle}”`,
            description: 'Esc to cancel',
            css_classes: ['compact'],
            vexpand: true,
        });
        const view = new Adw.ToolbarView({content: this._page});
        view.add_top_bar(new Adw.HeaderBar());
        this.child = view;
        this.focusable = true;

        const keys = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
        keys.connect('key-pressed', (_c, keyval, _keycode, state) => this._onKey(keyval, state));
        this.add_controller(keys);
    }

    // Shortcuts already in use (also by this extension) are caught by the
    // desktop before they reach a window, so ask it to let them through.
    presentOn(window) {
        const surface = window.get_surface();
        surface?.inhibit_system_shortcuts(null);
        this.connect('closed', () => surface?.restore_system_shortcuts());
        this.present(window);
    }

    _onKey(keyval, state) {
        let mods = state & Gtk.accelerator_get_default_mod_mask();
        if (keyval === Gdk.KEY_Escape && !mods) {
            this.close();
            return Gdk.EVENT_STOP;
        }
        keyval = keyval === Gdk.KEY_ISO_Left_Tab ? Gdk.KEY_Tab : Gdk.keyval_to_lower(keyval);
        if (!Gtk.accelerator_valid(keyval, mods))
            return Gdk.EVENT_STOP; // only modifiers so far

        const isFunctionKey = keyval >= Gdk.KEY_F1 && keyval <= Gdk.KEY_F35;
        const error = isFunctionKey || mods & (CONTROL_MASK | ALT_MASK | SUPER_MASK)
            ? this._onAccel(Gtk.accelerator_name(keyval, mods))
            : 'Use Super, Ctrl or Alt together with another key';
        if (error)
            this._page.description = error;
        else
            this.close();
        return Gdk.EVENT_STOP;
    }
});

// One action: its shortcuts, each with a remove button, and "Add shortcut…".
function shortcutRow(settings, key, title) {
    const expander = new Adw.ExpanderRow({name: key, title, use_markup: false});
    let rows = [];

    const add = accel => {
        for (const [otherKey, otherTitle] of SHORTCUTS) {
            if (settings.get_strv(otherKey).some(a => sameAccel(a, accel)))
                return `${accelLabel(accel)} is already used for “${otherTitle}”`;
        }
        settings.set_strv(key, [...settings.get_strv(key), accel]);
        return null;
    };

    const sync = () => {
        const hadFocus = expander.get_focus_child();
        rows.forEach(row => expander.remove(row));
        const accels = settings.get_strv(key);
        expander.subtitle = accels.map(accelLabel).join(', ') || 'No shortcut';

        rows = accels.map((accel, i) => {
            const row = new Adw.ActionRow({title: accelLabel(accel), use_markup: false});
            const remove = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                tooltip_text: 'Remove shortcut',
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
            });
            remove.connect('clicked', () =>
                settings.set_strv(key, settings.get_strv(key).filter((_a, j) => j !== i)));
            row.add_suffix(remove);
            return row;
        });

        const addRow = new Adw.ButtonRow({title: 'Add shortcut…', start_icon_name: 'list-add-symbolic'});
        addRow.connect('activated', () => {
            const dialog = new ShortcutDialog(title, add);
            dialog.connect('closed', () => expander.grab_focus());
            dialog.presentOn(expander.get_root());
        });
        rows.push(addRow);
        rows.forEach(row => expander.add_row(row));
        if (hadFocus)
            expander.grab_focus(); // or it would land in the first number field
    };

    settings.connect(`changed::${key}`, sync);
    sync();
    return expander;
}

function resetRow(settings) {
    const row = new Adw.ButtonRow({name: 'reset', title: 'Reset to defaults…'});
    row.add_css_class('destructive-action');
    row.connect('activated', () => {
        const dialog = new Adw.AlertDialog({
            heading: 'Reset all settings?',
            body: 'All Mouse Zoom settings and shortcuts go back to their defaults.',
            default_response: 'cancel',
            close_response: 'cancel',
        });
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('reset', 'Reset');
        dialog.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.connect('response', (_d, response) => {
            if (response === 'reset')
                settings.settings_schema.list_keys().forEach(key => settings.reset(key));
        });
        dialog.present(row.get_root());
    });
    return row;
}

export default class MouseZoomPreferences extends ExtensionPreferences {
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings; // keep it alive as long as the window
        window.set_default_size(620, 820);

        const page = new Adw.PreferencesPage();
        const addGroup = (title, description, rows) => {
            const group = new Adw.PreferencesGroup({title, description});
            rows.forEach(row => group.add(row));
            page.add(group);
        };

        addGroup('Zoom', '', [
            spinRow(settings, 'zoom-step', 'Zoom step',
                'Each step multiplies or divides the zoom by this', 0.05, 2),
            spinRow(settings, 'max-zoom', 'Maximum zoom',
                'The furthest you can zoom in', 0.5, 1),
            switchRow(settings, 'scroll-zoom', 'Zoom with the mouse wheel',
                'Hold Super and scroll'),
        ]);
        addGroup('Appearance', '', [
            switchRow(settings, 'pixelated', 'Sharp pixels',
                'Show crisp pixels instead of smoothing the picture'),
            switchRow(settings, 'magnify-cursor', 'Enlarge the cursor',
                'Draw the cursor bigger along with the zoom'),
            switchRow(settings, 'show-indicator', 'Show icon in the top bar',
                'Shows the zoom level and a menu'),
        ]);
        addGroup('Keyboard Shortcuts', 'A shortcut another app or GNOME already uses may not work here.',
            SHORTCUTS.map(([key, title]) => shortcutRow(settings, key, title)));
        addGroup('', '', [resetRow(settings)]);

        window.add(page);
    }
}
