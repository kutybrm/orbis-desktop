// SPDX-License-Identifier: GPL-3.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {t} from './localization.js';
import {SORT_OPTIONS, VIEW_RANGES, VIEW_TOGGLES} from './view-settings.js';

export default class OrbisDesktopPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({
            title: t('Desktop'),
            icon_name: 'user-desktop-symbolic',
        });
        window.set_default_size(560, 690);
        window.add(page);

        const layout = new Adw.PreferencesGroup({title: t('Layout')});
        page.add(layout);
        const sort = new Adw.ComboRow({
            title: t('Sort By'),
            model: Gtk.StringList.new(SORT_OPTIONS.map(([, title]) => title)),
        });
        const syncSort = () => {
            const index = SORT_OPTIONS.findIndex(([key]) => key === settings.get_string('sort-by'));
            sort.selected = Math.max(0, index);
        };
        syncSort();
        const sortChanged = settings.connect('changed::sort-by', syncSort);
        sort.connect('notify::selected', () => {
            const option = SORT_OPTIONS[sort.selected];
            if (option && option[0] !== settings.get_string('sort-by'))
                settings.set_string('sort-by', option[0]);
        });
        settings.bind_writable('sort-by', sort, 'sensitive', false);
        window.connect('close-request', () => {
            settings.disconnect(sortChanged);
            return false;
        });
        layout.add(sort);

        for (const [key, title, min, max] of VIEW_RANGES) {
            const row = Adw.SpinRow.new_with_range(min, max, 1);
            row.title = title;
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            layout.add(row);
        }

        const appearance = new Adw.PreferencesGroup({title: t('Appearance')});
        page.add(appearance);
        for (const [key, title] of VIEW_TOGGLES) {
            const row = new Adw.SwitchRow({title});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            appearance.add(row);
        }

        const items = new Adw.PreferencesGroup({title: t('Desktop Items')});
        page.add(items);
        const trash = new Adw.SwitchRow({title: t('Show Trash')});
        settings.bind('show-trash', trash, 'active', Gio.SettingsBindFlags.DEFAULT);
        items.add(trash);
    }
}
