// Loads extension/prefs.js into GNOME's own preferences dialog (the class the
// Shell's preferences service uses) and drives its controls. Run by run.sh,
// which provides a private display and an in-memory settings backend.
//
// Usage: gjs -m prefs-test.js EXTENSION_DIR SCREENSHOT_DIR

import GIRepository from 'gi://GIRepository';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

GIRepository.Repository.prepend_search_path('/usr/lib/gnome-shell/girepository-1.0');
GIRepository.Repository.prepend_library_path('/usr/lib/gnome-shell');
for (const name of ['org.gnome.Shell.Extensions.src', 'gnome-shell-dbus-interfaces'])
    Gio.resources_register(Gio.Resource.load(`/usr/share/gnome-shell/${name}.gresource`));

const {default: Adw} = await import('gi://Adw?version=1');
const {default: Gdk} = await import('gi://Gdk?version=4.0');
const {default: Gtk} = await import('gi://Gtk?version=4.0');
Adw.init();
const {ExtensionPrefsDialog} =
    await import('resource:///org/gnome/Shell/Extensions/js/extensionPrefsDialog.js');

const [extensionDir, shotDir] = ARGV;
GLib.timeout_add_seconds(GLib.PRIORITY_HIGH, 45, () => {
    printerr('FAIL prefs: timed out after an error or a missing widget');
    System.exit(1);
});
if (GLib.getenv('GSETTINGS_BACKEND') !== 'memory')
    throw new Error('refusing to run on real settings');

let failures = 0;
function check(what, ok, detail = '') {
    print(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok || !detail ? '' : ` (${detail})`}`);
    failures += ok ? 0 : 1;
}
const eq = (what, got, want) =>
    check(what, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function* walk(widget) {
    yield widget;
    for (let c = widget.get_first_child(); c; c = c.get_next_sibling())
        yield* walk(c);
}
const find = (root, test) => [...walk(root)].find(test);
const byTitle = (root, title) => find(root, w => w instanceof Adw.PreferencesRow && w.title === title);

async function shoot(widget, file) {
    await wait(400);
    const paintable = new Gtk.WidgetPaintable({widget});
    const [w, h] = [widget.get_width(), widget.get_height()];
    const snapshot = new Gtk.Snapshot();
    paintable.snapshot(snapshot, w, h);
    const texture = widget.get_native().get_renderer().render_texture(snapshot.to_node(), null);
    texture.save_to_png(`${shotDir}/${file}`);
}

const dir = Gio.File.new_for_path(extensionDir);
const metadata = JSON.parse(new TextDecoder().decode(dir.get_child('metadata.json').load_contents(null)[1]));
const win = new ExtensionPrefsDialog({uuid: metadata.uuid, dir, path: dir.get_path(), metadata});
await new Promise(resolve => win.connect('loaded', resolve));
win.present();
await wait(300);

const settings = win._settings;
if (!settings) {
    await shoot(win, 'prefs-error.png');
    throw new Error('prefs.js did not load, see prefs-error.png');
}
const schema = settings.settings_schema;
const keys = schema.list_keys();
const control = key => find(win, w => w.name === key);

// Every key has a control, of the kind its type calls for.
const KINDS = {b: Adw.SwitchRow, d: Adw.SpinRow, as: Adw.ExpanderRow};
for (const key of keys) {
    const type = schema.get_key(key).get_value_type().dup_string();
    check(`${key}: has a ${KINDS[type]?.name}`, KINDS[type] && control(key) instanceof KINDS[type]);
}
check('opening the window changes no setting', keys.every(k => settings.get_user_value(k) === null));
await shoot(win, 'prefs.png');

// Numbers and switches: both directions, and the schema's range.
for (const key of keys) {
    const row = control(key);
    if (row instanceof Adw.SwitchRow) {
        const before = settings.get_boolean(key);
        row.active = !before;
        eq(`${key}: control -> setting`, settings.get_boolean(key), !before);
        settings.set_boolean(key, before);
        eq(`${key}: setting -> control`, row.active, before);
    } else if (row instanceof Adw.SpinRow) {
        const [, [min, max]] = schema.get_key(key).get_range().recursiveUnpack();
        eq(`${key}: range`, [row.adjustment.lower, row.adjustment.upper], [min, max]);
        row.value = max;
        eq(`${key}: control -> setting`, settings.get_double(key), max);
        settings.set_double(key, 1.777);
        eq(`${key}: setting -> control`, row.value, 1.777);
        row.grab_focus();
        await wait(50);
        control('pixelated').grab_focus();
        await wait(50);
        eq(`${key}: focus does not round the value`, settings.get_double(key), 1.777);
    }
}

// Shortcuts. A key press is delivered to the dialog's own key controller.
const zoomIn = control('zoom-in');
zoomIn.expanded = true;
await wait(300);
await shoot(win, 'prefs-shortcuts.png');

async function press(keyval, state) {
    byTitle(zoomIn, 'Add shortcut…').emit('activated');
    await wait(300);
    const dialog = win.visible_dialog;
    const controllers = dialog.observe_controllers();
    for (let i = 0; i < controllers.get_n_items(); i++) {
        const c = controllers.get_item(i);
        if (c instanceof Gtk.EventControllerKey && c.propagation_phase === Gtk.PropagationPhase.CAPTURE)
            c.emit('key-pressed', keyval, 0, state);
    }
    const message = find(dialog, w => w instanceof Adw.StatusPage).description;
    await wait(50);
    if (message !== 'Esc to cancel')
        await shoot(win, 'prefs-dialog.png');
    dialog.force_close();
    await wait(300);
    return message;
}
const {SUPER_MASK, SHIFT_MASK, LOCK_MASK} = Gdk.ModifierType;
const defaults = settings.get_strv('zoom-in');

await press(Gdk.KEY_Super_L, 0);
await press(Gdk.KEY_Escape, 0);
eq('modifier alone and Esc add nothing', settings.get_strv('zoom-in'), defaults);
check('plain letter is refused', (await press(Gdk.KEY_z, 0)).startsWith('Use Super'));
check('shortcut of another action is refused', (await press(Gdk.KEY_minus, SUPER_MASK)).includes('already used'));
eq('refused shortcuts are not saved', settings.get_strv('zoom-in'), defaults);
await press(Gdk.KEY_Z, SUPER_MASK | SHIFT_MASK | LOCK_MASK);
eq('new shortcut is added', settings.get_strv('zoom-in'), [...defaults, '<Shift><Super>z']);
check('focus stays with the shortcuts', win.get_focus()?.is_ancestor(zoomIn), `${win.get_focus()}`);
await press(Gdk.KEY_F9, 0);
eq('function key needs no modifier', settings.get_strv('zoom-in'), [...defaults, '<Shift><Super>z', 'F9']);

const removeFirst = () => find(zoomIn, w => w instanceof Gtk.Button && w.tooltip_text === 'Remove shortcut').emit('clicked');
removeFirst();
eq('remove deletes that shortcut only', settings.get_strv('zoom-in'), [defaults[1], '<Shift><Super>z', 'F9']);
for (let i = 0; i < 3; i++)
    removeFirst();
eq('all shortcuts can be removed', settings.get_strv('zoom-in'), []);
eq('empty list is shown', zoomIn.subtitle, 'No shortcut');
settings.set_strv('zoom-in', ['<Super>y', 'non<sense']);
check('list set from outside is shown', zoomIn.subtitle === 'Super+Y, non<sense (not valid)', zoomIn.subtitle);

// Reset: cancelling keeps everything, confirming resets every key.
for (const key of keys) {
    const type = schema.get_key(key).get_value_type().dup_string();
    if (type === 'b')
        settings.set_boolean(key, !settings.get_boolean(key));
    else if (type === 'as')
        settings.set_strv(key, []);
}
for (const [response, count] of [['cancel', keys.length], ['reset', 0]]) {
    control('reset').emit('activated');
    await wait(300);
    if (response === 'cancel')
        await shoot(win, 'prefs-reset.png');
    const dialog = win.visible_dialog;
    dialog.emit('response', response);
    dialog.force_close();
    await wait(300);
    eq(`${response}: settings left changed`, keys.filter(k => settings.get_user_value(k) !== null).length, count);
}
eq('controls show the defaults again',
    [control('zoom-step').value, control('max-zoom').value, control('scroll-zoom').active, zoomIn.subtitle.split(', ').length],
    [1.25, 10, true, 2]);

print(failures ? `prefs: ${failures} FAILED` : 'prefs: all passed');
System.exit(failures ? 1 : 0);
