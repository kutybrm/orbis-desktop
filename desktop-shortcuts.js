import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {ModalDialog} from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {t} from './localization.js';

export function createShortcutPicker(appSystem, pinned, add) {
    const dialog = new ModalDialog({styleClass: 'macdesktop-shortcut-dialog', shellReactive: true});
    dialog.accessible_name = t('Add Application Shortcut');
    const container = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'macdesktop-shortcut-picker',
    });
    const search = new St.Entry({hint_text: t('Search applications'), can_focus: true, x_expand: true});
    const title = new St.Label({text: t('Add Application Shortcut'), style_class: 'macdesktop-info-title'});
    const scroll = new St.ScrollView({
        height: 300,
        hscrollbar_policy: St.PolicyType.NEVER,
        style_class: 'macdesktop-shortcut-scroll',
    });
    const rows = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
    scroll.set_child(rows);
    container.add_child(title);
    container.add_child(search);
    container.add_child(scroll);
    dialog.contentLayout.add_child(container);

    const apps = appSystem.get_installed()
        .filter(app => app.get_id() && app.should_show() && !pinned.has(app.get_id()))
        .sort((a, b) => GLib.utf8_collate(a.get_display_name(), b.get_display_name()));
    const refresh = () => {
        const query = search.get_text().trim().toLocaleLowerCase();
        rows.destroy_all_children();
        for (const app of apps) {
            const name = app.get_display_name();
            if (query && ![name, app.get_id()].some(text => text.toLocaleLowerCase().includes(query)))
                continue;
            const row = new St.BoxLayout({style_class: 'macdesktop-shortcut-row'});
            row.add_child(new St.Icon({gicon: app.get_icon(), fallback_icon_name: 'application-x-executable-symbolic',
                icon_size: 25}));
            const label = new St.Label({text: name, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(label);
            const button = new St.Button({child: row, x_align: Clutter.ActorAlign.FILL, can_focus: true,
                style_class: 'macdesktop-shortcut-option', accessible_name: name});
            button.connect('clicked', () => {
                add(app.get_id());
                dialog.close();
            });
            rows.add_child(button);
        }
        if (!rows.get_n_children())
            rows.add_child(new St.Label({text: t('No applications found'), style_class: 'macdesktop-preview-status'}));
    };
    search.clutter_text.connect('text-changed', refresh);
    search.clutter_text.connect('activate', () => {
        const choices = rows.get_children();
        if (choices.length === 1 && choices[0] instanceof St.Button)
            choices[0].emit('clicked', 1);
    });
    dialog.setInitialKeyFocus(search);
    dialog.setButtons([{label: t('Cancel'), action: () => dialog.close(), key: Clutter.KEY_Escape}]);
    refresh();
    return dialog;
}
