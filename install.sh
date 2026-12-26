#!/bin/bash
# Installs Reopen Apps for the current user. No sudo needed.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)/extension"
uuid="reopen-apps@local"
ext="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"

rm -rf "$ext"
mkdir -p "$(dirname "$ext")"
cp -r "$src" "$ext"

# Turn it on for the next login. "gnome-extensions enable" refuses extensions
# the running shell has not loaded yet, so add it to the list directly.
/usr/bin/gjs -c '
const {Gio} = imports.gi;
const s = new Gio.Settings({schema_id: "org.gnome.shell"});
const on = s.get_strv("enabled-extensions");
if (!on.includes(ARGV[0])) s.set_strv("enabled-extensions", [...on, ARGV[0]]);
s.set_strv("disabled-extensions", s.get_strv("disabled-extensions").filter(u => u !== ARGV[0]));
Gio.Settings.sync();' "$uuid"

echo "Reopen Apps is installed. Log out and back in once to start it."
