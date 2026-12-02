// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {TAG_ATTRIBUTE, TAG_COLORS, changeTags, createFileInfoDialog, readTags, tagDot, tagNames} from './file-info.js';
import {QuickLook} from './quick-look.js';
import {createShortcutPicker} from './desktop-shortcuts.js';
import {t} from './localization.js';

const EDGE_MARGIN = 24;
const FILE_ATTRIBUTES = `standard::name,standard::display-name,standard::type,standard::icon,standard::is-hidden,standard::is-backup,standard::is-symlink,standard::content-type,standard::size,time::created,time::modified,thumbnail::path,thumbnail::is-valid,${TAG_ATTRIBUTE}`;
const SORT_OPTIONS = [
    ['name', t('Name')],
    ['kind', t('Kind')],
    ['modified', t('Date Modified')],
    ['size', t('Size')],
    ['manual', t('Snap to Grid')],
    ['free', t('None')],
];
const POSITION_KEYS = ['manual-positions', 'free-positions'];

const VIEW_RANGES = [
    ['icon-size', t('Icon size'), 32, 112],
    ['grid-gap', t('Grid spacing'), 0, 36],
    ['label-size', t('Text size'), 10, 18],
];
const VIEW_TOGGLES = [
    ['label-on-right', t('Labels to the right of icons')],
    ['show-icon-previews', t('Show icon previews')],
    ['use-system-folder-icons', t('Use system folder icons')],
];
const COPIED_FILES = 'x-special/gnome-copied-files';
const TRASH_SHORTCUT = '/trash';
const IMAGE_PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');
Gio._promisify(Gio.AppInfo, 'launch_default_for_uri_async');
Gio._promisify(Gio.File.prototype, 'set_display_name_async');
Gio._promisify(Gio.File.prototype, 'trash_async');
Gio._promisify(Gio.File.prototype, 'make_directory_async');
Gio._promisify(Gio.File.prototype, 'move_async');
Gio._promisify(Gio.File.prototype, 'copy_async');
Gio._promisify(Gio.File.prototype, 'delete_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');

export default class MacDesktop extends Extension {
    enable() {
        this._entries = [];
        this._shortcuts = [];
        this._shortcutUpdateId = 0;
        this._trashFull = false;
        this._obstacles = new Set();
        this._desktopMenus = new Map();
        this._settings = this.getSettings();
        this._readViewOptions();
        for (const [key] of [...VIEW_RANGES, ...VIEW_TOGGLES])
            this._settings.connectObject(`changed::${key}`, () => this._applyViewOptions(), this);
        this._settings.connectObject('changed::sort-by', () => {
            this._sortEntries();
            this._endDrag(false);
            this._queueLayout();
        }, 'changed::manual-positions', () => this._queueLayout(),
        'changed::free-positions', () => this._queueLayout(), this);
        this._selectedNames = new Set();
        this._focusedName = null;
        this._fileOperationPending = false;
        this._lastClick = null;
        this._layoutId = 0;
        this._gridSlots = new Map();
        this._operations = new Gio.Cancellable();
        this._menuManager = new PopupMenu.PopupMenuManager(this);
        this._layer = new Clutter.Actor({
            name: 'macdesktop-icons',
            layout_manager: new Clutter.FixedLayout(),
        });

        this._marquee = new St.Widget({
            name: 'macdesktop-marquee',
            style_class: 'macdesktop-marquee',
            reactive: false,
            visible: false,
        });
        this._layer.add_child(this._marquee);

        // Above wallpapers, below widgets, with no reactive desktop-sized surface.
        this._background = Main.layoutManager._backgroundGroup;
        const firstWidget = this._background.get_children().find(
            actor => !(actor instanceof Meta.BackgroundActor));
        if (firstWidget)
            this._background.insert_child_below(this._layer, firstWidget);
        else
            this._background.add_child(this._layer);

        for (const actor of this._background.get_children())
            this._watchObstacle(actor);
        this._background.connectObject(
            'child-added', (_group, actor) => this._watchObstacle(actor),
            'child-removed', (_group, actor) => this._unwatchObstacle(actor),
            this);
        Main.layoutManager.connectObject('monitors-changed', () => this._queueLayout(), this);
        global.display.connectObject('workareas-changed', () => this._queueLayout(), this);
        global.stage.connectObject('captured-event', (_stage, event) => this._handleDragEvent(event), this);

        const path = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
        if (!path || path === GLib.get_home_dir())
            return;

        this._directory = Gio.File.new_for_path(path);
        this._appSystem = Shell.AppSystem.get_default();
        this._appSystem.connectObject('installed-changed', () => this._queueShortcutUpdate(), this);
        this._settings.connectObject('changed::application-shortcuts', () => this._queueShortcutUpdate(),
            'changed::show-trash', () => this._queueShortcutUpdate(), this);
        this._trash = Gio.File.new_for_uri('trash:///');
        try {
            this._trashMonitor = this._trash.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMonitor.connectObject('changed', () => this._refreshTrashIcon(), this);
        } catch {
            // A virtual Trash monitor is unavailable without GVfs.
        }
        this._updateShortcuts();
        this._refreshTrashIcon();
        const uri = this._directory.get_uri();
        if (!this._history?.pending || this._history.uri !== uri)
            this._history = this._loadGroupHistory(this._directory);
        if (GLib.getenv('MACDESKTOP_TEST_SHELL_INPUT') !== '1')
            this._startDesktopInput();
        this._queueLayout();
        try {
            this._monitor = this._directory.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitor.connectObject('changed', () => this._refresh(), this);
        } catch (error) {
            console.error(error);
        }
        this._refresh();
    }

    disable() {
        this._endDrag(false);
        this._endDesktopMarquee(false);
        this._setDesktopDropTarget(null);
        this._desktopDragNames = null;
        this._desktopInputWindow?.disconnectObject(this);
        global.stage.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._desktopInputProcess?.force_exit();
        this._desktopInputProcess = null;
        this._desktopInputClient = null;
        this._desktopInputWindow = null;
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._operations.cancel();
        this._operations = null;
        this._menu?.destroy();
        this._menu = null;
        this._menuManager = null;
        this._quickLook?.dialog.destroy();
        this._infoDialog?.destroy();
        this._shortcutPicker?.destroy();
        if (this._shortcutUpdateId)
            GLib.source_remove(this._shortcutUpdateId);
        this._shortcutUpdateId = 0;
        this._appSystem?.disconnectObject(this);
        this._appSystem = null;
        this._trashMonitor?.cancel();
        this._trashMonitor = null;
        this._trashRead?.cancel();
        this._trashRead = null;
        this._trash = null;
        this._viewDialog?.destroy();
        this._viewDialog = null;
        this._nameDialog?.destroy();
        this._nameDialog = null;
        this._read?.cancel();
        this._read = null;
        this._monitor?.cancel();
        this._monitor = null;
        this._directory = null;

        if (this._layoutId)
            GLib.source_remove(this._layoutId);
        this._layoutId = 0;
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);
        this._background.disconnectObject(this);
        for (const actor of this._desktopMenus.keys())
            this._removeDesktopMenu(actor);
        for (const actor of this._obstacles)
            actor.disconnectObject(this);
        this._obstacles.clear();
        this._layer.destroy();
        this._marquee = null;
        this._layer = null;
        this._background = null;
        this._entries = [];
        this._shortcuts = [];
        this._lastClick = null;
    }

    async _refresh() {
        this._read?.cancel();
        const request = new Gio.Cancellable();
        this._read = request;
        const directory = this._directory;
        const files = [];

        try {
            const enumerator = await directory.enumerate_children_async(
                FILE_ATTRIBUTES, Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, request);
            try {
                while (!request.is_cancelled()) {
                    const batch = await enumerator.next_files_async(64, GLib.PRIORITY_DEFAULT, request);
                    if (!batch.length)
                        break;
                    files.push(...batch.filter(info => !info.get_is_hidden() && !info.get_is_backup()));
                }
            } finally {
                await enumerator.close_async(GLib.PRIORITY_DEFAULT, null);
            }

            if (this._read === request)
                this._showEntries(directory, files);
        } catch (error) {
            if (this._read === request) {
                if (error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
                    this._showEntries(directory, []);
                else
                    console.error(error);
            }
        } finally {
            if (this._read === request)
                this._read = null;
        }
    }

    _showEntries(directory, files) {
        this._endDrag(false);
        this._endDesktopMarquee(false);
        this._setDesktopDropTarget(null);
        this._lastClick = null;
        this._menu?.destroy();
        this._menu = null;
        for (const {button} of this._entries)
            button.destroy();
        this._entries = files.map(info => this._createEntry(directory, info));
        this._sortEntries();
        this._selectedNames = new Set(this._desktopItems
            .filter(entry => this._selectedNames.has(entry.name)).map(entry => entry.name));
        this._queueLayout();
    }

    get _desktopItems() {
        return [...this._entries, ...this._shortcuts];
    }

    _makeShortcut(name, title, icon, shortcut) {
        const info = new Gio.FileInfo();
        info.set_name(name);
        info.set_display_name(title);
        info.set_icon(icon);
        return this._createEntry(null, info, shortcut);
    }

    _trashIcon() {
        return Gio.ThemedIcon.new(this._trashFull ? 'user-trash-full' : 'user-trash');
    }

    _queueShortcutUpdate() {
        if (this._shortcutUpdateId)
            return;
        this._shortcutUpdateId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._shortcutUpdateId = 0;
            this._updateShortcuts();
            return GLib.SOURCE_REMOVE;
        });
    }

    _updateShortcuts() {
        this._endDrag(false);
        this._setDesktopDropTarget(null);
        const previous = new Map(this._shortcuts.map(entry => [entry.name, entry]));
        this._shortcuts = [];
        const add = (name, title, icon, shortcut) => {
            const existing = previous.get(name);
            if (existing?.displayName === title && existing.baseIcon.equal(icon)) {
                this._shortcuts.push(existing);
                previous.delete(name);
            } else {
                this._shortcuts.push(this._makeShortcut(name, title, icon, shortcut));
            }
        };
        for (const id of new Set(this._settings.get_strv('application-shortcuts'))) {
            const app = this._appSystem.lookup_app(id);
            if (!app)
                continue;
            const icon = app.get_app_info()?.get_icon() ?? Gio.ThemedIcon.new('application-x-executable');
            add(`/app/${id}`, app.get_name(), icon, {appId: id});
        }
        if (this._settings.get_boolean('show-trash'))
            add(TRASH_SHORTCUT, t('Trash'), this._trashIcon(), {});
        for (const {button} of previous.values()) {
            if (this._menu?.sourceActor === button) {
                this._menu.close(PopupAnimation.NONE);
                this._menu.destroy();
                this._menu = null;
            }
            button.destroy();
        }
        this._selectedNames = new Set(this._desktopItems.filter(entry => this._selectedNames.has(entry.name))
            .map(entry => entry.name));
        this._queueLayout();
    }

    async _refreshTrashIcon() {
        if (!this._trash)
            return;
        this._trashRead?.cancel();
        const request = new Gio.Cancellable();
        this._trashRead = request;
        let full = false;
        try {
            const info = await this._trash.query_info_async('trash::item-count', Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, request);
            full = info.get_attribute_uint32('trash::item-count') > 0;
        } catch {
            if (!request.is_cancelled()) {
                const local = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'Trash', 'files']));
                try {
                    const entries = await local.enumerate_children_async('standard::name',
                        Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, request);
                    try {
                        full = (await entries.next_files_async(1, GLib.PRIORITY_DEFAULT, request)).length > 0;
                    } finally {
                        await entries.close_async(GLib.PRIORITY_DEFAULT, null);
                    }
                } catch {
                    // The local trash directory may not have been created yet.
                }
            }
        }
        if (this._trashRead !== request)
            return;
        this._trashRead = null;
        if (this._trashFull === full)
            return;
        this._trashFull = full;
        const icon = this._shortcuts.find(entry => entry.name === TRASH_SHORTCUT);
        if (icon) {
            icon.baseIcon = this._trashIcon();
            this._styleEntry(icon);
            this._updateDesktopInput();
        }
    }

    _showShortcutPicker() {
        if (this._shortcutPicker)
            return;
        const pinned = new Set(this._settings.get_strv('application-shortcuts'));
        const dialog = createShortcutPicker(this._appSystem, pinned, id => {
            const ids = new Set(this._settings.get_strv('application-shortcuts'));
            ids.add(id);
            this._settings.set_strv('application-shortcuts', [...ids]);
        });
        this._shortcutPicker = dialog;
        dialog.connect('destroy', () => {
            this._shortcutPicker = null;
        });
        if (!dialog.open())
            dialog.destroy();
    }

    _removeAppShortcut(entry) {
        const ids = this._settings.get_strv('application-shortcuts');
        this._moveSavedPosition(entry.name, null);
        this._settings.set_strv('application-shortcuts', ids.filter(id => id !== entry.shortcut.appId));
    }

    _createEntry(directory, info, shortcut = null) {
        const name = info.get_name();
        const isDirectory = !shortcut && info.get_file_type() === Gio.FileType.DIRECTORY;
        const file = shortcut ? null : directory.get_child(name);
        const kind = shortcut ? '' : info.get_content_type() ?? '';
        const baseIcon = info.get_icon() ?? Gio.ThemedIcon.new('text-x-generic');
        const thumbnailPath = info.get_attribute_boolean('thumbnail::is-valid')
            ? info.get_attribute_byte_string('thumbnail::path') : null;
        const previewFile = thumbnailPath ? Gio.File.new_for_path(thumbnailPath) :
            IMAGE_PREVIEW_TYPES.has(kind) && info.get_size() <= 4 * 1024 * 1024 ? file : null;
        const label = new St.Label({
            text: info.get_display_name(),
            style_class: 'macdesktop-item-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const tags = shortcut ? [] : readTags(info);
        const labelRow = new St.BoxLayout({style_class: 'macdesktop-tag-label'});
        for (const color of tags.slice(0, 3))
            labelRow.add_child(tagDot(color));
        labelRow.add_child(label);
        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macdesktop-folder-content',
        });
        const iconCell = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const image = isDirectory ? new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
        }) : new St.Icon();
        let icon = image;
        let themedFolder = null;
        if (isDirectory) {
            image.x_align = Clutter.ActorAlign.CENTER;
            image.y_align = Clutter.ActorAlign.CENTER;
            for (const part of ['tab', 'back', 'front'])
                image.add_child(new St.Widget({style_class: `macdesktop-folder-${part}`}));
            icon = new St.Widget({layout_manager: new Clutter.BinLayout()});
            icon.add_child(image);
            themedFolder = new St.Icon({
                icon_name: 'folder',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            icon.add_child(themedFolder);
        }
        iconCell.add_child(new St.Bin({
            style_class: 'macdesktop-folder-image',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: icon,
        }));
        let aliasBadge = null;
        if (shortcut?.appId) {
            const overlay = new Clutter.Actor({layout_manager: new Clutter.FixedLayout(),
                x_expand: true, y_expand: true});
            aliasBadge = new St.Bin({
                style_class: 'macdesktop-alias-emblem',
                child: new St.Icon({icon_name: 'go-next-symbolic', icon_size: 11, rotation_angle_z: -45,
                    pivot_point: new Graphene.Point({x: 0.5, y: 0.5})}),
            });
            overlay.add_child(aliasBadge);
            iconCell.add_child(overlay);
        }
        content.add_child(iconCell);
        content.add_child(labelRow);

        const button = new St.Button({
            name: 'macdesktop-item',
            accessible_name: tags.length ? `${label.text} · ${tagNames(tags)}` : label.text,
            style_class: 'macdesktop-folder',
            can_focus: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.THREE,
            reactive: true,
            track_hover: true,
            visible: false,
            checked: this._selectedNames.has(name),
            child: content,
        });
        const entry = {
            name,
            displayName: label.text,
            file,
            shortcut,
            isDirectory,
            isSymlink: !shortcut && info.get_is_symlink(),
            kind,
            tags,
            baseIcon,
            previewIcon: previewFile ? new Gio.FileIcon({file: previewFile}) : null,
            image,
            themedFolder,
            iconCell,
            aliasBadge,
            label,
            labelRow,
            content,
            created: info.get_attribute_uint64('time::created'),
            modified: info.get_attribute_uint64('time::modified'),
            size: isDirectory || shortcut ? 0 : info.get_size(),
            button,
            slot: null,
        };
        this._styleEntry(entry);
        button.connect('captured-event', (_button, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() === Clutter.BUTTON_PRIMARY &&
                !event.has_control_modifier() && !this._fileOperationPending && !this._history?.pending) {
                const [x, y] = event.get_coords();
                this._drag = {entry, x, y, active: false};
            }
            return Clutter.EVENT_PROPAGATE;
        });
        button.connect('clicked', (_button, mouseButton) => {
            if (mouseButton === Clutter.BUTTON_SECONDARY)
                this._showMenu(entry);
            else
                this._onClick(entry, Clutter.get_current_event());
        });
        this._layer.add_child(button);
        return entry;
    }

    _setSelection(names) {
        this._selectedNames = names;
        for (const {name, button} of this._desktopItems)
            button.checked = names.has(name);
        this._updateDesktopInput();
    }

    _onClick(entry, event) {
        this._focusedName = entry.name;
        if (!entry.shortcut && event?.has_control_modifier()) {
            const names = new Set(this._entries.filter(item => this._selectedNames.has(item.name))
                .map(item => item.name));
            if (!names.delete(entry.name))
                names.add(entry.name);
            this._setSelection(names);
            this._lastClick = null;
            return;
        }

        this._setSelection(new Set([entry.name]));
        const previous = this._lastClick;
        this._lastClick = null;
        if (event?.type() !== Clutter.EventType.BUTTON_RELEASE)
            return;

        const [x, y] = event.get_coords();
        const time = event.get_time();
        const {double_click_time: maxTime, double_click_distance: maxDistance} =
            Clutter.Settings.get_default();
        if (previous?.entry === entry && ((time - previous.time) >>> 0) <= maxTime &&
            Math.abs(x - previous.x) <= maxDistance && Math.abs(y - previous.y) <= maxDistance) {
            this._openEntry(entry, time);
            return;
        }

        this._lastClick = {entry, time, x, y};
    }

    _showMenu(entry) {
        if (!this._selectedNames.has(entry.name))
            this._setSelection(new Set([entry.name]));
        this._lastClick = null;
        this._menu?.destroy();
        const menu = new PopupMenu.PopupMenu(entry.button, 0.5, St.Side.TOP);
        this._menu = menu;
        menu.actor.add_style_class_name('macdesktop-context-menu');
        if (entry.shortcut) {
            menu.addAction(t('Open'), event => this._openEntry(entry, event?.get_time() ?? global.get_current_time()));
            menu.addAction(entry.shortcut.appId ? t('Remove Shortcut') : t('Hide Trash'), () => {
                menu.close(PopupAnimation.NONE);
                if (entry.shortcut.appId)
                    this._removeAppShortcut(entry);
                else
                    this._settings.set_boolean('show-trash', false);
            });
            this._openItemMenu(menu);
            return;
        }
        const selected = this._entries.filter(item => this._selectedNames.has(item.name));
        if (selected.length > 1 && !this._history?.pending && !this._fileOperationPending) {
            menu.addAction(t('New Folder with Selection…'), () => {
                menu.close();
                this._showNameDialog(t('New Folder with Selection'), t('New Folder'), t('Create'),
                    (name, request) => this._groupInFolder(entry, selected, name, request));
            });
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        }
        menu.addAction(t('Open'), event => this._openSelection(selected, event?.get_time() ?? global.get_current_time()));
        menu.addAction(t('Quick Look'), () => {
            menu.close();
            this._showQuickLook(selected);
        });
        menu.addAction(selected.length === 1 ? t('Get Info') : t('Get Summary Info'), () => {
            menu.close();
            this._showFileInfo(selected);
        });
        const apps = this._commonApps(selected);
        if (apps.length) {
            const openWith = new PopupMenu.PopupSubMenuMenuItem(t('Open With'));
            for (const app of apps) {
                openWith.menu.addAction(app.get_display_name(), event =>
                    this._openSelection(selected, event?.get_time() ?? global.get_current_time(), app));
            }
            menu.addMenuItem(openWith);
        }
        menu.addAction(t('Rename…'), () => {
            menu.close();
            if (selected.length === 1)
                this._showRenameDialog(entry);
            else
                this._showBatchRenameDialog(selected);
        });
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction(t('Copy'), () => this._copySelection(selected));
        menu.addAction(t('Duplicate'), () => this._runFileOperation(t('Could not duplicate the selection'), request =>
            this._copyToDesktop(selected.map(item => item.file), true, request)));
        menu.addAction(t('Move to Trash'), () => this._runFileOperation(t('Could not move files to Trash'), request =>
            this._trashSelection(selected, request)));
        if (selected.every(item => !item.isSymlink)) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._addTagMenu(menu, selected);
        }
        this._openItemMenu(menu);
    }

    _openItemMenu(menu) {
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._menuManager.addMenu(menu);
        menu.open();
    }

    _addTagMenu(menu, selected) {
        const submenu = new PopupMenu.PopupSubMenuMenuItem(t('Color Tags'));
        const apply = color => {
            menu.close();
            this._runFileOperation(t('Could not save color tags'), request => changeTags(selected, color, request));
        };
        for (const [color, [name]] of TAG_COLORS) {
            const item = submenu.menu.addAction(name, () => apply(color));
            item.insert_child_below(tagDot(color), item.label);
            if (selected.every(entry => entry.tags.includes(color)))
                item.setOrnament(PopupMenu.Ornament.CHECK);
        }
        if (selected.some(entry => entry.tags.length)) {
            submenu.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            submenu.menu.addAction(t('Clear Tags'), () => apply(null));
        }
        menu.addMenuItem(submenu);
    }

    _showFileInfo(entries) {
        if (!entries.length || this._infoDialog)
            return;
        const dialog = createFileInfoDialog(entries);
        this._infoDialog = dialog;
        dialog.connect('destroy', () => {
            this._infoDialog = null;
        });
        if (!dialog.open())
            dialog.destroy();
    }

    _showBatchRenameDialog(selected) {
        this._showNameDialog(t('Add a Prefix to Names'), '', t('Rename'), async (prefix, request) => {
            const entries = selected.toSorted((a, b) => b.name.length - a.name.length);
            const renames = entries.map(item => [item, this._directory.get_child(prefix + item.name)]);
            await this._moveFiles(renames.map(([item, destination]) => [item.file, destination]), request);
            if (!request.is_cancelled()) {
                for (const [item, destination] of renames)
                    this._moveSavedPosition(item.name, destination.get_basename());
                this._setSelection(new Set(renames.map(([, destination]) => destination.get_basename())));
                this._refresh();
            }
            return null;
        });
    }

    _showRenameDialog(entry) {
        this._showNameDialog(t('Rename'), entry.displayName, t('Rename'),
            (name, request) => name === entry.displayName ? null :
                entry.file.set_display_name_async(name, GLib.PRIORITY_DEFAULT, request), entry.name);
    }

    _showNameDialog(title, initialName, actionLabel, submit, oldName = null) {
        if (this._fileOperationPending)
            return;
        this._nameDialog?.destroy();
        const dialog = new ModalDialog.ModalDialog();
        this._nameDialog = dialog;
        dialog.connect('destroy', () => {
            this._nameDialog = null;
        });

        const input = new St.Entry({text: initialName, can_focus: true, x_expand: true});
        const message = new St.Label({visible: false});
        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macdesktop-name-content',
        });
        content.add_child(new St.Label({text: title}));
        content.add_child(input);
        content.add_child(message);
        dialog.contentLayout.add_child(content);
        dialog.setInitialKeyFocus(input);

        let pending = false;
        const showError = text => {
            message.text = text;
            message.show();
        };
        const save = async () => {
            if (pending)
                return;
            const name = input.text;
            if (!name.trim() || name.includes('/') || name === '.' || name === '..') {
                showError(t('Enter a valid file name.'));
                return;
            }

            pending = true;
            const request = this._operations;
            try {
                const file = await submit(name, request);
                if (request.is_cancelled())
                    return;
                if (file) {
                    const name = file.get_basename();
                    const names = oldName ? new Set(this._selectedNames) : new Set();
                    if (oldName) {
                        names.delete(oldName);
                        this._moveSavedPosition(oldName, name);
                    }
                    names.add(name);
                    this._setSelection(names);
                    this._refresh();
                }
                dialog.close();
            } catch (error) {
                if (!request.is_cancelled())
                    showError(error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)
                        ? t('This name is already in use.') : error.message);
            } finally {
                pending = false;
            }
        };

        input.clutter_text.connect('activate', save);
        dialog.setButtons([
            {label: t('Cancel'), action: () => {
                if (!pending)
                    dialog.close();
            }, key: Clutter.KEY_Escape},
            {label: actionLabel, action: save, default: true},
        ]);
        if (dialog.open())
            input.clutter_text.set_selection(0, -1);
        else
            dialog.destroy();
    }

    async _fileIdentity(file, request) {
        const info = await file.query_info_async('id::file', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT, request);
        return info.get_attribute_string('id::file');
    }

    async _moveFiles(moves, request) {
        const flags = Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE;
        const completed = [];
        try {
            for (const [source, destination] of moves) {
                request.set_error_if_cancelled();
                await source.move_async(destination, flags, GLib.PRIORITY_DEFAULT, null, null);
                completed.push([source, destination]);
            }
        } catch (error) {
            const restoreErrors = [];
            for (const [source, destination] of completed.reverse()) {
                try {
                    await destination.move_async(source, flags, GLib.PRIORITY_DEFAULT, null, null);
                } catch (restoreError) {
                    restoreErrors.push(restoreError);
                }
            }
            if (restoreErrors.length) {
                console.error(new AggregateError([error, ...restoreErrors]));
                throw new Error(t('The move could not be completed. Check the desktop and the new folder.'));
            }
            throw error;
        }
    }

    _loadGroupHistory(directory) {
        const history = {uri: directory.get_uri(), settings: this._settings, undo: [], redo: [], pending: false};
        const raw = this._settings.get_string('group-history');
        if (!raw)
            return history;

        try {
            const saved = JSON.parse(raw);
            if (saved.version !== 1 || saved.uri !== history.uri)
                return history;

            const validName = name => typeof name === 'string' && !!name &&
                name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0');
            const validPosition = position => position == null || (Array.isArray(position) &&
                position.length === 2 && position.every(value => Number.isInteger(value) &&
                    value >= 0 && value <= 0x7fffffff));
            const groups = new Map();
            for (const record of [...saved.undo, ...saved.redo]) {
                if (typeof record.id !== 'string' || groups.has(record.id) || !validName(record.name) ||
                    !validPosition(record.position) || !validPosition(record.freePosition) ||
                    (record.identity !== null && typeof record.identity !== 'string'))
                    throw new Error('Invalid grouping history record');
                const [column, row] = record.position ?? [];
                groups.set(record.id, {
                    id: record.id,
                    folder: directory.get_child(record.name),
                    identity: record.identity,
                    slot: record.position ? {column, row} : null,
                    freePosition: record.freePosition,
                    records: [],
                });
            }

            for (const record of [...saved.undo, ...saved.redo]) {
                const group = groups.get(record.id);
                if (!Array.isArray(record.items) || record.items.length < 2)
                    throw new Error('Invalid grouping history items');
                for (const item of record.items) {
                    const createdBy = groups.get(item.createdBy);
                    if (!validName(item.name) || item.name === record.name || !validPosition(item.position) ||
                        !validPosition(item.freePosition) || (item.identity !== null && typeof item.identity !== 'string') ||
                        (item.createdBy != null && (!createdBy || createdBy === group ||
                            createdBy.folder.get_basename() !== item.name)))
                        throw new Error('Invalid grouping history item');
                    group.records.push({
                        name: item.name,
                        source: directory.get_child(item.name),
                        target: group.folder.get_child(item.name),
                        position: item.position,
                        freePosition: item.freePosition,
                        identity: item.identity,
                        createdBy,
                    });
                }
            }
            history.undo = saved.undo.map(record => groups.get(record.id));
            history.redo = saved.redo.map(record => groups.get(record.id));
        } catch (error) {
            console.error(error);
        }
        return history;
    }

    _saveGroupHistory(history) {
        const encode = group => ({
            id: group.id,
            name: group.folder.get_basename(),
            identity: group.identity,
            position: group.slot ? [group.slot.column, group.slot.row] : null,
            freePosition: group.freePosition ?? null,
            items: group.records.map(item => ({
                name: item.name,
                identity: item.identity,
                position: item.position ?? null,
                freePosition: item.freePosition ?? null,
                createdBy: item.createdBy?.id ?? null,
            })),
        });
        history.settings.set_string('group-history', JSON.stringify({
            version: 1,
            uri: history.uri,
            undo: history.undo.map(encode),
            redo: history.redo.map(encode),
        }));
    }

    async _groupInFolder(anchor, selected, name, request) {
        const history = this._history;
        const folder = this._directory.get_child(name);
        const slot = anchor.slot;
        const mode = this._settings.get_string('sort-by');
        const freePosition = mode === 'free' && slot ? this._freeOffset(slot) : null;
        const positions = this._savedPositions();
        const freePositions = this._savedPositions(this._settings, 'free-positions');
        history.pending = true;
        try {
            const records = [];
            for (const item of selected) {
                const position = mode === 'manual' && item.slot
                    ? [item.slot.column, item.slot.row] : positions.get(item.name);
                const freePosition = mode === 'free' && item.slot
                    ? this._freeOffset(item.slot) : freePositions.get(item.name);
                const identity = await this._fileIdentity(item.file, request);
                // A prior grouping may recreate this folder with a different identity when redone.
                const createdBy = history.undo.findLast(group =>
                    group.identity === identity && group.folder.equal(item.file));
                records.push({name: item.name, source: item.file, target: folder.get_child(item.name),
                    position, freePosition, identity, createdBy});
            }

            const group = {id: GLib.uuid_string_random(), folder, identity: null, records,
                slot: mode === 'manual' ? slot : null, freePosition};
            await this._moveIntoGroup(group, request);
            history.undo.push(group);
            history.redo.length = 0;
            this._saveGroupHistory(history);
            this._saveGroupedPositions(group, history.settings);
            if (request.is_cancelled() && this._settings && this._history === history)
                this._refresh();
            return folder;
        } finally {
            history.pending = false;
        }
    }

    async _moveIntoGroup(group, request) {
        const {folder, records} = group;
        const created = group.identity === null;
        request.set_error_if_cancelled();
        if (created)
            await folder.make_directory_async(GLib.PRIORITY_DEFAULT, null);

        let identity;
        try {
            identity = await this._fileIdentity(folder, request);
            if (!created && identity !== group.identity)
                throw new Error(t('The folder that was created has changed.'));
            await this._moveFiles(records.map(({source, target}) => [source, target]), request);
        } catch (error) {
            if (created) {
                try {
                    await folder.delete_async(GLib.PRIORITY_DEFAULT, null);
                } catch (cleanupError) {
                    console.error(cleanupError);
                    throw new Error(t('The move could not be completed. Check the desktop and the new folder.'));
                }
            }
            throw error;
        }
        group.identity = identity;
    }

    _saveGroupedPositions(group, settings) {
        const locations = [group.slot && [group.slot.column, group.slot.row], group.freePosition];
        for (const [index, key] of POSITION_KEYS.entries()) {
            const positions = this._savedPositions(settings, key);
            for (const item of group.records)
                positions.delete(item.name);
            if (locations[index])
                positions.set(group.folder.get_basename(), locations[index]);
            this._savePositions(positions, settings, key);
        }
    }

    async _redoGroup() {
        const history = this._history;
        const group = history.redo.at(-1);
        if (!group || history.pending)
            return;

        history.pending = true;
        const request = this._operations;
        try {
            for (const item of group.records) {
                if (await this._fileIdentity(item.source, request) !== (item.createdBy?.identity ?? item.identity))
                    throw new Error(t('“{0}” has changed on the desktop.', item.name));
            }
            await this._moveIntoGroup(group, request);
            history.redo.pop();
            history.undo.push(group);
            this._saveGroupHistory(history);
            this._saveGroupedPositions(group, history.settings);
            if (this._settings && this._history === history) {
                if (!request.is_cancelled())
                    this._setSelection(new Set([group.folder.get_basename()]));
                this._refresh();
            }
        } catch (error) {
            if (!request.is_cancelled()) {
                Main.notifyError(t('Could not redo'), error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)
                    ? t('An item with that name already exists.') : error.message);
            }
        } finally {
            history.pending = false;
        }
    }

    async _undoGroup() {
        const history = this._history;
        const undo = history.undo.at(-1);
        if (!undo || history.pending)
            return;

        history.pending = true;
        const request = this._operations;
        try {
            if (await this._fileIdentity(undo.folder, request) !== undo.identity)
                throw new Error(t('The folder that was created has changed.'));
            for (const item of undo.records) {
                if (await this._fileIdentity(item.target, request) !== (item.createdBy?.identity ?? item.identity))
                    throw new Error(t('“{0}” has changed in the folder.', item.name));
            }
            await this._moveFiles(undo.records.map(({source, target}) => [target, source]), request);
        } catch (error) {
            if (!request.is_cancelled()) {
                Main.notifyError(t('Could not undo'), error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)
                    ? t('An item with that name already exists on the desktop.') : error.message);
            }
            history.pending = false;
            return;
        }

        // GIO's nonrecursive delete rejects a directory that contains other files.
        try {
            if (await this._fileIdentity(undo.folder, null) === undo.identity) {
                await undo.folder.delete_async(GLib.PRIORITY_DEFAULT, null);
                undo.identity = null;
            }
        } catch (error) {
            if (!error.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_EMPTY) && !request.is_cancelled())
                Main.notifyError(t('Items restored'), t('Could not remove the folder: {0}', error.message));
        }

        history.undo.pop();
        history.redo.push(undo);
        this._saveGroupHistory(history);
        for (const [index, key] of POSITION_KEYS.entries()) {
            const positions = this._savedPositions(history.settings, key);
            positions.delete(undo.folder.get_basename());
            const restored = undo.records.map(item => [item.name, index === 0 ? item.position : item.freePosition])
                .filter(([, position]) => position);
            const restoredSlots = new Set(restored.map(([, position]) => position.join(',')));
            for (const [name, position] of positions) {
                if (restoredSlots.has(position.join(',')))
                    positions.delete(name);
            }
            for (const [name, position] of restored)
                positions.set(name, position);
            this._savePositions(positions, history.settings, key);
        }
        history.pending = false;
        if (this._settings && this._history === history) {
            if (!request.is_cancelled())
                this._setSelection(new Set(undo.records.map(item => item.name)));
            this._refresh();
        }
    }

    async _runFileOperation(title, action) {
        if (this._fileOperationPending || this._history?.pending)
            return;
        const request = this._operations;
        this._fileOperationPending = true;
        try {
            await action(request);
        } catch (error) {
            if (!request.is_cancelled())
                Main.notifyError(title, error.message);
        } finally {
            if (!request.is_cancelled()) {
                this._fileOperationPending = false;
                this._refresh();
            }
        }
    }

    async _trashSelection(entries, request) {
        await this._trashFiles(entries.map(item => item.file), request);
    }

    async _trashFiles(files, request) {
        try {
            for (const file of files) {
                await file.trash_async(GLib.PRIORITY_DEFAULT, request);
                if (request.is_cancelled())
                    return;
                if (file.get_parent()?.equal(this._directory))
                    this._moveSavedPosition(file.get_basename(), null);
            }
        } finally {
            if (!request.is_cancelled())
                this._refreshTrashIcon();
        }
    }

    _commonApps(entries) {
        if (!entries.length)
            return [];
        const appLists = entries.map(item => Gio.AppInfo.get_all_for_type(item.kind || 'application/octet-stream')
            .filter(app => app.supports_files() || app.supports_uris()));
        return appLists[0].filter(app =>
            appLists.every(list => list.some(candidate => app.equal(candidate))));
    }

    async _openSelection(entries, time, app = null) {
        if (!app) {
            for (const entry of entries)
                await this._openEntry(entry, time);
            return;
        }

        try {
            const context = global.create_app_launch_context(time, -1);
            if (!app.launch(entries.map(item => item.file), context))
                throw new Error(app.get_display_name());
        } catch (error) {
            Main.notifyError(t('Could not open the items'), error.message);
        }
    }

    _showQuickLook(entries) {
        if (!entries.length || this._quickLook)
            return;
        const preview = new QuickLook(entries, this._focusedName, (entry, time) => this._openEntry(entry, time));
        this._quickLook = preview;
        preview.dialog.connect('destroy', () => {
            this._quickLook = null;
        });
        preview.open();
    }

    async _openEntry(entry, time) {
        const context = global.create_app_launch_context(time, -1);
        try {
            if (entry.shortcut?.appId) {
                const app = this._appSystem.lookup_app(entry.shortcut.appId);
                if (!app)
                    throw new Error(t('Application not found.'));
                app.activate();
                return;
            }
            const uri = entry.shortcut ? this._trash.get_uri() : entry.file.get_uri();
            const nautilus = entry.isDirectory || entry.shortcut
                ? GioUnix.DesktopAppInfo.new('org.gnome.Nautilus.desktop') : null;
            if (!nautilus?.launch_uris([uri], context))
                await Gio.AppInfo.launch_default_for_uri_async(uri, context, null);
        } catch (error) {
            console.error(error);
            Main.notifyError('Orbis Desktop', t('Could not open the desktop item.'));
        }
    }

    _copySelection(entries) {
        if (!entries.length)
            return;
        const contents = ['copy', ...entries.map(item => item.file.get_uri())].join('\n');
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, COPIED_FILES,
            new GLib.Bytes(new TextEncoder().encode(contents)));
    }

    _pasteFromClipboard() {
        this._runFileOperation(t('Could not paste'), async request => {
            const clipboard = St.Clipboard.get_default();
            const type = St.ClipboardType.CLIPBOARD;
            const mime = clipboard.get_mimetypes(type).includes(COPIED_FILES) ? COPIED_FILES : 'text/uri-list';
            const contents = await new Promise(resolve => clipboard.get_content(type, mime, (_clipboard, bytes) =>
                resolve(bytes ? new TextDecoder().decode(bytes.get_data()) : '')));
            if (!contents || request.is_cancelled())
                return;

            const lines = contents.replace(/\0+$/, '').split(/\r?\n/);
            if (mime === COPIED_FILES && lines.shift() !== 'copy')
                return;
            const uris = [...new Set(lines.filter(line => /^file:\/\//.test(line)))];
            await this._copyToDesktop(uris.map(uri => Gio.File.new_for_uri(uri)), false, request);
        });
    }

    async _copyToDesktop(sources, duplicate, request, directory = this._directory) {
        if (!sources.length)
            return;
        const staging = directory.get_child(`.macdesktop-copy-${GLib.uuid_string_random()}`);
        request.set_error_if_cancelled();
        await staging.make_directory_async(GLib.PRIORITY_DEFAULT, null);
        const created = [staging];
        const names = new Set();
        const moves = [];
        try {
            const stagingIdentity = await this._fileIdentity(staging, request);
            for (const source of sources) {
                let name = source.get_basename();
                if (!name)
                    continue;
                if (duplicate) {
                    const dot = name.lastIndexOf('.');
                    const isDirectory = this._entries.find(item => item.file.equal(source))?.isDirectory;
                    const suffix = !isDirectory && dot > 0 ? name.slice(dot) : '';
                    const stem = suffix ? name.slice(0, dot) : name;
                    for (let index = 1; ; index++) {
                        name = t('{0} copy{1}{2}', stem, index > 1 ? ` ${index}` : '', suffix);
                        if (!names.has(name) && !directory.get_child(name).query_exists(request))
                            break;
                    }
                }

                const target = directory.get_child(name);
                if (source.equal(directory) || directory.has_prefix(source))
                    throw new Error(t('A folder cannot be copied into itself.'));
                const staged = staging.get_child(name);
                await this._copyTree(source, staged, stagingIdentity, created, request);
                moves.push([staged, target]);
                names.add(name);
            }
            await this._moveFiles(moves, request);
        } finally {
            for (const file of created.reverse()) {
                try {
                    await file.delete_async(GLib.PRIORITY_DEFAULT, null);
                } catch (cleanupError) {
                    if (!cleanupError.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.NOT_FOUND))
                        console.error(cleanupError);
                }
            }
        }
        if (!request.is_cancelled() && names.size && directory.equal(this._directory))
            this._setSelection(names);
    }

    async _copyTree(source, target, stagingIdentity, created, request) {
        request.set_error_if_cancelled();
        const flags = Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS;
        const info = await source.query_info_async('standard::type,id::file', flags, GLib.PRIORITY_DEFAULT, request);
        if (info.get_file_type() !== Gio.FileType.DIRECTORY) {
            created.push(target);
            await source.copy_async(target, Gio.FileCopyFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT, request, null);
            return;
        }

        if (stagingIdentity && info.get_attribute_string('id::file') === stagingIdentity)
            throw new Error(t('A folder cannot be copied into itself.'));

        await target.make_directory_async(GLib.PRIORITY_DEFAULT, null);
        created.push(target);
        const reader = await source.enumerate_children_async('standard::name', flags, GLib.PRIORITY_DEFAULT, request);
        try {
            while (true) {
                const batch = await reader.next_files_async(32, GLib.PRIORITY_DEFAULT, request);
                if (!batch.length)
                    break;
                for (const child of batch) {
                    const name = child.get_name();
                    await this._copyTree(source.get_child(name), target.get_child(name), stagingIdentity, created, request);
                }
            }
        } finally {
            await reader.close_async(GLib.PRIORITY_DEFAULT, null);
        }
    }

    _startDesktopInput() {
        const request = this._operations;
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
            });
            launcher.setenv('GDK_BACKEND', 'wayland', true);
            const helper = GLib.build_filenamev([this.path, 'desktop-input.js']);
            const client = Meta.WaylandClient.new_subprocess(global.context, launcher, ['gjs', '-m', helper]);
            const process = client.get_subprocess();
            this._desktopInputClient = client;
            this._desktopInputProcess = process;
            global.display.connectObject('window-created', (_display, window) => {
                if (!client.owns_window(window))
                    return;
                this._desktopInputWindow = window;
                window.hide_from_window_list();
                window.stick();
                window.connectObject('shown', () => {
                    // Let the Wayland toplevel attach its first buffer before changing its type.
                    window.set_type(Meta.WindowType.DESKTOP);
                    window.lower();
                    this._updateDesktopInput();
                }, this);
            }, this);
            Main.overview.connectObject('showing', () => this._updateDesktopInput(),
                'hidden', () => this._updateDesktopInput(), this);
            Main.sessionMode.connectObject('updated', () => this._updateDesktopInput(), this);
            this._readDesktopInput(process, request);
        } catch (error) {
            console.error(error);
        }
    }

    async _readDesktopInput(process, request) {
        const input = new Gio.DataInputStream({base_stream: process.get_stdout_pipe()});
        const decoder = new TextDecoder();
        try {
            while (true) {
                const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, request);
                if (line === null || request.is_cancelled())
                    break;
                this._onDesktopInput(JSON.parse(typeof line === 'string' ? line : decoder.decode(line)));
            }
        } catch (error) {
            if (!request.is_cancelled())
                console.error(error);
        } finally {
            if (this._desktopInputProcess === process) {
                this._desktopInputProcess = null;
                this._desktopInputClient = null;
                this._desktopInputWindow = null;
                process.force_exit();
            }
        }
    }

    _updateDesktopInput() {
        const process = this._desktopInputProcess;
        const area = this._workArea;
        if (!process || !area)
            return;

        const {x, y, width, height} = area;
        const frame = this._desktopInputWindow?.get_frame_rect();
        if (frame && (frame.x !== x || frame.y !== y || frame.width !== width || frame.height !== height))
            this._desktopInputWindow.move_resize_frame(true, x, y, width, height);

        const holes = this._widgetRects.map(rect => {
            const left = Math.floor(rect.x - x);
            const top = Math.floor(rect.y - y);
            return {x: left, y: top, width: Math.ceil(rect.x + rect.width - x) - left,
                height: Math.ceil(rect.y + rect.height - y) - top};
        });
        const items = this._desktopItems.filter(entry => entry.slot).map(entry => ({
            name: entry.name,
            uri: entry.file?.get_uri() ?? null,
            x: entry.slot.x - x,
            y: entry.slot.y - y,
            width: this._tileWidth,
            height: this._tileHeight,
            icon: entry.baseIcon.to_string(),
            selected: this._selectedNames.has(entry.name),
        }));
        const data = JSON.stringify({width, height, holes, items,
            active: !Main.overview.visible && !Main.sessionMode.isLocked});
        const state = this._desktopInputState;
        if (state?.process === process) {
            state.data = data;
        } else {
            this._desktopInputState = {process, data};
            this._writeDesktopInput(this._desktopInputState, this._operations);
        }
    }

    async _writeDesktopInput(state, request) {
        try {
            while (state.data !== null) {
                const line = state.data + '\n';
                state.data = null;
                await state.process.get_stdin_pipe().write_all_async(
                    new TextEncoder().encode(line), GLib.PRIORITY_DEFAULT, request);
            }
        } catch (error) {
            if (!request.is_cancelled())
                console.error(error);
        } finally {
            if (this._desktopInputState === state)
                this._desktopInputState = null;
        }
    }

    _desktopEntryAt(x, y, excluded = []) {
        return this._desktopItems.find(entry => {
            const {slot} = entry;
            return slot && !excluded.includes(entry.name) && x >= slot.x && y >= slot.y &&
                x < slot.x + this._tileWidth && y < slot.y + this._tileHeight;
        });
    }

    _onDesktopInput(message) {
        const area = this._workArea;
        if (!area || Main.sessionMode.isLocked || Main.overview.visible)
            return;
        const x = area.x + message.x;
        const y = area.y + message.y;
        const entry = this._desktopItems.find(item => item.name === message.name);
        switch (message.type) {
        case 'click':
            if (message.button === 3) {
                if (entry)
                    this._showMenu(entry);
                else
                    this._openWallpaperMenu(x, y);
            } else if (entry) {
                this._onClick(entry, {
                    has_control_modifier: () => message.control,
                    type: () => Clutter.EventType.BUTTON_RELEASE,
                    get_coords: () => [x, y],
                    get_time: () => message.time,
                });
            } else if (!message.control) {
                this._lastClick = null;
                this._setSelection(new Set());
            }
            break;
        case 'key':
            if (message.symbol === Clutter.KEY_Escape && this._desktopMarquee) {
                this._endDesktopMarquee(false);
                break;
            }
            this._handleDesktopKey({
                get_key_symbol: () => message.symbol,
                get_state: () => message.flags,
                get_time: () => message.time,
                has_control_modifier: () => !!(message.flags & Clutter.ModifierType.CONTROL_MASK),
                has_shift_modifier: () => !!(message.flags & Clutter.ModifierType.SHIFT_MASK),
            }, true);
            break;
        case 'marquee-start':
            this._lastClick = null;
            this._desktopMarquee = {x, y, selection: this._selectedNames, additive: message.control};
            this._layer.set_child_above_sibling(this._marquee, null);
            this._marquee.show();
            break;
        case 'marquee-move':
        case 'marquee-end':
            if (this._desktopMarquee)
                this._updateMarquee(this._desktopMarquee, x, y);
            if (message.type === 'marquee-end')
                this._endDesktopMarquee(true);
            break;
        case 'drag-start':
            this._lastClick = null;
            this._desktopDragNames = message.names;
            this._setSelection(new Set(message.names));
            break;
        case 'hover': {
            const hovered = this._desktopEntryAt(x, y, this._desktopDragNames ?? []);
            const local = this._desktopDragNames;
            const isFileDrop = !local || !local.some(name => name.startsWith('/'));
            const isTarget = hovered?.isDirectory || hovered?.name === TRASH_SHORTCUT;
            this._setDesktopDropTarget(isFileDrop && isTarget && !(local && message.shift) ? hovered : null);
            break;
        }
        case 'drag-end':
            this._desktopDragNames = null;
            this._setDesktopDropTarget(null);
            break;
        case 'hover-clear':
            this._setDesktopDropTarget(null);
            break;
        case 'drop':
            this._receiveDesktopDrop(message, x, y);
            break;
        }
    }

    _endDesktopMarquee(keep) {
        if (!this._desktopMarquee)
            return;
        if (!keep)
            this._setSelection(this._desktopMarquee.selection);
        this._marquee.hide();
        this._desktopMarquee = null;
    }

    _openWallpaperMenu(x, y) {
        const wallpaper = this._background.get_children().find(actor =>
            actor instanceof Meta.BackgroundActor && actor._backgroundMenu);
        if (!wallpaper)
            return;
        Main.layoutManager.setDummyCursorGeometry(x, y, 0, 0);
        wallpaper._backgroundMenu.open();
    }

    _setDesktopDropTarget(target) {
        if (target === this._desktopDropTarget)
            return;
        this._desktopDropTarget?.button.remove_style_pseudo_class('drop-target');
        this._desktopDropTarget = target;
        target?.button.add_style_pseudo_class('drop-target');
    }

    _receiveDesktopDrop(message, x, y) {
        this._setDesktopDropTarget(null);
        const modifiers = global.get_pointer()[2];
        const copy = message.control || !!(modifiers & Clutter.ModifierType.CONTROL_MASK);
        const arrange = message.shift || !!(modifiers & Clutter.ModifierType.SHIFT_MASK);
        const origin = message.origin;
        const target = this._desktopEntryAt(x, y, origin?.names ?? []);
        if (origin) {
            const items = this._desktopItems.filter(item => item.slot && origin.names.includes(item.name));
            if (items.length !== origin.names.length)
                return;
            if (!arrange && items.every(item => !item.shortcut) && this._dropFilesOnTarget(items, target, copy))
                return;
            if (this._isManualMode())
                this._dropItems(items, message.x - origin.x, message.y - origin.y);
        } else {
            const files = message.uris.map(uri => Gio.File.new_for_uri(uri));
            if (target?.name === TRASH_SHORTCUT)
                this._runFileOperation(t('Could not move files to Trash'), request => this._trashFiles(files, request));
            else
                this._runFileOperation(t('Could not receive files'), request => this._copyToDesktop(
                    files, false, request, target?.isDirectory ? target.file : this._directory));
        }
    }

    _dropFilesOnTarget(items, target, copy) {
        if (target?.name === TRASH_SHORTCUT) {
            this._runFileOperation(t('Could not move files to Trash'), request => this._trashSelection(items, request));
            return true;
        }
        if (target?.isDirectory) {
            this._runFileOperation(copy ? t('Could not copy files') : t('Could not move files'),
                request => this._dropIntoFolder(items, target, copy, request));
            return true;
        }
        return false;
    }

    _addDesktopMenus() {
        if (!this._directory)
            return;

        for (const actor of this._background.get_children()) {
            // Shell installs the wallpaper menu after adding the background actor.
            const menu = actor instanceof Meta.BackgroundActor && actor._backgroundMenu;
            if (!menu || this._desktopMenus.has(actor))
                continue;

            const section = new PopupMenu.PopupMenuSection();
            section.addAction(t('New Folder…'), () => {
                menu.close();
                this._showNameDialog(t('New Folder'), t('New Folder'), t('Create'), async (name, request) => {
                    const folder = this._directory.get_child(name);
                    await folder.make_directory_async(GLib.PRIORITY_DEFAULT, request);
                    return folder;
                });
            });
            section.addAction(t('Add Application Shortcut…'), () => {
                menu.close();
                this._showShortcutPicker();
            });
            const trash = section.addAction(t('Show Trash'), () => {
                this._settings.set_boolean('show-trash', true);
                menu.close();
            });
            const submenu = new PopupMenu.PopupSubMenuMenuItem(t('Sort By'));
            section.addMenuItem(submenu);
            const choices = SORT_OPTIONS.map(([key, label]) => {
                const item = submenu.menu.addAction(label, () => {
                    this._settings.set_string('sort-by', key);
                    menu.close();
                });
                return [key, item];
            });
            const paste = section.addAction(t('Paste'), () => this._pasteFromClipboard());
            const arrange = section.addAction(t('Clean Up'), () => {
                this._arrangeOnce('name');
                menu.close();
            });
            const arrangeBy = new PopupMenu.PopupSubMenuMenuItem(t('Clean Up By'));
            section.addMenuItem(arrangeBy);
            for (const [key, label] of SORT_OPTIONS) {
                if (key !== 'manual' && key !== 'free') {
                    arrangeBy.menu.addAction(label, () => {
                        this._arrangeOnce(key);
                        menu.close();
                    });
                }
            }
            section.addAction(t('Show View Options…'), () => {
                menu.close();
                this._showViewOptions();
            });
            const separator = new PopupMenu.PopupSeparatorMenuItem();
            menu.actor.add_style_class_name('macdesktop-context-menu');
            menu.addMenuItem(section, 0);
            menu.addMenuItem(separator, 1);
            menu.connectObject('open-state-changed', (_menu, open) => {
                if (open) {
                    trash.visible = !this._settings.get_boolean('show-trash');
                    const mime = St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD);
                    paste.visible = mime.includes(COPIED_FILES) || mime.includes('text/uri-list');
                    const sortBy = this._settings.get_string('sort-by');
                    arrange.visible = this._isManualMode(sortBy);
                    arrangeBy.visible = arrange.visible;
                    for (const [key, item] of choices)
                        item.setOrnament(key === sortBy ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
                }
            }, section);
            const destroyId = menu.connect('destroy', () => this._desktopMenus.delete(actor));
            this._desktopMenus.set(actor, {menu, section, separator, destroyId});
        }
    }

    _removeDesktopMenu(actor) {
        const items = this._desktopMenus.get(actor);
        if (!items)
            return;
        this._desktopMenus.delete(actor);
        items.menu.disconnect(items.destroyId);
        items.menu.disconnectObject(items.section);
        items.menu.actor.remove_style_class_name('macdesktop-context-menu');
        items.section.destroy();
        items.separator.destroy();
    }

    _readViewOptions() {
        this._iconSize = this._settings.get_int('icon-size');
        this._gridGap = this._settings.get_int('grid-gap');
        this._labelSize = this._settings.get_int('label-size');
        this._labelOnRight = this._settings.get_boolean('label-on-right');
        this._showPreviews = this._settings.get_boolean('show-icon-previews');
        this._useSystemFolderIcons = this._settings.get_boolean('use-system-folder-icons');
        this._tileWidth = this._labelOnRight ? this._iconSize + 110 : Math.max(112, this._iconSize + 24);
        this._tileHeight = this._iconSize + (this._labelOnRight ? 16 : this._labelSize + 20);
    }

    _applyViewOptions() {
        this._endDrag(false);
        this._readViewOptions();
        for (const entry of this._desktopItems)
            this._styleEntry(entry);
        this._queueLayout();
    }

    _styleEntry({button, image, themedFolder, iconCell, aliasBadge, label, labelRow, content, baseIcon,
        previewIcon, isDirectory, shortcut}) {
        button.set_size(this._tileWidth, this._tileHeight);
        const size = this._iconSize;
        iconCell.set_size(size + 14, size + 8);
        aliasBadge?.set_position(6, size - 10);
        if (isDirectory) {
            image.visible = !this._useSystemFolderIcons;
            themedFolder.visible = this._useSystemFolderIcons;
            themedFolder.icon_size = size;
            const height = Math.round(size * 0.75);
            const [tab, back, front] = image.get_children();
            image.set_size(size, height);
            tab.set_position(0, 0);
            tab.set_size(Math.round(size * 0.42), Math.round(height * 0.28));
            back.set_position(0, Math.round(height * 0.12));
            back.set_size(size, height - back.y);
            front.set_position(0, Math.round(height * 0.29));
            front.set_size(size, height - front.y);
        } else {
            const preview = this._showPreviews ? previewIcon : null;
            image.icon_size = preview || shortcut ? size : Math.round(size * 0.94);
            image.gicon = preview ?? baseIcon;
        }
        label.set_style(`font-size: ${this._labelSize}px;`);
        content.orientation = this._labelOnRight ? Clutter.Orientation.HORIZONTAL : Clutter.Orientation.VERTICAL;
        labelRow.x_align = this._labelOnRight ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER;
        labelRow.y_align = Clutter.ActorAlign.CENTER;
        labelRow.x_expand = this._labelOnRight;
        label.y_align = Clutter.ActorAlign.CENTER;
    }

    _showViewOptions() {
        this._viewDialog?.destroy();
        const dialog = new ModalDialog.ModalDialog();
        this._viewDialog = dialog;
        dialog.connect('destroy', () => {
            this._viewDialog = null;
        });

        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'macdesktop-view-options',
        });
        content.add_child(new St.Label({text: t('Show View Options'), style_class: 'macdesktop-view-title'}));
        for (const [key, title, min, max] of VIEW_RANGES) {
            const current = this._settings.get_int(key);
            const description = new St.Label({text: `${title} · ${current} px`});
            const slider = new Slider((current - min) / (max - min));
            slider.accessible_name = title;
            slider.x_expand = true;
            slider.connect('notify::value', () => {
                const value = Math.round(min + slider.value * (max - min));
                this._settings.set_int(key, value);
                description.text = `${title} · ${value} px`;
            });
            content.add_child(description);
            content.add_child(slider);
        }

        for (const [key, title] of VIEW_TOGGLES) {
            const toggle = new St.Button({
                label: title,
                style_class: 'button macdesktop-view-toggle',
                toggle_mode: true,
                checked: this._settings.get_boolean(key),
                can_focus: true,
            });
            toggle.connect('notify::checked', () => this._settings.set_boolean(key, toggle.checked));
            content.add_child(toggle);
        }
        dialog.contentLayout.add_child(content);
        dialog.setButtons([{label: t('Done'), action: () => dialog.close(), default: true, key: Clutter.KEY_Escape}]);
        if (!dialog.open())
            dialog.destroy();
    }

    _isManualMode(mode = this._settings.get_string('sort-by')) {
        return mode === 'manual' || mode === 'free';
    }

    _arrangeOnce(sortBy) {
        const free = this._settings.get_string('sort-by') === 'free';
        if (!this._isManualMode())
            return;
        const entries = [...this._sortedEntries(sortBy), ...this._shortcuts];
        const slots = this._gridSlots.values();
        const positions = new Map();
        for (const entry of entries) {
            const slot = slots.next().value;
            if (!slot)
                break;
            positions.set(entry.name, free ? this._freeOffset(slot) : [slot.column, slot.row]);
        }
        this._savePositions(positions, this._settings, free ? 'free-positions' : 'manual-positions');
    }

    _sortEntries() {
        this._entries = this._sortedEntries(this._settings.get_string('sort-by'));
    }

    _sortedEntries(sortBy) {
        return this._entries.toSorted((a, b) => {
            if (sortBy === 'kind') {
                const kindOrder = Number(b.isDirectory) - Number(a.isDirectory) || a.kind.localeCompare(b.kind);
                if (kindOrder)
                    return kindOrder;
            }
            if (sortBy === 'modified' && a.modified !== b.modified)
                return b.modified - a.modified;
            if (sortBy === 'size' && a.size !== b.size)
                return b.size - a.size;
            return GLib.utf8_collate(a.displayName, b.displayName) || a.name.localeCompare(b.name);
        });
    }

    _watchObstacle(actor) {
        if (actor instanceof Meta.BackgroundActor) {
            this._queueLayout();
            return;
        }
        if (actor === this._layer || !actor.reactive)
            return;
        this._obstacles.add(actor);
        actor.connectObject('notify::allocation', () => this._queueLayout(),
            'notify::visible', () => this._queueLayout(), this);
        this._queueLayout();
    }

    _unwatchObstacle(actor) {
        this._removeDesktopMenu(actor);
        if (!this._obstacles.delete(actor))
            return;
        actor.disconnectObject(this);
        this._queueLayout();
    }

    _queueLayout() {
        if (this._layoutId)
            return;
        this._layoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutId = 0;
            this._addDesktopMenus();
            this._layoutEntries();
            return GLib.SOURCE_REMOVE;
        });
    }

    _handleDesktopKey(event, fromDesktopInput = false) {
        const stage = global.stage;
        const focus = stage.get_key_focus();
        if (!this._directory || this._nameDialog || this._viewDialog || this._quickLook || this._infoDialog ||
            this._shortcutPicker ||
            Main.overview.visible ||
            (global.display.focus_window && global.display.focus_window !== this._desktopInputWindow) ||
            stage.get_grab_actor() ||
            (!fromDesktopInput && focus && focus !== stage && !this._layer.contains(focus)) ||
            (event.get_state() & (Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK)))
            return false;

        const symbol = event.get_key_symbol();
        const control = event.has_control_modifier();
        const shift = event.has_shift_modifier();
        const visible = this._desktopItems.filter(item => item.slot && item.button.mapped);
        const active = visible.filter(item => this._selectedNames.has(item.name));
        const selected = active.filter(item => !item.shortcut);
        const shortcut = active.find(item => item.shortcut);

        if (shortcut && !shift) {
            if ((!control && symbol === Clutter.KEY_Return) ||
                (control && (symbol === Clutter.KEY_o || symbol === Clutter.KEY_Down))) {
                this._openEntry(shortcut, event.get_time());
                return true;
            }
        }

        if (control && (symbol === Clutter.KEY_z || (shift && symbol === Clutter.KEY_Z))) {
            const history = shift ? this._history.redo : this._history.undo;
            if (this._fileOperationPending || (!this._history.pending && !history.length))
                return false;
            if (shift)
                this._redoGroup();
            else
                this._undoGroup();
            return true;
        }

        if (!shift && control) {
            switch (symbol) {
            case Clutter.KEY_a:
                this._setSelection(new Set(visible.filter(item => !item.shortcut).map(item => item.name)));
                return true;
            case Clutter.KEY_c:
                this._copySelection(selected);
                return selected.length > 0;
            case Clutter.KEY_v:
                this._pasteFromClipboard();
                return true;
            case Clutter.KEY_i:
                this._showFileInfo(selected);
                return selected.length > 0;
            case Clutter.KEY_d:
                if (!selected.length)
                    return false;
                this._runFileOperation(t('Could not duplicate the selection'), request =>
                    this._copyToDesktop(selected.map(item => item.file), true, request));
                return true;
            case Clutter.KEY_o:
            case Clutter.KEY_Down:
                this._openSelection(selected, event.get_time());
                return selected.length > 0;
            case Clutter.KEY_BackSpace:
                if (!selected.length)
                    return false;
                this._runFileOperation(t('Could not move files to Trash'), request => this._trashSelection(selected, request));
                return true;
            default:
                return false;
            }
        }

        if (control || shift)
            return false;
        if (symbol === Clutter.KEY_space && selected.length) {
            this._showQuickLook(selected);
            return true;
        }
        if ((symbol === Clutter.KEY_Return || symbol === Clutter.KEY_F2) && selected.length &&
            !this._fileOperationPending && !this._history.pending) {
            if (selected.length > 1)
                this._showBatchRenameDialog(selected);
            else
                this._showRenameDialog(selected[0]);
            return true;
        }
        if (symbol === Clutter.KEY_Delete && selected.length) {
            this._runFileOperation(t('Could not move files to Trash'), request => this._trashSelection(selected, request));
            return true;
        }

        const direction = {
            [Clutter.KEY_Left]: [-1, 0],
            [Clutter.KEY_Right]: [1, 0],
            [Clutter.KEY_Up]: [0, -1],
            [Clutter.KEY_Down]: [0, 1],
        }[symbol];
        if (!direction || !visible.length)
            return false;

        const current = visible.find(item => item.name === this._focusedName) ?? active[0];
        let next = visible[0];
        if (current) {
            const [horizontal, vertical] = direction;
            let closest = Infinity;
            next = current;
            for (const item of visible) {
                const dx = item.slot.x - current.slot.x;
                const dy = item.slot.y - current.slot.y;
                const forward = dx * horizontal + dy * vertical;
                const sideways = dx * vertical + dy * horizontal;
                const distance = Math.hypot(forward, sideways * 2);
                if (forward > 0 && distance < closest) {
                    closest = distance;
                    next = item;
                }
            }
        }
        this._lastClick = null;
        this._focusedName = next.name;
        this._setSelection(new Set([next.name]));
        next.button.grab_key_focus();
        return true;
    }

    _handleDragEvent(event) {
        const drag = this._drag;
        const type = event.type();
        if (!drag && type === Clutter.EventType.KEY_PRESS && this._handleDesktopKey(event))
            return Clutter.EVENT_STOP;
        if (!drag) {
            if (!this._directory || type !== Clutter.EventType.BUTTON_PRESS ||
                event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = event.get_coords();
            const target = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (!(target instanceof Meta.BackgroundActor) || target.get_parent() !== this._background)
                return Clutter.EVENT_PROPAGATE;

            this._lastClick = null;
            this._drag = {x, y, active: false, selection: this._selectedNames, additive: event.has_control_modifier()};
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape && drag.active) {
            this._endDrag(false);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE && event.get_button() === Clutter.BUTTON_PRIMARY) {
            if (!drag.entry) {
                if (drag.active)
                    this._updateMarquee(drag, ...event.get_coords());
                else if (!drag.additive)
                    this._setSelection(new Set());
            }
            this._endDrag(true, ...event.get_coords(), event.has_control_modifier(), event.has_shift_modifier());
            return drag.active || !drag.entry ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        if (type !== Clutter.EventType.MOTION)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = event.get_coords();
        const dx = x - drag.x;
        const dy = y - drag.y;
        const {dnd_drag_threshold: threshold} = Clutter.Settings.get_default();
        if (!drag.active && Math.max(Math.abs(dx), Math.abs(dy)) < threshold)
            return Clutter.EVENT_PROPAGATE;

        const {entry} = drag;
        if (!entry) {
            if (!drag.active) {
                drag.active = true;
                this._layer.set_child_above_sibling(this._marquee, null);
                this._marquee.show();
            }
            this._updateMarquee(drag, x, y);
            return Clutter.EVENT_STOP;
        }

        if (!drag.active) {
            drag.active = true;
            entry.button.fake_release();
            this._lastClick = null;
            if (!this._selectedNames.has(entry.name))
                this._setSelection(new Set([entry.name]));
            drag.items = this._desktopItems.filter(item =>
                item.slot && this._selectedNames.has(item.name));
            for (const item of drag.items) {
                item.button.opacity = 210;
                Shell.util_set_hidden_from_pick(item.button, true);
                this._layer.set_child_above_sibling(item.button, null);
            }
        }

        const target = event.has_shift_modifier() || entry.shortcut ? null : this._getPointerDropTarget(x, y, drag.items);
        if (target !== drag.target) {
            drag.target?.button.remove_style_pseudo_class('drop-target');
            drag.target = target;
            target?.button.add_style_pseudo_class('drop-target');
        }
        for (const {button} of drag.items) {
            button.translation_x = dx;
            button.translation_y = dy;
        }
        return Clutter.EVENT_STOP;
    }

    _endDrag(drop, x, y, copy = false, arrange = false) {
        const drag = this._drag;
        this._drag = null;
        if (!drag?.active)
            return;

        if (!drag.entry) {
            this._marquee.hide();
            if (!drop)
                this._setSelection(drag.selection);
            return;
        }

        drag.target?.button.remove_style_pseudo_class('drop-target');
        if (drop) {
            const target = arrange || drag.entry.shortcut ? null : this._getPointerDropTarget(x, y, drag.items);
            if (!this._dropFilesOnTarget(drag.items, target, copy) && this._isManualMode()) {
                const point = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
                if (point && (point instanceof Meta.BackgroundActor || this._layer.contains(point)))
                    this._dropItems(drag.items, x - drag.x, y - drag.y);
            }
        }
        for (const {button} of drag.items) {
            Shell.util_set_hidden_from_pick(button, false);
            button.translation_x = 0;
            button.translation_y = 0;
            button.opacity = 255;
        }
    }

    _getPointerDropTarget(x, y, moving) {
        const point = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        if (!point)
            return null;
        return this._desktopItems.find(item => (item.isDirectory || item.name === TRASH_SHORTCUT) && !moving.includes(item) &&
            item.button.contains(point)) ?? null;
    }

    async _dropIntoFolder(items, target, copy, request) {
        if (copy) {
            await this._copyToDesktop(items.map(item => item.file), false, request, target.file);
        } else {
            await this._moveFiles(items.map(item => [item.file, target.file.get_child(item.name)]), request);
            if (!request.is_cancelled()) {
                for (const item of items)
                    this._moveSavedPosition(item.name, null);
                this._setSelection(new Set([target.name]));
            }
        }

        if (!request.is_cancelled())
            Main.notify('Orbis Desktop', copy ? t('Copied to “{0}”.', target.displayName)
                : t('Moved to “{0}”.', target.displayName));
    }

    _updateMarquee(drag, x, y) {
        const left = Math.min(drag.x, x);
        const right = Math.max(drag.x, x);
        const top = Math.min(drag.y, y);
        const bottom = Math.max(drag.y, y);
        this._marquee.set_position(left, top);
        this._marquee.set_size(right - left, bottom - top);

        const names = drag.additive ? new Set([...drag.selection].filter(name => !name.startsWith('/'))) : new Set();
        for (const {name, slot, button} of this._entries) {
            if (button.mapped && slot && left < slot.x + this._tileWidth && right > slot.x &&
                top < slot.y + this._tileHeight && bottom > slot.y)
                names.add(name);
        }
        this._setSelection(names);
    }

    _savedPositions(settings = this._settings, key = 'manual-positions') {
        return new Map(Object.entries(settings.get_value(key).deep_unpack()));
    }

    _savePositions(positions, settings = this._settings, key = 'manual-positions') {
        settings.set_value(key, new GLib.Variant('a{s(ii)}', Object.fromEntries(positions)));
    }

    _moveSavedPosition(oldName, newName) {
        for (const key of POSITION_KEYS) {
            const positions = this._savedPositions(this._settings, key);
            const position = positions.get(oldName);
            if (!positions.delete(oldName))
                continue;
            if (newName)
                positions.set(newName, position);
            this._savePositions(positions, this._settings, key);
        }
    }

    _freeOffset(point) {
        return [point.x - this._workArea.x, point.y - this._workArea.y];
    }

    _overlapsTile(point, rect) {
        return point.x < rect.x + rect.width && point.x + this._tileWidth > rect.x &&
            point.y < rect.y + rect.height && point.y + this._tileHeight > rect.y;
    }

    _freePositionAllowed(point, occupied) {
        const area = this._workArea;
        return area && point.x >= area.x && point.y >= area.y &&
            point.x + this._tileWidth <= area.x + area.width &&
            point.y + this._tileHeight <= area.y + area.height &&
            !this._widgetRects.some(rect => this._overlapsTile(point, rect)) &&
            !occupied.some(slot => this._overlapsTile(point, {...slot, width: this._tileWidth, height: this._tileHeight}));
    }

    _dropFreeItems(items, dx, dy) {
        const entries = this._desktopItems;
        const occupied = entries.filter(item => item.slot && !items.includes(item)).map(item => item.slot);
        const targets = items.map(({slot}) => ({x: slot.x + Math.round(dx), y: slot.y + Math.round(dy)}));
        if (!targets.length || !targets.every(point => this._freePositionAllowed(point, occupied)))
            return;

        const positions = this._savedPositions(this._settings, 'free-positions');
        for (const entry of entries) {
            if (entry.slot)
                positions.set(entry.name, this._freeOffset(entry.slot));
        }
        for (const [index, item] of items.entries())
            positions.set(item.name, this._freeOffset(targets[index]));
        this._savePositions(positions, this._settings, 'free-positions');
    }

    _dropItems(items, dx, dy) {
        if (this._settings.get_string('sort-by') === 'free') {
            this._dropFreeItems(items, dx, dy);
            return;
        }

        const columnOffset = -Math.round(dx / (this._tileWidth + this._gridGap));
        const rowOffset = Math.round(dy / (this._tileHeight + this._gridGap));
        if (!items.length || (!columnOffset && !rowOffset))
            return;

        const moving = new Set(items);
        const entries = this._desktopItems;
        const occupied = new Map(entries.filter(item => item.slot && !moving.has(item))
            .map(item => [item.slot, item]));
        const targets = new Map();
        for (const item of items) {
            const {column, row} = item.slot;
            const target = this._gridSlots.get(`${column + columnOffset},${row + rowOffset}`);
            if (!target || (items.length > 1 && occupied.has(target)))
                return;
            targets.set(item, target);
        }

        const positions = this._savedPositions();
        for (const item of entries) {
            if (item.slot)
                positions.set(item.name, [item.slot.column, item.slot.row]);
        }
        for (const [item, target] of targets) {
            const occupant = occupied.get(target);
            if (occupant)
                positions.set(occupant.name, [item.slot.column, item.slot.row]);
            positions.set(item.name, [target.column, target.row]);
        }
        this._savePositions(positions);
    }

    _layoutEntries() {
        if (this._drag?.entry && this._drag.active)
            this._endDrag(false);
        const {primaryIndex, primaryMonitor} = Main.layoutManager;
        const area = primaryMonitor && Main.layoutManager.getWorkAreaForMonitor(primaryIndex);
        const obstacles = [...this._obstacles].filter(actor => actor.visible).map(actor => {
            const [x, y] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            return {x, y, width, height};
        });

        this._workArea = area;
        this._widgetRects = obstacles;
        const slots = new Map();
        if (area) {
            const right = area.x + area.width - EDGE_MARGIN;
            const bottom = area.y + area.height - EDGE_MARGIN;
            for (let column = 0, x = right - this._tileWidth; x >= area.x + EDGE_MARGIN;
                column++, x -= this._tileWidth + this._gridGap) {
                for (let row = 0, y = area.y + EDGE_MARGIN; y + this._tileHeight <= bottom;
                    row++, y += this._tileHeight + this._gridGap) {
                    if (obstacles.some(rect => this._overlapsTile({x, y}, rect)))
                        continue;
                    slots.set(`${column},${row}`, {x, y, column, row});
                }
            }
        }

        this._gridSlots = slots;
        const available = new Map(slots);
        const mode = this._settings.get_string('sort-by');
        const positions = this._isManualMode(mode) ? this._savedPositions() : new Map();
        const freePositions = mode === 'free' ? this._savedPositions(this._settings, 'free-positions') : new Map();
        const occupied = [];
        const entries = this._desktopItems;
        if (area && mode === 'free') {
            for (const entry of entries) {
                entry.slot = null;
                const position = freePositions.get(entry.name);
                if (!position)
                    continue;
                const point = {x: area.x + position[0], y: area.y + position[1]};
                if (this._freePositionAllowed(point, occupied)) {
                    entry.slot = point;
                    occupied.push(point);
                }
            }
            for (const [key, slot] of available) {
                if (!this._freePositionAllowed(slot, occupied))
                    available.delete(key);
            }
        }

        for (const entry of entries) {
            if (area && mode === 'free' && entry.slot)
                continue;
            const key = positions.get(entry.name)?.join(',');
            entry.slot = available.get(key) ?? null;
            available.delete(key);
        }

        const unassigned = available.values();
        for (const entry of entries) {
            entry.slot ??= unassigned.next().value ?? null;
            if (entry.slot) {
                entry.button.set_position(entry.slot.x, entry.slot.y);
                entry.button.show();
            } else {
                entry.button.hide();
            }
        }
        this._updateDesktopInput();
    }
}
