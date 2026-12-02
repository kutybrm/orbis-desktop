import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ModalDialog, State} from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {t} from './localization.js';

const TEXT_LIMIT = 64 * 1024;
const IMAGE_LIMIT = 32 * 1024 * 1024;
const PDF_LIMIT = 64 * 1024 * 1024;
const IMAGE_TYPES = new Set([
    'image/avif', 'image/bmp', 'image/gif', 'image/heif', 'image/jpeg', 'image/png', 'image/tiff', 'image/webp',
]);

Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_at_scale_async', 'new_from_stream_finish');

async function readPreview(file, request, read) {
    const stream = await file.read_async(GLib.PRIORITY_DEFAULT, request);
    try {
        return await read(stream);
    } finally {
        await stream.close_async(GLib.PRIORITY_DEFAULT, null);
    }
}

function readImage(file, width, height, scale, request) {
    return readPreview(file, request, stream => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
        stream, width * scale, height * scale, true, request));
}

async function renderPdf(file, width, height, scale, request) {
    const program = GLib.find_program_in_path('papers-thumbnailer') ??
        GLib.find_program_in_path('evince-thumbnailer');
    if (!program || !file.get_path())
        return null;

    const directory = Gio.File.new_for_path(GLib.dir_make_tmp('macdesktop-preview-XXXXXX'));
    const output = directory.get_child('page.png');
    try {
        request.set_error_if_cancelled();
        const size = String(Math.max(width, height) * scale);
        const process = Gio.Subprocess.new([program, '-s', size, file.get_path(), output.get_path()],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
        const cancelId = request.connect(() => process.force_exit());
        try {
            await process.wait_check_async(null);
        } finally {
            request.disconnect(cancelId);
        }
        return await readImage(output, width, height, scale, request);
    } finally {
        for (const item of [output, directory]) {
            try {
                await item.delete_async(GLib.PRIORITY_DEFAULT, null);
            } catch (error) {
                if (!error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
                    console.error(error);
            }
        }
    }
}

function label(text, styleClass) {
    return new St.Label({text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER});
}

function iconButton(icon, name, click) {
    const button = new St.Button({
        style_class: 'macdesktop-preview-control',
        accessible_name: name,
        can_focus: true,
        child: new St.Icon({icon_name: icon, icon_size: 16}),
    });
    button.connect('clicked', click);
    return button;
}

export class QuickLook {
    constructor(entries, focusedName, openEntry) {
        this._entries = entries;
        this._index = Math.max(0, entries.findIndex(entry => entry.name === focusedName));
        const monitor = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        this._width = Math.min(740, Math.max(260, monitor.width - 72));
        this._height = Math.min(490, Math.max(170, monitor.height - 160));
        this._scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;

        this.dialog = new ModalDialog({styleClass: 'macdesktop-preview-dialog', shellReactive: true});
        this.dialog.buttonLayout.hide();
        const toolbar = new St.BoxLayout({style_class: 'macdesktop-preview-toolbar'});
        const close = iconButton('window-close-symbolic', t('Close Quick Look'), () => this.dialog.close());
        toolbar.add_child(close);
        if (entries.length > 1) {
            this._previous = iconButton('go-previous-symbolic', t('Previous item'), () => this._step(-1));
            this._next = iconButton('go-next-symbolic', t('Next item'), () => this._step(1));
            toolbar.add_child(this._previous);
            toolbar.add_child(this._next);
        }
        this.title = label('', 'macdesktop-preview-title');
        this.title.x_expand = true;
        this.title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        toolbar.add_child(this.title);
        const open = new St.Button({label: t('Open'), can_focus: true, style_class: 'macdesktop-preview-control'});
        open.connect('clicked', () => {
            const entry = this._entries[this._index];
            const time = global.get_current_time();
            this.dialog.close();
            openEntry(entry, time);
        });
        toolbar.add_child(open);
        this.body = new St.Bin({
            style_class: 'macdesktop-preview-body',
            width: this._width,
            height: this._height,
        });
        this.dialog.contentLayout.add_child(toolbar);
        this.dialog.contentLayout.add_child(this.body);
        this.dialog.setInitialKeyFocus(close);
        this.dialog.connect('captured-event', (_dialog, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            switch (event.get_key_symbol()) {
            case Clutter.KEY_space:
            case Clutter.KEY_Escape:
                this.dialog.close();
                break;
            case Clutter.KEY_Left:
                if (global.stage.get_key_focus() === this._media?.progress)
                    return Clutter.EVENT_PROPAGATE;
                this._step(-1);
                break;
            case Clutter.KEY_Right:
                if (global.stage.get_key_focus() === this._media?.progress)
                    return Clutter.EVENT_PROPAGATE;
                this._step(1);
                break;
            default:
                return Clutter.EVENT_PROPAGATE;
            }
            return Clutter.EVENT_STOP;
        });
        this.dialog.connect('notify::state', () => {
            if (this.dialog.state === State.CLOSING)
                this._stopPreview();
        });
        this.dialog.connect('destroy', () => this._stopPreview());
    }

    open() {
        if (this.dialog.open())
            this._showEntry();
        else
            this.dialog.destroy();
    }

    _step(offset) {
        const next = this._index + offset;
        if (next < 0 || next >= this._entries.length)
            return;
        this._index = next;
        this._showEntry();
    }

    async _showEntry() {
        this._stopPreview();
        const request = new Gio.Cancellable();
        this._request = request;
        const entry = this._entries[this._index];
        this.title.text = entry.displayName;
        if (this._previous) {
            this._previous.reactive = this._previous.can_focus = this._index > 0;
            this._next.reactive = this._next.can_focus = this._index < this._entries.length - 1;
        }
        this._replaceBody(label(t('Loading…'), 'macdesktop-preview-status'));
        let preview;
        try {
            if (entry.kind.startsWith('audio/') || entry.kind.startsWith('video/')) {
                const {MediaPreview} = await import('./media-preview.js');
                if (request.is_cancelled())
                    return;
                this._media = new MediaPreview(entry, this._width, this._height, () => {
                    if (!request.is_cancelled()) {
                        this._media = null;
                        this._replaceBody(this._fileDetails(entry));
                    }
                });
                this._replaceBody(this._media.actor);
                this._media.start();
                return;
            } else if (entry.kind.startsWith('text/')) {
                const bytes = await readPreview(entry.file, request, stream =>
                    stream.read_bytes_async(TEXT_LIMIT, GLib.PRIORITY_DEFAULT, request));
                const text = new TextDecoder().decode(bytes.get_data()).replaceAll('\0', '�');
                if (!request.is_cancelled())
                    preview = this._textPreview(text, entry.size > bytes.get_size());
            } else if (IMAGE_TYPES.has(entry.kind) && entry.size <= IMAGE_LIMIT) {
                const pixbuf = await readImage(entry.file, this._width - 32, this._height - 32, this._scale, request);
                if (!request.is_cancelled())
                    preview = this._imagePreview(pixbuf);
            } else if (entry.kind === 'application/pdf' && entry.size <= PDF_LIMIT) {
                const pixbuf = await renderPdf(entry.file, this._width - 32, this._height - 32, this._scale, request);
                if (pixbuf && !request.is_cancelled())
                    preview = this._imagePreview(pixbuf);
            }
        } catch (error) {
            if (!request.is_cancelled())
                console.debug('MacDesktop preview: ' + error.message);
        }
        if (!request.is_cancelled())
            this._replaceBody(preview ?? this._fileDetails(entry));
    }

    _stopPreview() {
        this._request?.cancel();
        this._media?.stop();
        this._media = null;
    }

    _replaceBody(actor) {
        this.body.child?.destroy();
        this.body.set_child(actor);
    }

    _textPreview(text, truncated) {
        const content = label(text || t('Empty file'), 'macdesktop-preview-text');
        content.clutter_text.line_wrap = true;
        content.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        content.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        const document = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        document.add_child(content);
        if (truncated)
            document.add_child(label(t('Only the beginning of the file is shown.'), 'macdesktop-preview-status'));
        const scroll = new St.ScrollView({
            style_class: 'macdesktop-preview-document',
            hscrollbar_policy: St.PolicyType.NEVER,
            x_expand: true,
            y_expand: true,
        });
        scroll.set_child(document);
        return scroll;
    }

    _imagePreview(pixbuf) {
        const width = pixbuf.get_width();
        const height = pixbuf.get_height();
        const logicalWidth = width / this._scale;
        const logicalHeight = height / this._scale;
        const content = St.ImageContent.new_with_preferred_size(logicalWidth, logicalHeight);
        content.set_bytes(global.stage.context.get_backend().get_cogl_context(), pixbuf.read_pixel_bytes(),
            pixbuf.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
            width, height, pixbuf.get_rowstride());
        return new Clutter.Actor({
            content, width: logicalWidth, height: logicalHeight,
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
        });
    }

    _fileDetails(entry) {
        const details = new St.BoxLayout({
            style_class: 'macdesktop-preview-details',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        details.add_child(new St.Icon({gicon: entry.baseIcon, icon_size: 72}));
        const kind = entry.isDirectory ? t('Folder') : Gio.content_type_get_description(entry.kind || 'application/octet-stream');
        details.add_child(label(entry.isDirectory ? kind : `${kind} · ${GLib.format_size(entry.size)}`,
            'macdesktop-preview-status'));
        if (entry.modified) {
            const date = GLib.DateTime.new_from_unix_local(entry.modified).format('%x %H:%M');
            details.add_child(label(date, 'macdesktop-preview-status'));
        }
        return details;
    }
}
