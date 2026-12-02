#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
liquidglass=${LIQUIDGLASS_DIR:-${XDG_DATA_HOME:-"$HOME/.local/share"}/gnome-shell/extensions/liquidglass-widgets@local}
if [[ -z ${WAYLAND_DISPLAY:-} ]]; then
    printf '%s\n' 'Run from a Wayland session.' >&2
    exit 1
fi
if [[ ${MACDESKTOP_TEST_NO_WIDGETS:-0} != 1 && ! -f $liquidglass/metadata.json ]]; then
    printf '%s\n' 'Install LiquidGlass or set LIQUIDGLASS_DIR.' >&2
    exit 1
fi

profile=$(mktemp -d "${TMPDIR:-/tmp}/macdesktop-devkit.XXXXXXXX")
export XDG_DATA_HOME="$profile/data" XDG_CONFIG_HOME="$profile/config"
export XDG_CACHE_HOME="$profile/cache" XDG_STATE_HOME="$profile/state"
export GSETTINGS_BACKEND=keyfile GDK_BACKEND=wayland
export MACDESKTOP_TEST_LOG="$profile/shell.log"
export MACDESKTOP_TEST_DISPLAY="macdesktop-${profile##*.}"
# The older feature tests use Turkish labels in their fixtures.
if [[ -z ${MACDESKTOP_TEST_LANGUAGE:-} ]]; then
    export LANGUAGE=tr
fi
printf 'Temporary DevKit profile and logs: %s\n' "$profile"

extensions="$XDG_DATA_HOME/gnome-shell/extensions"
desktop="$profile/desktop"
mkdir -p "$extensions/macdesktop@local" "$extensions/macdesktop-test-runner@local" \
    "$XDG_CONFIG_HOME" "$desktop/zzz-folder"
if [[ -n ${MACDESKTOP_TEST_GTK_CSS_DIR:-} ]]; then
    cp -LR "$MACDESKTOP_TEST_GTK_CSS_DIR" "$XDG_CONFIG_HOME/gtk-4.0"
fi
cp "$root"/{extension.js,metadata.json,stylesheet.css,desktop-input.js,quick-look.js,file-info.js,media-preview.js,desktop-shortcuts.js,localization.js,view-settings.js,prefs.js} "$extensions/macdesktop@local/"
cp -R "$root/schemas" "$extensions/macdesktop@local/"
glib-compile-schemas --strict "$extensions/macdesktop@local/schemas"
enabled="'macdesktop-test-runner@local'"
if [[ ${MACDESKTOP_TEST_NO_WIDGETS:-0} != 1 ]]; then
    cp -Lr "$liquidglass" "$extensions/liquidglass-widgets@local"
    enabled="$enabled, 'liquidglass-widgets@local'"
fi
enabled="$enabled, 'macdesktop@local'"
cp "$root"/tests/devkit/{extension.js,metadata.json} "$extensions/macdesktop-test-runner@local/"
printf 'sample\n' > "$desktop/aaa.txt"
printf 'extra sample with a larger file size\n' > "$desktop/extra.txt"
printf 'nested\n' > "$desktop/zzz-folder/child.txt"
if [[ ${MACDESKTOP_TEST_SHORTCUTS:-0} == 1 ]]; then
    mkdir -p "$XDG_DATA_HOME/applications"
    cat > "$XDG_DATA_HOME/applications/macdesktop-test-app.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=MacDesktop Test App
Exec=/usr/bin/touch "$profile/shortcut-opened"
Icon=application-x-executable
Terminal=false
EOF
fi
if [[ ${MACDESKTOP_TEST_MEDIA:-0} == 1 ]]; then
    ffmpeg -nostdin -loglevel error -f lavfi -i 'sine=frequency=440:duration=8' \
        -af volume=0.015 "$desktop/preview-audio.wav"
    ffmpeg -nostdin -loglevel error -f lavfi -i 'testsrc2=size=480x270:rate=24:duration=8' \
        -c:v libvpx -pix_fmt yuv420p "$desktop/preview-video.webm"
    head -c 32 "$desktop/preview-audio.wav" > "$desktop/broken.wav"
fi
printf 'XDG_DESKTOP_DIR="%s"\n' "$desktop" > "$XDG_CONFIG_HOME/user-dirs.dirs"

version=$(gnome-shell --version)
gsettings set org.gnome.shell welcome-dialog-last-shown-version "${version##* }"
gsettings set org.gnome.desktop.interface enable-hot-corners false
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell enabled-extensions "[$enabled]"
if [[ ${MACDESKTOP_CAPTURE:-0} == 1 && -n ${MACDESKTOP_TEST_LANGUAGE:-} ]]; then
    gsettings set org.gnome.desktop.background picture-uri "''"
    gsettings set org.gnome.desktop.background picture-uri-dark "''"
    gsettings set org.gnome.desktop.background color-shading-type solid
    gsettings set org.gnome.desktop.background primary-color '#263f58'
fi
if [[ ${MACDESKTOP_TEST_NO_WIDGETS:-0} != 1 ]]; then
    gsettings --schemadir "$extensions/liquidglass-widgets@local/schemas" set \
        org.gnome.shell.extensions.liquidglass-widgets clock-analog-enabled true
fi

status=0
timeout --kill-after=5s 155s dbus-run-session -- sh -c '
    WAYLAND_DISPLAY="$MACDESKTOP_TEST_DISPLAY" dbus-update-activation-environment WAYLAND_DISPLAY GDK_BACKEND
    exec gnome-shell --devkit --wayland --wayland-display="$MACDESKTOP_TEST_DISPLAY" >"$MACDESKTOP_TEST_LOG" 2>&1
' >"$profile/session.log" 2>&1 || status=$?

if [[ -f $MACDESKTOP_TEST_LOG ]]; then
    rg -a 'MACDESKTOP (PASS|FAIL|DONE)' "$MACDESKTOP_TEST_LOG" || true
fi
if (( status != 0 )) || ! rg -aq 'MACDESKTOP DONE' "$MACDESKTOP_TEST_LOG" ||
    rg -aq 'MACDESKTOP FAIL' "$MACDESKTOP_TEST_LOG"; then
    printf 'DevKit tests failed (session exit %s). Logs: %s\n' "$status" "$profile" >&2
    exit 1
fi
