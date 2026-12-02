# Orbis Desktop

Orbis Desktop adds interactive desktop icons to GNOME Shell on Wayland. It was previously released as MacDesktop and brings Finder-inspired desktop workflows to Linux.

- Arrange desktop items by name, type, size, or modification date, or position them manually.
- Select multiple items, group them in a new folder, and undo or redo grouping.
- Drag files between the desktop and Nautilus. Drop files on the desktop Trash icon to move them to Trash.
- Press Space for Quick Look or Ctrl+I for file information. Add color tags or create shortcuts to installed applications from the desktop menus.
- Open Orbis Desktop preferences from the GNOME Extensions app to adjust sorting, icon and label sizes, previews, and Trash visibility.

The beta was tested on GNOME Shell 50.6 with Wayland, Nautilus, and LiquidGlass in an isolated DevKit session. Desktop layout currently targets the primary monitor. Items that exceed grid capacity can fall outside the visible layout.

Orbis Desktop uses Turkish when the system interface language is Turkish and English otherwise. System-provided names and descriptions follow GNOME.

[Installation guide](INSTALL.md) · [v0.1.0-beta.4 release notes](RELEASE-NOTES.md)

## Screenshots

Orbis Desktop in an isolated GNOME DevKit session with sample files.

![Right-click menu for a desktop file in English](docs/screenshots/english-context-menu.png)

![Desktop appearance settings in Turkish](docs/screenshots/turkish-view-options.png)

![Orbis Desktop preferences opened from GNOME Extensions](docs/screenshots/english-preferences.png)

## License

Orbis Desktop source code is available under the GNU General Public License, version 3 or any later version. [License text](LICENSE)
