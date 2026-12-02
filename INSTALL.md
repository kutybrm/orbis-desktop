# Install Orbis Desktop

Use GNOME Shell 50 on Wayland. The beta was verified on GNOME Shell 50.6. Nautilus provides the tested folder and Trash integration.

You can upgrade an existing MacDesktop installation with the same steps. Orbis Desktop uses the same extension ID and settings schema.

1. Download `macdesktop@local.shell-extension.zip` from the [GitHub release](https://github.com/kutybrm/orbis-desktop/releases/tag/v0.1.0-beta.4).
2. Open a terminal in the folder containing the download and run:

   ```sh
   gnome-extensions install --force ./macdesktop@local.shell-extension.zip
   ```

3. Log out of GNOME and log back in so Shell loads the installed version.
4. If Orbis Desktop is disabled, enable it in the Extensions app or run:

   ```sh
   gnome-extensions enable macdesktop@local
   ```

Quick Look uses the available GStreamer decoders for media and a Papers or Evince thumbnailer for the first page of PDFs. Unsupported previews fall back to file information.

## Preferences

Open Orbis Desktop in the GNOME Extensions app and choose **Settings**. You can also open it from a terminal.

```sh
gnome-extensions prefs macdesktop@local
```

The preferences window and desktop menus share the same settings. Changes apply immediately while the extension is enabled.
