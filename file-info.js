import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {ModalDialog} from 'resource:///org/gnome/shell/ui/modalDialog.js';

export const TAG_ATTRIBUTE = 'xattr::macdesktop-tags';
export const TAG_COLORS = new Map([
    ['red', ['Kırmızı', '#ff6967']],
    ['orange', ['Turuncu', '#ffad55']],
    ['yellow', ['Sarı', '#f2d46a']],
    ['green', ['Yeşil', '#67cf91']],
    ['blue', ['Mavi', '#6aaeff']],
    ['purple', ['Mor', '#bc98f6']],
    ['gray', ['Gri', '#abb4bf']],
]);

Gio._promisify(Gio.File.prototype, 'set_attributes_async');

function parseTags(raw) {
    const saved = new Set(raw.split(','));
    return [...TAG_COLORS.keys()].filter(color => saved.has(color));
}

export function readTags(info) {
    return info.get_is_symlink() ? [] : parseTags(info.get_attribute_string(TAG_ATTRIBUTE) ?? '');
}

export function tagDot(color) {
    return new St.Widget({
        style_class: 'macdesktop-tag-dot',
        style: `background-color: ${TAG_COLORS.get(color)[1]};`,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export function tagNames(colors) {
    return colors.map(color => TAG_COLORS.get(color)[0]).join(', ');
}

async function writeTags(file, raw) {
    const attributes = new Gio.FileInfo();
    attributes.set_attribute_string(TAG_ATTRIBUTE, raw);
    // Finish an individual metadata write before checking cancellation.
    await file.set_attributes_async(attributes, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
        GLib.PRIORITY_DEFAULT, null);
}

export async function changeTags(entries, color, request) {
    const changes = [];
    for (const {file} of entries) {
        const info = await file.query_info_async(`standard::is-symlink,${TAG_ATTRIBUTE}`,
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, request);
        if (info.get_is_symlink())
            throw new Error('Sembolik bağlantılara renk etiketi eklenemiyor.');
        const previous = info.get_attribute_string(TAG_ATTRIBUTE) ?? '';
        changes.push({file, previous, tags: new Set(parseTags(previous))});
    }
    const remove = changes.every(({tags}) => tags.has(color));
    const written = [];
    try {
        for (const change of changes) {
            request.set_error_if_cancelled();
            const {file, previous, tags} = change;
            if (color === null)
                tags.clear();
            else if (remove)
                tags.delete(color);
            else
                tags.add(color);
            const next = [...TAG_COLORS.keys()].filter(tag => tags.has(tag)).join(',');
            if (next === previous)
                continue;
            await writeTags(file, next);
            written.push(change);
        }
        request.set_error_if_cancelled();
    } catch (error) {
        const restoreErrors = [];
        for (const {file, previous} of written.reverse()) {
            try {
                await writeTags(file, previous);
            } catch (restoreError) {
                restoreErrors.push(restoreError);
            }
        }
        if (restoreErrors.length) {
            console.error(new AggregateError([error, ...restoreErrors]));
            throw new Error('Bazı etiket değişiklikleri geri alınamadı.');
        }
        throw error;
    }
}

function formatDate(seconds) {
    return seconds ? GLib.DateTime.new_from_unix_local(seconds)?.format('%x %H:%M') : null;
}

export function createFileInfoDialog(entries) {
    const dialog = new ModalDialog({styleClass: 'macdesktop-info-dialog', shellReactive: true});
    dialog.accessible_name = entries.length === 1 ? 'Bilgi Al' : 'Özet Bilgi Al';
    const content = new St.BoxLayout({
        style_class: 'macdesktop-info-content',
        orientation: Clutter.Orientation.VERTICAL,
    });
    const single = entries.length === 1 ? entries[0] : null;
    const title = new St.Label({
        text: single?.displayName ?? `${entries.length} öğe`,
        style_class: 'macdesktop-info-title',
        y_align: Clutter.ActorAlign.CENTER,
    });
    title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    const heading = new St.BoxLayout({style_class: 'macdesktop-info-heading'});
    heading.add_child(new St.Icon({
        gicon: single?.baseIcon ?? Gio.ThemedIcon.new('folder-symbolic'),
        icon_size: 36,
    }));
    heading.add_child(title);
    content.add_child(heading);

    const section = new St.BoxLayout({
        style_class: 'macdesktop-info-section',
        orientation: Clutter.Orientation.VERTICAL,
    });
    content.add_child(section);
    const addRow = (name, value) => {
        if (!value)
            return;
        const row = new St.BoxLayout({style_class: 'macdesktop-info-row'});
        const description = new St.Label({text: name, style_class: 'macdesktop-info-key'});
        const data = new St.Label({text: value, x_expand: true});
        data.clutter_text.line_wrap = true;
        data.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        data.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        row.add_child(description);
        row.add_child(data);
        section.add_child(row);
    };
    if (single) {
        addRow('Tür', single.isDirectory ? 'Klasör' :
            Gio.content_type_get_description(single.kind || 'application/octet-stream'));
        if (!single.isDirectory)
            addRow('Boyut', GLib.format_size(single.size));
        addRow('Oluşturulma', formatDate(single.created));
        addRow('Değiştirilme', formatDate(single.modified));
    } else {
        const folders = entries.filter(entry => entry.isDirectory).length;
        addRow('Seçim', `${entries.length - folders} dosya · ${folders} klasör`);
        if (folders < entries.length)
            addRow('Dosya boyutu', GLib.format_size(entries.reduce((total, entry) => total + entry.size, 0)));
    }
    addRow('Konum', entries[0].file.get_parent()?.get_parse_name());
    const colors = [...TAG_COLORS.keys()].filter(color => entries.every(entry => entry.tags.includes(color)));
    addRow(single ? 'Etiketler' : 'Ortak etiketler', tagNames(colors));
    dialog.contentLayout.add_child(content);
    dialog.setButtons([{label: 'Kapat', action: () => dialog.close(), default: true, key: Clutter.KEY_Escape}]);
    return dialog;
}
