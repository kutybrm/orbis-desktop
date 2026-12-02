import Cairo from 'cairo';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gdk.Drop.prototype, 'read_async');

Gtk.init();
const loop = new GLib.MainLoop(null, false);
const window = new Gtk.Window({title: 'MacDesktop desktop input', decorated: false});
window.add_css_class('macdesktop-input');
const contents = new Gtk.Box({focusable: true});
window.set_child(contents);
window.set_focus(contents);
const style = new Gtk.CssProvider();
style.load_from_string(`
    window.macdesktop-input,
    window.macdesktop-input > box {
        background: transparent;
        border: none;
        outline: none;
        box-shadow: none;
        transition: none;
    }
    window.macdesktop-input {
        background-image: linear-gradient(rgba(0, 0, 0, 0.004), rgba(0, 0, 0, 0.004));
        background-size: 1px 1px;
        background-repeat: no-repeat;
    }
`);
// One nearly transparent pixel keeps GTK submitting a Wayland buffer.
// Only the input window overrides user CSS. The drag icon uses the system theme.
Gtk.StyleContext.add_provider_for_display(window.get_display(), style, Gtk.STYLE_PROVIDER_PRIORITY_USER + 1);

const input = new Gio.DataInputStream({base_stream: new GioUnix.InputStream({fd: 0, close_fd: false})});
let state = null;
let nativeDrag = null;
let marqueeOrigin = null;
let regionKey;

function send(message) {
    print(JSON.stringify(message));
}

function iconAt(x, y) {
    return state?.items.find(item =>
        x >= item.x && y >= item.y && x < item.x + item.width && y < item.y + item.height);
}

async function readState() {
    while (true) {
        const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, null);
        if (line === null)
            break;
        state = JSON.parse(line);
        if (!window.get_surface()) {
            window.set_default_size(state.width, state.height);
            window.present();
        }
        const key = state.active ? JSON.stringify([state.width, state.height, state.holes]) : '';
        if (regionKey === key)
            continue;
        regionKey = key;
        const region = new Cairo.Region();
        if (state.active) {
            region.unionRectangle({x: 0, y: 0, width: state.width, height: state.height});
            for (const rect of state.holes)
                region.subtractRectangle(rect);
        }
        const surface = window.get_surface();
        surface?.set_input_region(region);
        // The Wayland input region is committed with the next frame.
        surface?.queue_render();
    }
}

function modifiers(controller, drop = null) {
    const flags = controller.get_current_event_state() | (drop?.get_device()?.get_modifier_state() ?? 0);
    return {control: !!(flags & Gdk.ModifierType.CONTROL_MASK),
        shift: !!(flags & Gdk.ModifierType.SHIFT_MASK), flags};
}

const click = new Gtk.GestureClick({button: 0});
click.connect('released', (gesture, _presses, x, y) => {
    if (nativeDrag || marqueeOrigin?.active)
        return;
    const button = gesture.get_current_button();
    const icon = iconAt(x, y);
    if (button === 1 || button === 3)
        send({type: 'click', name: icon?.name, button, x, y, time: gesture.get_current_event_time(),
            ...modifiers(gesture)});
});
contents.add_controller(click);

const marquee = new Gtk.GestureDrag({button: 1});
marquee.connect('drag-begin', (gesture, x, y) => {
    if (iconAt(x, y)) {
        gesture.set_state(Gtk.EventSequenceState.DENIED);
        return;
    }
    marqueeOrigin = {x, y, active: false};
});
marquee.connect('drag-update', (gesture, dx, dy) => {
    if (!marqueeOrigin)
        return;
    if (!marqueeOrigin.active) {
        if (!gesture.get_widget().drag_check_threshold(0, 0, Math.round(dx), Math.round(dy)))
            return;
        marqueeOrigin.active = true;
        gesture.set_state(Gtk.EventSequenceState.CLAIMED);
        send({type: 'marquee-start', x: marqueeOrigin.x, y: marqueeOrigin.y, ...modifiers(gesture)});
    }
    send({type: 'marquee-move', x: marqueeOrigin.x + dx, y: marqueeOrigin.y + dy});
});
marquee.connect('drag-end', (_gesture, dx, dy) => {
    const origin = marqueeOrigin;
    marqueeOrigin = null;
    if (origin?.active)
        send({type: 'marquee-end', x: origin.x + dx, y: origin.y + dy});
});
contents.add_controller(marquee);

const keyboard = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
keyboard.connect('key-pressed', (_controller, symbol, _code, flags) => {
    send({type: 'key', symbol, flags, time: keyboard.get_current_event_time()});
    return true;
});
window.add_controller(keyboard);

const source = new Gtk.DragSource({actions: Gdk.DragAction.COPY});
const LAYOUT_DROP = 'application/x-macdesktop-layout';
source.connect('prepare', (_controller, x, y) => {
    const icon = iconAt(x, y);
    if (!icon)
        return null;
    const items = icon.selected ? state.items.filter(item => item.selected) : [icon];
    nativeDrag = {names: items.map(item => item.name), x, y};
    if (!icon.uri)
        return Gdk.ContentProvider.new_for_bytes(LAYOUT_DROP, new GLib.Bytes(new Uint8Array([1])));
    return Gdk.ContentProvider.new_for_bytes('text/uri-list',
        new GLib.Bytes(new TextEncoder().encode(items.map(item => item.uri).join('\r\n') + '\r\n')));
});
source.connect('drag-begin', (_source, drag) => {
    if (!nativeDrag)
        return;
    const icon = iconAt(nativeDrag.x, nativeDrag.y);
    const theme = Gtk.IconTheme.get_for_display(window.get_display());
    const fileIcon = icon?.icon ? Gio.Icon.new_for_string(icon.icon) : new Gio.ThemedIcon({name: 'text-x-generic'});
    const paintable = theme.lookup_by_gicon(fileIcon, 48, contents.get_scale_factor(), Gtk.TextDirection.NONE, 0);
    Gtk.DragIcon.set_from_paintable(drag, paintable, 16, 16);
    send({type: 'drag-start', ...nativeDrag});
});
source.connect('drag-end', () => {
    nativeDrag = null;
    send({type: 'drag-end'});
});
contents.add_controller(source);

async function readDrop(drop) {
    const [stream] = await drop.read_async(['text/uri-list'], GLib.PRIORITY_DEFAULT, null);
    const buffer = new Uint8Array(1024 * 1024);
    let length = 0;
    try {
        while (true) {
            const bytes = await stream.read_bytes_async(16384, GLib.PRIORITY_DEFAULT, null);
            if (!bytes.get_size())
                break;
            if (bytes.get_size() > buffer.length - length)
                throw new Error('File list too large');
            buffer.set(bytes.get_data(), length);
            length += bytes.get_size();
        }
    } finally {
        stream.close(null);
    }
    const text = new TextDecoder().decode(buffer.subarray(0, length));
    return [...new Set(text.split(/\r?\n/).filter(uri => uri.startsWith('file://')))];
}

const target = Gtk.DropTargetAsync.new(Gdk.ContentFormats.new(['text/uri-list', LAYOUT_DROP]), Gdk.DragAction.COPY);
target.connect('accept', (_target, drop) =>
    drop.get_formats().contain_mime_type('text/uri-list') || !!(nativeDrag && drop.get_drag()));
const preferredAction = drop => drop.get_actions() & Gdk.DragAction.COPY;
function highlightDrop(controller, drop, x, y) {
    send({type: 'hover', x, y, ...modifiers(controller, drop)});
    return preferredAction(drop);
}
target.connect('drag-enter', highlightDrop);
target.connect('drag-motion', highlightDrop);
target.connect('drag-leave', () => send({type: 'hover-clear'}));
target.connect('drop', (_target, drop, x, y) => {
    if (!preferredAction(drop))
        return false;
    const location = modifiers(target, drop);
    if (nativeDrag && drop.get_drag()) {
        send({type: 'drop', origin: nativeDrag, x, y, ...location});
        drop.finish(Gdk.DragAction.COPY);
        return true;
    }
    readDrop(drop).then(uris => {
        if (uris.length)
            send({type: 'drop', uris, x, y, ...location});
        drop.finish(uris.length ? Gdk.DragAction.COPY : 0);
    }).catch(error => {
        printerr(error.message);
        drop.finish(0);
    });
    return true;
});
contents.add_controller(target);
window.connect('close-request', () => {
    loop.quit();
    return false;
});
readState().catch(error => printerr(error.message)).finally(() => loop.quit());
loop.run();
