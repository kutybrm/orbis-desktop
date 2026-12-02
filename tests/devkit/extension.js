import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const wait = (ms = 350) => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
function check(ok, message) {
    if (!ok)
        throw new Error(message);
    console.log('MACDESKTOP PASS ' + message);
}

export default class TestRunner extends Extension {
    enable() {
        if (this._started)
            return;
        this._started = true;
        this.run().catch(error => {
            console.error('MACDESKTOP FAIL ' + error.message + ' ' + error.stack);
            global.context.terminate();
        });
    }

    disable() {}

    async run() {
        await wait(8500);
        const showDesktop = async () => {
            if (Main.overview.visible) {
                Main.overview.hide();
                await wait(850);
            }
        };
        await showDesktop();
        const manager = Main.extensionManager;
        const extension = manager.lookup('macdesktop@local').stateObj;
        extension._settings.set_string('sort-by', 'manual');
        await wait(300);
        const entry = name => extension._entries.find(item => item.name === name);
        const first = entry('aaa.txt');
        const second = entry('zzz-folder');
        const widgets = manager.lookup('liquidglass-widgets@local')?.stateObj;
        const clock = widgets?._widgets.get('clock-analog-enabled');
        if (GLib.getenv('MACDESKTOP_TEST_NO_WIDGETS') === '1')
            check(!widgets, 'the screenshot session has no LiquidGlass extension');
        const seat = Clutter.get_default_backend().get_default_seat();
        const pointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        const keyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const key = (keyval, state) => keyboard.notify_keyval(GLib.get_monotonic_time(), keyval, state);
        const move = (x, y) => pointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
        const button = (which, state) => pointer.notify_button(GLib.get_monotonic_time(), which, state);
        const center = actor => {
            const [x, y] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            return [x + width / 2, y + height / 2];
        };
        global.stage.connect('captured-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS || event.type() === Clutter.EventType.BUTTON_RELEASE)
                console.log('MACDESKTOP INPUT ' + [event.type(), ...event.get_coords(), Main.overview.visible]);
            return Clutter.EVENT_PROPAGATE;
        });
        const moveTo = async ([x, y]) => {
            for (let attempt = 0; attempt < 5; attempt++) {
                move(x - 2, y);
                move(x - 1, y);
                move(x, y);
                await wait(90);
                const [actualX, actualY] = global.get_pointer();
                if (Math.hypot(actualX - x, actualY - y) < 5)
                    return;
            }
        };
        const click = async (point, reached, control = false, which = Clutter.BUTTON_PRIMARY) => {
            for (let attempt = 0; attempt < 6 && !reached(); attempt++) {
                await showDesktop();
                await moveTo(point);
                if (control)
                    key(Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
                button(which, Clutter.ButtonState.PRESSED);
                await wait(65);
                move(point[0] - 1, point[1]);
                move(...point);
                button(which, Clutter.ButtonState.RELEASED);
                if (control)
                    key(Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
                await wait(300);
            }
        };
        const pick = ([x, y]) => global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        check(extension._iconSize === 64 && first.image.icon_size === 60 &&
            second.image.width === 64 && second.image.height === 48,
            'folders use a 64 by 48 silhouette and documents fit the shared icon scale');
        const inputActor = () => extension._desktopInputWindow?.get_compositor_private();
        const onDesktopInput = point => {
            const target = pick(point);
            return target && inputActor()?.contains(target);
        };
        const onWallpaper = point => pick(point) instanceof Meta.BackgroundActor || onDesktopInput(point);
        const wallpaperAt = point => extension._background.get_children().find(actor =>
            actor instanceof Meta.BackgroundActor && actor._backgroundMenu &&
            actor.get_transformed_position().every((coordinate, index) => coordinate <= point[index]) &&
            actor.get_transformed_size().every((size, index) =>
                point[index] < actor.get_transformed_position()[index] + size));
        const native = GLib.getenv('MACDESKTOP_TEST_SHELL_INPUT') !== '1';
        if (native) {
            for (let attempt = 0; attempt < 28 && !onDesktopInput(center(first.button)); attempt++)
                await wait(150);
            check(onDesktopInput(center(first.button)) && onDesktopInput(center(second.button)),
                'both icons receive native desktop input');
        } else {
            check(pick(center(first.button)) === first.button && pick(center(second.button)) === second.button,
                'both icons receive pointer input');
        }

        if (GLib.getenv('MACDESKTOP_TEST_PREFS') === '1') {
            await this._testPreferencesWindow(extension, click);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        const language = GLib.getenv('MACDESKTOP_TEST_LANGUAGE');
        if (language) {
            await this._testLocalization(extension, first, second, clock, language, center, click, pick);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        if (GLib.getenv('MACDESKTOP_TEST_TRANSFER') === '1') {
            await this._testNativeTransfers(extension, first, second, clock, moveTo, move, button, center, pick, click);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        if (GLib.getenv('MACDESKTOP_TEST_QUICK_LOOK') === '1') {
            await this._testQuickLook(extension, first, second, clock, center, click, key);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        if (GLib.getenv('MACDESKTOP_TEST_FILE_INFO') === '1') {
            await this._testFileInfo(manager, extension, first, second, clock, center, click, key);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        if (GLib.getenv('MACDESKTOP_TEST_MEDIA') === '1') {
            await this._testMedia(extension, clock, center, click, key);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        if (GLib.getenv('MACDESKTOP_TEST_SHORTCUTS') === '1') {
            await this._testShortcuts(manager, extension, first, clock, center, click, moveTo, move, button);
            manager.disableExtension('macdesktop@local');
            await wait();
            console.log('MACDESKTOP DONE');
            global.context.terminate();
            return;
        }

        const capture = async name => {
            if (GLib.getenv('MACDESKTOP_CAPTURE') !== '1')
                return;
            const directory = GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG'));
            const file = Gio.File.new_for_path(GLib.build_filenamev([directory, name + '.png']));
            const stream = file.create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        };
        const labelStyleMatches = entry => {
            const theme = entry.label.get_theme_node();
            const font = theme.get_font();
            const shadow = theme.get_text_shadow();
            return font.get_family().includes('Adwaita Sans') && font.get_weight() === 600 &&
                shadow && shadow.yoffset > 0 && shadow.blur > 0;
        };
        const drag = async (start, end, inFlight) => {
            await showDesktop();
            await moveTo(start);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
            await wait(75);
            for (let step = 1; step <= 8; step++) {
                const progress = step / 8;
                move(start[0] + (end[0] - start[0]) * progress, start[1] + (end[1] - start[1]) * progress);
                await wait(32);
            }
            await inFlight();
            move(end[0] - 1, end[1]);
            move(...end);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            await wait();
        };
        Main.overview.hide();
        await wait(550);
        check(extension._labelSize === 13 && labelStyleMatches(first) && labelStyleMatches(second),
            'file and folder labels share the default font and soft drop shadow');
        await capture('icon-labels');
        await click(center(first.button), () => first.button.checked);
        check(first.button.checked && !second.button.checked, 'single click selects one icon');
        await click(center(second.button), () => first.button.checked && second.button.checked, true);
        check(first.button.checked && second.button.checked, 'Ctrl-click adds to the selection');
        await click(center(first.button), () => !first.button.checked && second.button.checked, true);
        check(!first.button.checked && second.button.checked, 'Ctrl-click removes from the selection');

        const left = Math.min(first.slot.x, second.slot.x);
        const top = Math.min(first.slot.y, second.slot.y);
        const right = Math.max(first.slot.x, second.slot.x) + first.button.width;
        const bottom = Math.max(first.slot.y, second.slot.y) + first.button.height;
        const corners = [[left - 8, top - 8], [left - 16, top - 8], [left - 8, top - 16],
            [right + 8, bottom + 8], [right + 8, bottom + 16]];
        const start = corners.find(onWallpaper);
        check(start, 'the selection rectangle starts on blank wallpaper');
        const end = start[0] < left ? [right - 3, bottom - 3] : [left + 3, top + 3];
        await drag(start, end, async () => {
            check(extension._marquee.visible && !extension._marquee.reactive &&
                first.button.checked && second.button.checked, 'the live selection box selects both icons');
            await capture('selection');
        });
        check(!extension._marquee.visible && first.button.checked && second.button.checked,
            'releasing the pointer retains selection and hides the box');
        await click(start, () => !extension._selectedNames.size);
        check(!extension._selectedNames.size, 'a blank click clears selection');

        await click(center(first.button), () => first.button.checked);
        await click(center(second.button), () => second.button.checked, true);
        const items = [first, second];
        const origins = items.map(item => item.slot);
        const occupied = new Set(extension._desktopItems.filter(item => !items.includes(item)).map(item => item.slot));
        const targets = [...extension._gridSlots.values()].filter(slot => slot !== origins[0]).map(slot => {
            const dc = slot.column - origins[0].column;
            const dr = slot.row - origins[0].row;
            return origins.map(origin => extension._gridSlots.get(`${origin.column + dc},${origin.row + dr}`));
        }).find(slots => slots.every(slot => slot && !occupied.has(slot)));
        check(targets, 'there is space for both icons to move together');
        const [x, y] = center(first.button);
        await drag([x, y], [x + targets[0].x - origins[0].x, y + targets[0].y - origins[0].y], () => {
            check(native ? extension._desktopDragNames?.length === 2 : extension._drag?.items?.length === 2 &&
                first.button.translation_x === second.button.translation_x &&
                first.button.translation_y === second.button.translation_y, 'both icons travel together');
        });
        check(items.every((item, index) => item.slot.x === targets[index].x && item.slot.y === targets[index].y),
            'group drop preserves the relative layout');

        const wallpaperPoint = [[640, 400], [640, 320], [480, 400], [610, 525]]
            .find(onWallpaper);
        check(wallpaperPoint, 'a blank wallpaper menu target is available');
        const openDesktopMenu = async () => {
            const menuAtPoint = () => wallpaperAt(wallpaperPoint)?._backgroundMenu;
            await click(wallpaperPoint, () => menuAtPoint()?.isOpen, false, Clutter.BUTTON_SECONDARY);
            const desktopMenu = menuAtPoint();
            check(desktopMenu?.isOpen && desktopMenu.actor.has_style_class_name('macdesktop-context-menu'),
                'blank wallpaper uses the MacDesktop menu style');
            return extension._desktopMenus.get(wallpaperAt(wallpaperPoint)).section;
        };
        const item = (menu, label) => menu._getMenuItems().find(option => option.label?.text === label);
        const section = await openDesktopMenu();
        const sort = item(section, 'Sırala');
        check(item(sort.menu, 'Izgaraya Yapış') && item(sort.menu, 'Elle'), 'the menu distinguishes snapped and free layout');
        await capture('desktop-menu');
        const arrangeBy = item(section, 'Ölçüte Göre Düzenle');
        arrangeBy.activate(null);
        item(arrangeBy.menu, 'Boyut').activate(null);
        await wait(450);
        check(extension._settings.get_string('sort-by') === 'manual' &&
            entry('extra.txt').slot === extension._gridSlots.values().next().value,
            'one-time size arrangement moves the largest file first without changing the mode');
        const snapped = [first.slot.x, first.slot.y];

        const activeSort = item(await openDesktopMenu(), 'Sırala');
        activeSort.activate(null);
        item(activeSort.menu, 'Elle').activate(null);
        await wait(450);
        check(extension._settings.get_string('sort-by') === 'free' &&
            first.slot.x === snapped[0] && first.slot.y === snapped[1], 'free mode starts from the stored snapped coordinates');
        await click(wallpaperPoint, () => !extension._selectedNames.size);
        await click(center(first.button), () => first.button.checked);
        const occupiedFree = extension._desktopItems.filter(other => other !== first).map(other => other.slot);
        const distance = Math.max(11, Clutter.Settings.get_default().dnd_drag_threshold + 2);
        const offset = [[distance, 0], [-distance, 0], [0, distance], [0, -distance]].find(([dx, dy]) =>
            extension._freePositionAllowed({x: first.slot.x + dx, y: first.slot.y + dy}, occupiedFree));
        check(offset, 'a free position is available away from a grid line');
        const freeStart = center(first.button);
        await drag(freeStart, freeStart.map((coordinate, index) => coordinate + offset[index]), () => {
            check(native ? extension._desktopDragNames?.includes(first.name) : extension._drag?.active,
                'a free icon is movable with the pointer');
        });
        check(first.slot.x === snapped[0] + offset[0] && first.slot.y === snapped[1] + offset[1] &&
            extension._savedPositions(extension._settings, 'free-positions').has(first.name),
            'free placement saves the exact coordinates outside the grid');
        extension._settings.set_string('sort-by', 'size');
        await wait();
        check(extension._entries[0].name === 'extra.txt', 'automatic size sort places the largest file first');
        extension._settings.set_string('sort-by', 'manual');
        await wait();
        check(first.slot.x === snapped[0] && first.slot.y === snapped[1],
            'returning to snap mode retains its independently stored positions');

        const path = name => GLib.build_filenamev([GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP), name]);
        const exists = name => GLib.file_test(path(name), GLib.FileTest.EXISTS);
        const menuItem = () => extension._menu._getMenuItems().find(item => item.label?.text === 'Seçimle Yeni Klasör…');

        const slot = name => {
            const {column, row} = entry(name).slot;
            return [column, row].join(',');
        };
        const original = [slot('aaa.txt'), slot('zzz-folder')];
        const group = async (name, firstName, secondName) => {
            const file = entry(firstName).button;
            const folder = entry(secondName).button;
            if (!file.checked)
                await click(center(file), () => file.checked);
            if (!folder.checked)
                await click(center(folder), () => folder.checked && file.checked, true);
            await click(center(file), () => extension._menu?.isOpen, false, Clutter.BUTTON_SECONDARY);
            check(menuItem() && extension._menu.actor.has_style_class_name('macdesktop-context-menu'),
                'icon right-click opens the styled menu and grouping command');
            if (name === 'Birinci')
                await capture('icon-menu');
            menuItem().activate(null);
            await wait(400);
            const dialog = extension._nameDialog;
            const [, input] = dialog.contentLayout.get_first_child().get_children();
            input.text = name;
            input.clutter_text.emit('activate');
            await wait(1000);
            check(exists(name + '/' + firstName) && exists(name + '/' + secondName) &&
                !exists(firstName) && !exists(secondName), 'two selected items moved into ' + name);
        };
        const shortcut = async (redo = false) => {
            key(Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
            if (redo)
                key(Clutter.KEY_Shift_L, Clutter.KeyState.PRESSED);
            key(Clutter.KEY_z, Clutter.KeyState.PRESSED);
            await wait(75);
            key(Clutter.KEY_z, Clutter.KeyState.RELEASED);
            if (redo)
                key(Clutter.KEY_Shift_L, Clutter.KeyState.RELEASED);
            key(Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
            await wait(1000);
        };

        const reload = async (undoCount, redoCount) => {
            const old = extension._history;
            const stored = JSON.parse(extension._settings.get_string('group-history'));
            check(stored.undo.length === undoCount && stored.redo.length === redoCount, 'both history branches are written to GSettings');
            manager.disableExtension('macdesktop@local');
            await wait(600);
            check(clock.mapped, 'LiquidGlass stays mapped while MacDesktop is disabled');
            manager.enableExtension('macdesktop@local');
            await wait(1150);
            check(extension._history !== old && extension._history.undo.length === undoCount &&
                extension._history.redo.length === redoCount, 're-enable reconstructs both history branches from settings');
            Main.overview.hide();
            await wait(350);
        };

        await group('Birinci', 'aaa.txt', 'zzz-folder');
        await group('Ikinci', 'Birinci', 'extra.txt');
        check(exists('Ikinci/Birinci/zzz-folder/child.txt') && extension._history.undo.length === 2,
            'two dependent grouping operations are recorded');

        await shortcut();
        check(!exists('Ikinci') && exists('Birinci/aaa.txt') && exists('extra.txt') &&
            extension._history.undo.length === 1, 'first Ctrl+Z undoes only the newer grouping');
        await reload(1, 1);
        await shortcut();
        check(!exists('Birinci') && exists('aaa.txt') && exists('zzz-folder/child.txt') &&
            slot('aaa.txt') === original[0] && slot('zzz-folder') === original[1] &&
            extension._history.redo.length === 2, 'second Ctrl+Z restores the earlier grouping and its icon positions');

        await reload(0, 2);
        await shortcut(true);
        check(exists('Birinci/aaa.txt') && !exists('Ikinci') &&
            extension._history.redo.length === 1, 'first Ctrl+Shift+Z replays the earlier grouping');
        await reload(1, 1);
        GLib.mkdir_with_parents(path('Ikinci'), 0o755);
        await wait(450);
        await shortcut(true);
        check(exists('Birinci/aaa.txt') && exists('extra.txt') && !exists('Ikinci/Birinci') &&
            extension._history.redo.length === 1, 'failed redo leaves the next history entry available for retry');
        Gio.File.new_for_path(path('Ikinci')).delete(null);
        await wait(500);
        await shortcut(true);
        check(exists('Ikinci/Birinci/zzz-folder/child.txt') && exists('Ikinci/extra.txt') &&
            extension._history.redo.length === 0, 'second redo succeeds with the recreated original folder identity');

        await shortcut();
        await group('YeniDal', 'Birinci', 'extra.txt');
        await shortcut(true);
        check(exists('YeniDal/Birinci/aaa.txt') && !exists('Ikinci') &&
            extension._history.redo.length === 0 && extension._history.undo.length === 2,
            'a fresh grouping clears the redo branch and keeps older undo entries');

        const activeSection = await openDesktopMenu();
        item(activeSection, 'Görünüm Seçenekleri…').activate(null);
        await wait(450);
        const dialog = extension._viewDialog;
        check(dialog?.mapped, 'desktop menu opens the View Options dialog');
        const [, , iconSlider, , gapSlider, , labelSlider, rightToggle, previewToggle, folderToggle] =
            dialog.contentLayout.get_first_child().get_children();
        iconSlider.value = (80 - 32) / (112 - 32);
        gapSlider.value = 18 / 36;
        labelSlider.value = (14 - 10) / (18 - 10);
        rightToggle.checked = true;
        await wait(450);
        const grouped = entry('YeniDal');
        check(grouped.image.width === 80 && grouped.image.height === 60 && grouped.button.width === 190 &&
            grouped.content.orientation === Clutter.Orientation.HORIZONTAL &&
            extension._gridGap === 18 && grouped.label.get_style().includes('14px'),
            'icon size, label size and position, and spacing apply live');
        await capture('view-options');

        const previewPath = path('preview.png');
        GLib.file_set_contents(previewPath, GLib.base64_decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgKP//v5wBAApBAu0puf5HAAAAAElFTkSuQmCC'));
        await wait(850);
        check(entry('preview.png')?.image.gicon instanceof Gio.FileIcon && entry('preview.png').image.icon_size === 80,
            'image previews use the full icon envelope without applying the document scale');
        previewToggle.checked = false;
        check(entry('preview.png').image.gicon instanceof Gio.ThemedIcon, 'preview toggle restores the themed file icon');
        const themedGroup = entry('YeniDal');
        check(labelStyleMatches(entry('preview.png')), 'image labels use the same typography and shadow');
        check(themedGroup.image.visible && !themedGroup.themedFolder.visible, 'custom folders are the default');
        folderToggle.checked = true;
        check(!themedGroup.image.visible && themedGroup.themedFolder.visible &&
            themedGroup.themedFolder.icon_name === 'folder' && themedGroup.themedFolder.icon_size === 80 &&
            themedGroup.button.checked && labelStyleMatches(themedGroup),
            'system folder toggle preserves selection and the shared label style');
        await capture('system-folder-icons');
        dialog.close();
        await wait(500);
        await reload(2, 0);
        check(extension._iconSize === 80 && extension._gridGap === 18 && extension._labelOnRight &&
            extension._labelSize === 14 && !extension._showPreviews, 'all view preferences survive re-enable');
        check(entry('YeniDal').themedFolder.visible && !entry('YeniDal').image.visible,
            'system folder preference survives re-enable');
        for (const key of ['icon-size', 'grid-gap', 'label-size', 'label-on-right', 'show-icon-previews',
            'use-system-folder-icons'])
            extension._settings.reset(key);
        check(entry('YeniDal').image.visible && !entry('YeniDal').themedFolder.visible,
            'turning the option off restores the custom folder');
        await wait(600);

        const desktop = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
        const fileA = 'calisma.txt';
        const fileB = 'klasor';
        GLib.file_set_contents(path(fileA), 'text');
        GLib.mkdir_with_parents(path(fileB), 0o755);
        GLib.file_set_contents(path(fileB + '/child.txt'), 'nested');
        await wait(900);
        const press = async (symbol, control = false) => {
            if (control)
                key(Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
            key(symbol, Clutter.KeyState.PRESSED);
            await wait(75);
            key(symbol, Clutter.KeyState.RELEASED);
            if (control)
                key(Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
            await wait(500);
        };
        await press(Clutter.KEY_Down);
        check(extension._selectedNames.size === 1 &&
            extension._layer.contains(global.stage.get_key_focus()), 'an arrow key selects and focuses a desktop icon');
        await press(Clutter.KEY_a, true);
        check(extension._entries.filter(entry => entry.button.mapped).every(entry => entry.button.checked),
            'Ctrl+A selects all visible icons');

        await click(center(entry(fileA).button), () => extension._selectedNames.size === 1 && entry(fileA).button.checked);
        await click(center(entry(fileA).button), () => extension._menu?.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(item(extension._menu, 'Birlikte Aç')?.menu._getMenuItems().length,
            'a text file offers compatible applications under Open With');
        extension._menu.close();
        await wait();
        await click(center(entry(fileB).button), () => extension._selectedNames.size === 2 && entry(fileB).button.checked, true);
        await press(Clutter.KEY_c, true);
        const clipboard = St.Clipboard.get_default();
        const type = St.ClipboardType.CLIPBOARD;
        const mime = 'x-special/gnome-copied-files';
        const clipboardText = await new Promise(resolve => clipboard.get_content(type, mime, (_clipboard, bytes) =>
            resolve(bytes ? new TextDecoder().decode(bytes.get_data()) : '')));
        check(clipboardText.startsWith('copy\n') && clipboardText.includes('/' + fileA) &&
            clipboardText.includes('/' + fileB), 'Ctrl+C writes both paths in GNOME file clipboard format');

        await press(Clutter.KEY_d, true);
        await wait(800);
        check(exists('calisma kopyası.txt') && exists('klasor kopyası/child.txt') &&
            exists(fileA) && exists(fileB), 'Ctrl+D duplicates the file and the folder tree');
        await click(center(entry(fileA).button), () => extension._selectedNames.size === 1 && entry(fileA).button.checked);
        await click(center(entry(fileB).button), () => extension._selectedNames.size === 2 && entry(fileB).button.checked, true);
        await press(Clutter.KEY_F2);
        const rename = extension._nameDialog;
        check(rename?.mapped, 'F2 opens the batch rename dialog for multiple items');
        const [, input, message] = rename.contentLayout.get_first_child().get_children();
        input.text = 'test-';
        GLib.file_set_contents(path('test-' + fileA), 'conflict');
        await wait(500);
        input.clutter_text.emit('activate');
        await wait(700);
        check(message.visible && exists(fileA) && exists(fileB) && !exists('test-' + fileB),
            'a name conflict rolls back any partial batch rename');
        Gio.File.new_for_path(path('test-' + fileA)).delete(null);
        input.clutter_text.emit('activate');
        await wait(800);
        check(!exists(fileA) && !exists(fileB) && exists('test-' + fileA) &&
            exists('test-' + fileB + '/child.txt'), 'batch rename applies the prefix to both original items');

        const external = Gio.File.new_for_path(desktop).get_parent().get_child('aktar.txt');
        GLib.file_set_contents(external.get_path(), 'outside desktop');
        clipboard.set_content(type, mime,
            new GLib.Bytes(new TextEncoder().encode('copy\n' + external.get_uri())));
        await press(Clutter.KEY_v, true);
        await wait(700);
        check(exists('aktar.txt') && external.query_exists(null), 'Ctrl+V copies a file from outside the desktop');
        if (GLib.getenv('MACDESKTOP_TEST_TRASH') === '1') {
            await click(center(entry('test-' + fileA).button), () =>
                extension._selectedNames.size === 1 && entry('test-' + fileA).button.checked);
            await click(center(entry('test-' + fileB).button), () =>
                extension._selectedNames.size === 2 && entry('test-' + fileB).button.checked, true);
            await press(Clutter.KEY_Delete);
            await wait(800);
            const trash = (name) => GLib.build_filenamev([GLib.get_user_data_dir(), 'Trash', 'files', name]);
            check(!exists('test-' + fileA) && !exists('test-' + fileB) &&
                GLib.file_test(trash('test-' + fileA), GLib.FileTest.EXISTS) &&
                GLib.file_test(trash('test-' + fileB), GLib.FileTest.IS_DIR),
                'Delete sends both selected items to the isolated trash');
        }

        await click(center(clock), () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen && !extension._marquee.visible, 'LiquidGlass clock still opens its own menu');
        clock._menu.close();
        await wait();
        const point = center(clock);
        await moveTo(point);
        button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
        await wait(80);
        move(point[0] - 30, point[1] + 15);
        await wait(180);
        check(!extension._marquee.visible && !extension._drag && clock._grab,
            'drag started on LiquidGlass belongs to the clock');
        button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
        await wait();
        check(!clock._grab && !extension._marquee.visible, 'LiquidGlass drag ends independently');
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 30; attempt++) {
                const found = predicate();
                if (found)
                    return found;
                await wait(150);
            }
            return null;
        };
        const dropFolder = 'drag-target';
        const dragged = 'drag-source.txt';
        GLib.mkdir_with_parents(path(dropFolder), 0o755);
        GLib.file_set_contents(path(dragged), 'movement');
        extension._settings.set_string('sort-by', 'name');
        await wait(950);
        const dragIntoFolder = async (copy = false) => {
            const source = entry(dragged);
            const destination = entry(dropFolder);
            await drag(center(source.button), center(destination.button), () => {
                check(destination.button.has_style_pseudo_class('drop-target'),
                    'folder highlights as a file drop target');
                if (copy)
                    key(Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
            });
            if (copy)
                key(Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
        };
        await dragIntoFolder();
        check(await waitFor(() => exists(dropFolder + '/' + dragged) && !exists(dragged)),
            'a folder drop moves the file even in automatic sort mode');
        GLib.file_set_contents(path(dragged), 'copy source');
        await wait(850);
        await dragIntoFolder(true);
        await wait(850);
        const movedText = new TextDecoder().decode(GLib.file_get_contents(path(dropFolder + '/' + dragged))[1]);
        check(exists(dragged) && movedText === 'movement', 'a folder drop never overwrites an existing file');
        Gio.File.new_for_path(path(dropFolder + '/' + dragged)).delete(null);
        await dragIntoFolder(true);
        check(await waitFor(() => exists(dropFolder + '/' + dragged)) && exists(dragged),
            'Ctrl at drop copies to the folder and preserves the original');

        Gio.File.new_for_path(path(dropFolder + '/' + dragged)).delete(null);
        const selectedBeforeCancel = [...extension._selectedNames].sort().join(',');
        await drag(center(entry(dragged).button), center(entry(dropFolder).button), async () => {
            key(Clutter.KEY_Escape, Clutter.KeyState.PRESSED);
            await wait(80);
            key(Clutter.KEY_Escape, Clutter.KeyState.RELEASED);
        });
        check(exists(dragged) && !exists(dropFolder + '/' + dragged) &&
            !extension._drag && !entry(dropFolder).button.has_style_pseudo_class('drop-target') &&
            [...extension._selectedNames].sort().join(',') === selectedBeforeCancel,
            'Escape cancels a file drop and clears its highlight');

        manager.disableExtension('macdesktop@local');
        await wait();
        console.log('MACDESKTOP DONE');
        global.context.terminate();
    }
    async _testPreferencesWindow(extension, click) {
        Gio.Subprocess.new(['gnome-extensions', 'prefs', extension.uuid], Gio.SubprocessFlags.NONE);
        let preferences;
        for (let attempt = 0; attempt < 55 && !preferences; attempt++) {
            await wait(125);
            preferences = global.get_window_actors().map(actor => actor.meta_window)
                .find(window => window?.get_title() === 'Orbis Desktop');
        }
        check(preferences, 'GNOME opens the Orbis Desktop preferences window');
        await wait(600);
        check(preferences.get_title() === 'Orbis Desktop', 'the preferences window loads without an extension error');
        const {x, y, width} = preferences.get_frame_rect();
        const original = extension._settings.get_int('icon-size');
        await click([x + width - 63, y + 191], () => extension._iconSize === original + 1);
        check(extension._settings.get_int('icon-size') === original + 1 && extension._iconSize === original + 1,
            'the preferences control saves and applies icon size to the desktop');
        extension._settings.set_int('icon-size', original);
        await wait(350);
        if (GLib.getenv('MACDESKTOP_CAPTURE') === '1') {
            const directory = GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG'));
            const stream = Gio.File.new_for_path(GLib.build_filenamev([directory, 'preferences.png']))
                .create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        }
        preferences.delete(global.get_current_time());
        await wait(250);
    }

    async _testLocalization(extension, first, second, clock, language, center, click, pick) {
        check(language === 'tr' || language === 'en', 'a supported UI language is expected');
        const expected = (english, turkish) => language === 'tr' ? turkish : english;
        const action = (menu, label) => menu._getMenuItems().find(item => item.label?.text === label);
        const labels = actor => actor instanceof St.Label ? [actor.text] : actor.get_children().flatMap(labels);
        const dismiss = async dialog => {
            dialog.close();
            await wait(250);
        };
        const capture = async name => {
            if (GLib.getenv('MACDESKTOP_CAPTURE') !== '1')
                return;
            await wait(250);
            const directory = GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG'));
            const stream = Gio.File.new_for_path(GLib.build_filenamev([directory, name]))
                .create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        };

        const trash = extension._shortcuts.find(item => item.name === '/trash');
        check(trash?.displayName === expected('Trash', 'Çöp Kutusu'), 'the Trash icon uses the chosen language');
        const wallpaper = extension._desktopMenus.values().next().value?.section;
        const sort = wallpaper && action(wallpaper, expected('Sort By', 'Sırala'));
        check(sort && action(sort.menu, expected('Snap to Grid', 'Izgaraya Yapış')),
            'the wallpaper menu and sorting choices use the chosen language');
        await click(center(first.button), () => extension._menu?.isOpen, false, Clutter.BUTTON_SECONDARY);
        const menu = extension._menu;
        check(menu?.isOpen && action(menu, expected('Rename…', 'Yeniden Adlandır…')) &&
            action(menu, expected('Move to Trash', 'Çöpe Taşı')), 'the file context menu uses the chosen language');
        const tags = action(menu, expected('Color Tags', 'Renk Etiketleri'));
        check(tags && action(tags.menu, expected('Blue', 'Mavi')), 'color tag names use the chosen language');
        const quickLook = action(menu, expected('Quick Look', 'Hızlı Bakış'));
        check(quickLook, 'Quick Look is named in the chosen language');
        if (language === 'en')
            await capture('english-context-menu.png');
        quickLook.activate(null);
        await wait();
        const preview = extension._quickLook;
        const toolbar = preview?.dialog.contentLayout.get_first_child();
        check(toolbar?.get_children().some(child => child.label === expected('Open', 'Aç')),
            'Quick Look controls use the chosen language');
        await dismiss(preview.dialog);

        extension._showFileInfo([first, second]);
        const info = extension._infoDialog;
        const infoLabels = info && labels(info.contentLayout);
        check(infoLabels?.includes(expected('2 items', '2 öğe')) &&
            infoLabels.includes(expected('1 file · 1 folder', '1 dosya · 1 klasör')),
        'Get Info translates selection counts');
        await dismiss(info);

        extension._showViewOptions();
        const view = extension._viewDialog;
        check(view && labels(view.contentLayout).includes(expected('Show View Options', 'Görünüm Seçenekleri')),
            'the view options dialog uses the chosen language');
        if (language === 'tr')
            await capture('turkish-view-options.png');
        await dismiss(view);

        extension._showShortcutPicker();
        const picker = extension._shortcutPicker;
        check(picker?.accessible_name === expected('Add Application Shortcut', 'Uygulama Kısayolu Ekle'),
            'the shortcut picker uses the chosen language');
        await dismiss(picker);

        check(!global.stage.get_grab_actor(), 'localized dialogs release the input grab');
        if (clock)
            check(clock.contains(pick(center(clock))), 'localized dialogs release input back to LiquidGlass');
    }

    async _testShortcuts(manager, extension, first, clock, center, click, moveTo, move, button) {
        const appId = 'macdesktop-test-app.desktop';
        const app = () => extension._shortcuts.find(item => item.shortcut.appId === appId);
        const trash = () => extension._shortcuts.find(item => item.name === '/trash');
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 50; attempt++) {
                const result = predicate();
                if (result)
                    return result;
                await wait(120);
            }
            return null;
        };
        const findAction = (menu, name) => menu._getMenuItems().find(item => item.label?.text === name);
        const wallpaperMenu = async () => {
            const background = extension._background.get_children().find(actor => actor._backgroundMenu);
            const menu = background._backgroundMenu;
            await click([640, 400], () => menu.isOpen, false, Clutter.BUTTON_SECONDARY);
            check(menu.isOpen, 'wallpaper menu opens');
            return extension._desktopMenus.get(background).section;
        };
        const itemMenu = async item => {
            const {x, y} = item.slot;
            const point = [x + extension._tileWidth / 2, y + extension._tileHeight / 2];
            await click(point, () => extension._menu?.isOpen && extension._menu.sourceActor === item.button,
                false, Clutter.BUTTON_SECONDARY);
            check(extension._menu?.isOpen, 'shortcut context menu opens');
            return extension._menu;
        };
        const drag = async (start, end) => {
            await moveTo(start);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
            await wait(130);
            for (let step = 1; step <= 12; step++) {
                move(start[0] + (end[0] - start[0]) * step / 12, start[1] + (end[1] - start[1]) * step / 12);
                await wait(42);
            }
            move(end[0] - 2, end[1]);
            move(...end);
            await wait(150);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            await wait(500);
        };

        check(trash()?.button.mapped && !app(), 'Trash is visible and application shortcuts are opt-in');
        const section = await wallpaperMenu();
        findAction(section, 'Uygulama Kısayolu Ekle…').activate(null);
        const picker = await waitFor(() => extension._shortcutPicker?.mapped && extension._shortcutPicker);
        check(picker, 'wallpaper menu opens the application picker');
        const [, search, scroll] = picker.contentLayout.get_first_child().get_children();
        search.set_text('macdesktop-test-app.desktop');
        const options = scroll.get_child().get_children();
        check(options.length === 1 && options[0].accessible_name === 'MacDesktop Test App',
            'search finds the installed application by its desktop ID');
        await wait(200);
        await click(center(options[0]), () => !!app());
        check(await waitFor(() => app()?.button.mapped), 'adding an app creates a visible desktop shortcut');

        const marker = first.file.get_parent().get_parent().get_child('shortcut-opened');
        await moveTo(center(app().button));
        for (let i = 0; i < 2; i++) {
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
            await wait(50);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            await wait(70);
        }
        check(await waitFor(() => marker.query_exists(null)), 'double-click launches the application');

        const slot = app().slot;
        const occupied = new Set(extension._desktopItems.map(item => item.slot));
        const target = [...extension._gridSlots.values()].find(item => !occupied.has(item));
        const start = center(app().button);
        await drag(start, [start[0] + target.x - slot.x, start[1] + target.y - slot.y]);
        check(app()?.slot?.x === target.x && app()?.slot?.y === target.y,
            'the application shortcut can be rearranged with native drag');
        manager.disableExtension('macdesktop@local');
        await wait(500);
        manager.enableExtension('macdesktop@local');
        check(await waitFor(() => app()?.slot?.x === target.x && app()?.slot?.y === target.y && trash()?.button.mapped),
            'application shortcuts and positions survive re-enabling');
        await wait(850);
        if (GLib.getenv('MACDESKTOP_CAPTURE') === '1') {
            const path = GLib.build_filenamev([GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG')),
                'desktop-shortcuts.png']);
            const stream = Gio.File.new_for_path(path).create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        }
        findAction(await itemMenu(app()), 'Kısayolu Kaldır').activate(null);
        check(await waitFor(() => !app()) && extension._appSystem.lookup_app(appId),
            'removing a shortcut leaves the installed application available');
        await waitFor(() => trash()?.button.mapped);
        await wait(250);

        findAction(await itemMenu(trash()), 'Çöp Kutusu’nu Gizle').activate(null);
        check(await waitFor(() => !trash()), 'Trash can be hidden');
        findAction(await wallpaperMenu(), 'Çöp Kutusu’nu Göster').activate(null);
        check(await waitFor(() => trash()?.button.mapped), 'Trash can be restored from the wallpaper menu');
        await wait(300);

        const source = extension._entries.find(item => item.name === first.name);
        await drag(center(source.button), center(trash().button));
        const discarded = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'Trash', 'files', first.name]));
        check(await waitFor(() => !first.file.query_exists(null) && discarded.query_exists(null)),
            'dropping a file on Trash moves it to the isolated trash');
        check(await waitFor(() => extension._trashFull && trash().baseIcon.to_string().includes('user-trash-full')),
            'Trash switches to the filled icon');

        const incomingDir = first.file.get_parent().get_parent().get_child('NautilusTrashIncoming');
        incomingDir.make_directory(null);
        const incomingFile = incomingDir.get_child('discard-from-nautilus.txt');
        GLib.file_set_contents(incomingFile.get_path(), 'sample');
        Gio.Subprocess.new(['nautilus', '--new-window', incomingDir.get_path()], Gio.SubprocessFlags.NONE);
        const incomingWindow = await waitFor(() => global.get_window_actors().map(actor => actor.meta_window)
            .find(window => window?.get_title()?.includes('NautilusTrashIncoming')));
        check(incomingWindow, 'Nautilus opens the external drag fixture');
        incomingWindow.move_resize_frame(true, 90, 270, 650, 425);
        await wait(950);
        const frame = incomingWindow.get_frame_rect();
        const externalDiscard = discarded.get_parent().get_child(incomingFile.get_basename());
        for (const offset of [90, 245]) {
            await drag([frame.x + offset, frame.y + 120], center(trash().button));
            if (externalDiscard.query_exists(null))
                break;
        }
        check(!incomingFile.query_exists(null) && externalDiscard.query_exists(null),
            'a Nautilus file can be dropped straight onto the desktop Trash');
        incomingWindow.minimize();
        await wait(350);

        await click(center(clock), () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen, 'LiquidGlass remains interactive alongside desktop shortcuts');
        clock._menu.close();
        await wait(300);
        findAction(await itemMenu(trash()), 'Aç').activate(null);
        check(await waitFor(() => global.get_window_actors().some(actor => {
            const window = actor.meta_window;
            return window?.get_wm_class()?.toLowerCase().includes('nautilus') &&
                /trash|çöp/i.test(window.get_title() ?? '');
        })), 'opening Trash shows its contents in Nautilus');
    }

    async _testMedia(extension, clock, center, click, key) {
        const entry = name => extension._entries.find(item => item.name === name);
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 55; attempt++) {
                const result = predicate();
                if (result)
                    return result;
                await wait(120);
            }
            return null;
        };
        const press = async symbol => {
            key(symbol, Clutter.KeyState.PRESSED);
            await wait(80);
            key(symbol, Clutter.KeyState.RELEASED);
        };
        const audio = entry('preview-audio.wav');
        const video = entry('preview-video.webm');
        await click(center(audio.button), () => audio.button.checked);
        await click(center(video.button), () => video.button.checked, true);
        await press(Clutter.KEY_space);
        const preview = await waitFor(() => extension._quickLook);
        const videoPlayer = await waitFor(() => preview?._media?._ready && preview._media._frame?.content && preview._media);
        if (!videoPlayer)
            console.log('MACDESKTOP MEDIA ' + JSON.stringify([audio.button.checked, video.button.checked,
                preview?.title.text, preview?._media?._ready, !!preview?._media?._frame?.content,
                preview?._media?._pipeline?.get_state(0)]));
        check(videoPlayer && preview.title.text === video.displayName, 'video opens with a preroll frame');
        await wait(480);
        check(!videoPlayer._playing && videoPlayer._position < 100000000,
            'video remains paused on opening');

        await click(center(videoPlayer.playButton), () => videoPlayer._playing);
        check(await waitFor(() => videoPlayer.progress.value > 0.06), 'Play advances video progress');
        await click(center(videoPlayer.playButton), () => !videoPlayer._playing);
        await wait(250);
        const pausedAt = videoPlayer._position;
        await wait(480);
        check(!videoPlayer._playing && Math.abs(videoPlayer._position - pausedAt) < 100000000,
            'Pause keeps playback at its current position');
        const [sliderX, sliderY] = videoPlayer.progress.get_transformed_position();
        const [sliderWidth, sliderHeight] = videoPlayer.progress.get_transformed_size();
        await click([sliderX + sliderWidth * 0.63, sliderY + sliderHeight / 2],
            () => videoPlayer._position > videoPlayer._duration / 2);
        check(videoPlayer._position > videoPlayer._duration / 2 && !videoPlayer._playing,
            'seeking on the progress bar works while paused');
        if (GLib.getenv('MACDESKTOP_CAPTURE') === '1') {
            const path = GLib.build_filenamev([GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG')), 'media-preview.png']);
            const stream = Gio.File.new_for_path(path).create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        }
        await click(center(videoPlayer.playButton), () => videoPlayer._playing);
        await click(center(preview._previous), () => preview.title.text === audio.displayName);
        const audioPlayer = await waitFor(() => preview._media?._ready && preview._media);
        check(!videoPlayer._pipeline && audioPlayer && !audioPlayer._playing && audioPlayer._position < 100000000,
            'switching files stops video and opens audio paused');
        await click(center(audioPlayer.playButton), () => audioPlayer._playing);
        check(await waitFor(() => audioPlayer.progress.value > 0.05), 'audio plays and updates its progress');
        await press(Clutter.KEY_Escape);
        check(!audioPlayer._pipeline && await waitFor(() => !extension._quickLook),
            'closing Quick Look stops playback and releases the pipeline');

        const broken = entry('broken.wav');
        await click(center(broken.button), () => broken.button.checked);
        await press(Clutter.KEY_space);
        check(await waitFor(() =>
            extension._quickLook?.body.child.has_style_class_name?.('macdesktop-preview-details')),
        'unreadable media falls back to file details');
        await press(Clutter.KEY_Escape);
        await click(center(clock), () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen, 'LiquidGlass remains interactive after media preview');
        clock._menu.close();
    }

    async _testFileInfo(manager, extension, first, second, clock, center, click, key) {
        const entry = name => extension._entries.find(item => item.name === name);
        const findAction = (menu, name) => menu._getMenuItems().find(item => item.label?.text === name);
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 40; attempt++) {
                const result = predicate();
                if (result)
                    return result;
                await wait(125);
            }
            return null;
        };
        const press = async (symbol, control = false) => {
            if (control)
                key(Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
            key(symbol, Clutter.KeyState.PRESSED);
            await wait(80);
            key(symbol, Clutter.KeyState.RELEASED);
            if (control)
                key(Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
        };
        const openMenu = async name => {
            await click(center(entry(name).button), () => extension._menu?.isOpen, false, Clutter.BUTTON_SECONDARY);
            check(extension._menu?.isOpen, 'desktop item context menu opens');
            return extension._menu;
        };
        const tag = async (name, color) => {
            const menu = await openMenu(name);
            const submenu = findAction(menu, 'Renk Etiketleri');
            submenu.activate(null);
            findAction(submenu.menu, color).activate(null);
        };
        const infoText = dialog => {
            const collect = actor => actor instanceof St.Label ? [actor.text] :
                actor.get_children().flatMap(collect);
            return collect(dialog.contentLayout);
        };

        await click(center(first.button), () => first.button.checked);
        await press(Clutter.KEY_i, true);
        const info = await waitFor(() => extension._infoDialog);
        check(info && [first.name, 'Tür', 'Boyut', 'Konum', 'Değiştirilme'].every(text => infoText(info).includes(text)),
            'Ctrl+I shows file type, size, path and modification date');
        await press(Clutter.KEY_Escape);
        check(await waitFor(() => !extension._infoDialog), 'Escape closes Get Info');

        await tag(first.name, 'Kırmızı');
        check(await waitFor(() => entry(first.name)?.tags.includes('red')), 'a file receives a red tag');
        check(entry(first.name).labelRow.get_children().some(actor => actor.has_style_class_name?.('macdesktop-tag-dot')),
            'a tag dot appears beside the filename');
        await click(center(entry(second.name).button), () => entry(second.name).button.checked, true);
        await tag(first.name, 'Mavi');
        check(await waitFor(() => entry(first.name)?.tags.join(',') === 'red,blue' &&
            entry(second.name)?.tags.join(',') === 'blue'), 'batch tagging preserves other tags');
        const summaryMenu = await openMenu(first.name);
        findAction(summaryMenu, 'Özet Bilgi Al').activate(null);
        const summary = await waitFor(() => extension._infoDialog);
        check(summary && ['2 öğe', '1 dosya · 1 klasör', 'Ortak etiketler', 'Mavi'].every(text =>
            infoText(summary).includes(text)), 'Get Summary Info shows selection counts and common tags');
        if (GLib.getenv('MACDESKTOP_CAPTURE') === '1') {
            await wait(250);
            const directory = GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG'));
            const imageFile = Gio.File.new_for_path(GLib.build_filenamev([directory, 'file-info.png']));
            const stream = imageFile.create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        }
        await press(Clutter.KEY_Escape);
        await waitFor(() => !extension._infoDialog);

        manager.disableExtension('macdesktop@local');
        await wait(550);
        manager.enableExtension('macdesktop@local');
        check(await waitFor(() => entry(first.name)?.tags.join(',') === 'red,blue' &&
            entry(second.name)?.tags.join(',') === 'blue'), 'file and folder tags survive re-enabling MacDesktop');
        await wait(900);
        const renamed = first.file.set_display_name('etiketli.txt', null);
        check(await waitFor(() => entry(renamed.get_basename())?.tags.join(',') === 'red,blue'),
            'tags follow a file renamed outside MacDesktop');
        const current = entry(renamed.get_basename());
        await click(center(current.button), () => current.button.checked);
        await click(center(entry(second.name).button), () => entry(second.name).button.checked, true);
        await tag(current.name, 'Mavi');
        check(await waitFor(() => entry(current.name)?.tags.join(',') === 'red' &&
            entry(second.name)?.tags.length === 0), 'a shared tag can be toggled off without clearing other colors');
        await tag(current.name, 'Etiketleri Kaldır');
        check(await waitFor(() => entry(current.name)?.tags.length === 0), 'all remaining tags can be cleared');

        await click(center(clock), () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen, 'LiquidGlass remains interactive after opening Get Info and tagging files');
        clock._menu.close();
    }

    async _testQuickLook(extension, first, second, clock, center, click, key) {
        const desktop = first.file.get_parent();
        const image = desktop.get_child('preview-image.png');
        GLib.file_set_contents(image.get_path(), GLib.base64_decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGNgKP//v5wBAApBAu0puf5HAAAAAElFTkSuQmCC'));
        const pdf = desktop.get_child('preview-pdf.pdf');
        const page = '0.18 0.38 0.68 rg 24 24 152 102 re f\n';
        const objects = [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 150] /Contents 4 0 R >>',
            '<< /Length ' + page.length + ' >>\nstream\n' + page + 'endstream',
        ];
        let file = '%PDF-1.4\n';
        const offsets = objects.map((object, index) => {
            const offset = file.length;
            file += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
            return offset;
        });
        const crossref = file.length;
        file += 'xref\n0 5\n0000000000 65535 f \n' +
            offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
            'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' + crossref + '\n%%EOF\n';
        GLib.file_set_contents(pdf.get_path(), file);

        const find = name => extension._entries.find(entry => entry.name === name);
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 45; attempt++) {
                const result = predicate();
                if (result)
                    return result;
                await wait(125);
            }
            return null;
        };
        const press = async symbol => {
            key(symbol, Clutter.KeyState.PRESSED);
            await wait(80);
            key(symbol, Clutter.KeyState.RELEASED);
        };
        check(await waitFor(() => find(pdf.get_basename())?.button.mapped), 'preview samples appear on desktop');
        const text = find(first.name);
        await click(center(text.button), () => text.button.checked);
        await press(Clutter.KEY_space);
        const preview = await waitFor(() => extension._quickLook);
        check(preview && await waitFor(() => preview.body.child instanceof St.ScrollView),
            'Space opens a text preview from the desktop');
        check(preview.body.child.get_child().get_first_child().text === 'sample\n',
            'text preview displays the file contents');
        await press(Clutter.KEY_space);
        check(await waitFor(() => !extension._quickLook), 'Space closes the preview');

        const imageEntry = find(image.get_basename());
        const pdfEntry = find(pdf.get_basename());
        await click(center(imageEntry.button), () => imageEntry.button.checked, true);
        await click(center(pdfEntry.button), () => pdfEntry.button.checked, true);
        await press(Clutter.KEY_space);
        const multiple = await waitFor(() => extension._quickLook);
        check(multiple?.title.text === pdfEntry.displayName, 'the most recently selected file opens first');
        const hasPageRenderer = GLib.find_program_in_path('papers-thumbnailer') ||
            GLib.find_program_in_path('evince-thumbnailer');
        check(await waitFor(() => hasPageRenderer ? multiple.body.child.content instanceof St.ImageContent :
            multiple.body.child.has_style_class_name?.('macdesktop-preview-details')),
        'PDF displays its first page when a renderer is installed');
        if (GLib.getenv('MACDESKTOP_CAPTURE') === '1') {
            await wait(250);
            const directory = GLib.path_get_dirname(GLib.getenv('MACDESKTOP_TEST_LOG'));
            const imageFile = Gio.File.new_for_path(GLib.build_filenamev([directory, 'quick-look.png']));
            const stream = imageFile.create(Gio.FileCreateFlags.PRIVATE, null);
            try {
                await new Shell.Screenshot().screenshot(false, stream);
            } finally {
                stream.close(null);
            }
        }
        await press(Clutter.KEY_Left);
        check(await waitFor(() => multiple.title.text === imageEntry.displayName &&
            multiple.body.child.content instanceof St.ImageContent), 'Left Arrow opens the selected image');
        await press(Clutter.KEY_Right);
        check(await waitFor(() => multiple.title.text === pdfEntry.displayName), 'Right Arrow returns to the PDF');
        await press(Clutter.KEY_Escape);
        check(await waitFor(() => !extension._quickLook), 'Escape dismisses a multiple-file preview');

        const folder = find(second.name);
        await click(center(folder.button), () => folder.button.checked);
        await click(center(folder.button), () => extension._menu?.isOpen, false, Clutter.BUTTON_SECONDARY);
        extension._menu._getMenuItems().find(item => item.label?.text === 'Hızlı Bakış').activate(null);
        check(await waitFor(() =>
            extension._quickLook?.body.child.has_style_class_name?.('macdesktop-preview-details')),
        'the context menu opens file information for unsupported formats');
        await press(Clutter.KEY_Escape);
        await click(center(clock), () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen, 'LiquidGlass receives input after closing the preview');
        clock._menu.close();
    }

    async _testNativeTransfers(extension, first, second, clock, moveTo, move, button, center, pick, click) {
        const windowWithTitle = title => global.get_window_actors().map(actor => actor.meta_window)
            .find(window => window?.get_title()?.includes(title));
        const waitFor = async predicate => {
            for (let attempt = 0; attempt < 45; attempt++) {
                const found = predicate();
                if (found)
                    return found;
                await wait(150);
            }
            return null;
        };
        const getWindow = async title => {
            const window = await waitFor(() => windowWithTitle(title));
            check(window, 'native Wayland window appeared: ' + title);
            return window;
        };
        const windowPoint = window => {
            const {x, y, width, height} = window.get_frame_rect();
            return [Math.round(x + width / 2), Math.round(y + height * 0.66)];
        };
        const nativeDrag = async (start, end, onHover = null) => {
            await moveTo(start);
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
            await wait(180);
            for (let step = 1; step <= 20; step++) {
                const progress = step / 20;
                move(start[0] + (end[0] - start[0]) * progress, start[1] + (end[1] - start[1]) * progress);
                await wait(55);
            }
            await wait(800);
            move(end[0] - 2, end[1]);
            move(...end);
            if (onHover) {
                await wait(160);
                await onHover();
            }
            button(Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
            await wait(1800);
        };
        const bridge = await waitFor(() => {
            const window = extension._desktopInputWindow;
            return window?.get_window_type() === Meta.WindowType.DESKTOP && window;
        });
        check(bridge?.is_skip_taskbar(),
            'GTK input is a desktop window hidden from the application list');
        const {x, y, width, height} = bridge.get_frame_rect();
        const samples = [[x + Math.floor(width / 2), y + Math.floor(height / 2)]];
        for (let offset = 0; offset < 4; offset++) {
            samples.push([x + Math.floor(width / 2), y + offset],
                [x + Math.floor(width / 2), y + height - 1 - offset]);
        }
        const screenshot = new Shell.Screenshot();
        const readColors = async () => {
            const colors = [];
            for (const [px, py] of samples) {
                const [color] = await screenshot.pick_color(px, py);
                colors.push([color.red, color.green, color.blue]);
            }
            return colors;
        };
        const sameColors = (before, after) => before.every((rgb, index) =>
            rgb.every((channel, component) => Math.abs(channel - after[index][component]) <= 2));
        const surface = bridge.get_compositor_private();
        surface.hide();
        let wallpaper;
        try {
            wallpaper = await readColors();
        } finally {
            surface.show();
        }
        await wait();
        check(sameColors(wallpaper, await readColors()), 'desktop input leaves wallpaper colors unchanged');
        const clockPoint = center(clock);
        const clockActor = pick(clockPoint);
        check(clockActor && clock.contains(clockActor), 'LiquidGlass input remains outside the GTK surface');
        await click(clockPoint, () => clock._menu.isOpen, false, Clutter.BUTTON_SECONDARY);
        check(clock._menu.isOpen, 'LiquidGlass right-click opens its own menu with direct input enabled');
        clock._menu.close();
        await wait(500);
        await click(center(first.button), () => first.button.checked);
        check(first.button.checked, 'click through the native input window selects a Shell icon');

        const folder = second.file;
        Gio.Subprocess.new(['nautilus', '--new-window', folder.get_path()], Gio.SubprocessFlags.NONE);
        const nautilus = await getWindow(second.name);
        nautilus.move_resize_frame(true, 90, 270, 650, 425);
        await wait(950);
        await nativeDrag(center(first.button), windowPoint(nautilus));
        check(folder.get_child(first.name).query_exists(null) && first.file.query_exists(null),
            'dragging straight from a desktop icon into Nautilus copies the file');

        const desktop = first.file.get_parent();
        const incomingDirectory = desktop.get_parent().get_child('NautilusIncoming');
        incomingDirectory.make_directory(null);
        const incoming = incomingDirectory.get_child('wayland-incoming.txt');
        GLib.file_set_contents(incoming.get_path(), 'outside desktop');
        Gio.Subprocess.new(['nautilus', '--new-window', incomingDirectory.get_path()], Gio.SubprocessFlags.NONE);
        const incomingWindow = await getWindow('NautilusIncoming');
        incomingWindow.move_resize_frame(true, 610, 300, 640, 440);
        incomingWindow.activate(global.get_current_time());
        nautilus.minimize();
        await wait(950);
        const frame = incomingWindow.get_frame_rect();
        const background = [Math.round(extension._workArea.x + extension._workArea.width * 0.38),
            Math.round(extension._workArea.y + extension._workArea.height * 0.51)];
        const points = [[90, 120], [245, 120]];
        for (const [dx, dy] of points) {
            if (desktop.get_child(incoming.get_basename()).query_exists(null))
                break;
            await nativeDrag([frame.x + dx, frame.y + dy], background);
        }
        check(desktop.get_child(incoming.get_basename()).query_exists(null) && incoming.query_exists(null),
            'dragging straight from Nautilus to desktop copies the file');
        incomingWindow.minimize();
        await wait(550);
        const target = extension._entries.find(item => item.name === second.name);
        const incomingEntry = extension._entries.find(item => item.name === incoming.get_basename());
        const beforeDrag = await readColors();
        await nativeDrag(center(incomingEntry.button), center(target.button), async () => {
            check(extension._desktopDragNames?.includes(incomingEntry.name), 'a native desktop drag is active');
            check(sameColors(beforeDrag, await readColors()), 'dragging leaves the desktop edges free of a border');
            check(extension._desktopDropTarget?.name === target.name,
                'only the destination folder is highlighted during a drop');
        });
        check(folder.get_child(incoming.get_basename()).query_exists(null) &&
            !desktop.get_child(incoming.get_basename()).query_exists(null),
            'one drag from desktop onto a folder moves the file in place');

        const direct = incomingDirectory.get_child('direct-to-folder.txt');
        GLib.file_set_contents(direct.get_path(), 'direct folder drop');
        incomingWindow.unminimize();
        incomingWindow.move_resize_frame(true, 90, 270, 650, 425);
        incomingWindow.activate(global.get_current_time());
        await wait(900);
        const folderPoint = center(extension._entries.find(item => item.name === second.name).button);
        const sourceFrame = incomingWindow.get_frame_rect();
        for (const [dx, dy] of points) {
            if (folder.get_child(direct.get_basename()).query_exists(null))
                break;
            await nativeDrag([sourceFrame.x + dx, sourceFrame.y + dy], folderPoint);
        }
        check(folder.get_child(direct.get_basename()).query_exists(null) && direct.query_exists(null) &&
            !desktop.get_child(direct.get_basename()).query_exists(null),
            'Nautilus can also drop directly on a desktop folder icon');

        const alias = desktop.get_child('folder-alias');
        alias.make_symbolic_link(folder.get_path(), null);
        let rejected = false;
        try {
            await extension._copyToDesktop([folder], false, extension._operations, alias);
        } catch (error) {
            rejected = error.message === 'Bir klasör kendi içine kopyalanamaz.';
        }
        const children = folder.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const names = [];
        try {
            for (let child; (child = children.next_file(null));)
                names.push(child.get_name());
        } finally {
            children.close(null);
        }
        check(rejected && names.includes('child.txt') && names.includes(first.name) &&
            !names.some(name => name.startsWith('.macdesktop-copy-')),
            'copy into a symlink pointing to the source folder is rejected and cleaned up');
    }

}
