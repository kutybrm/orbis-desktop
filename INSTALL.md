# Install MacDesktop

Use GNOME Shell 50 on Wayland. The beta was verified on GNOME Shell 50.6. Nautilus provides the tested folder and Trash integration.

1. Download `macdesktop@local.shell-extension.zip` from the [GitHub release](https://github.com/kutybrm/macdesktop/releases/tag/v0.1.0-beta.1).
2. Open a terminal in the folder containing the download and run:

   ```sh
   gnome-extensions install --force ./macdesktop@local.shell-extension.zip
   ```

3. Log out of GNOME and log back in so Shell loads the installed version.
4. If MacDesktop is disabled, enable it in the Extensions app or run:

   ```sh
   gnome-extensions enable macdesktop@local
   ```

Quick Look uses the available GStreamer decoders for media and a Papers or Evince thumbnailer for the first page of PDFs. Unsupported previews fall back to file information.
