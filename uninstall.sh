#!/bin/bash
# Removes Reopen Apps for the current user.
set -euo pipefail
uuid="reopen-apps@local"
gnome-extensions disable "$uuid" 2>/dev/null || true
/usr/bin/gjs -c '
const {Gio} = imports.gi;
const s = new Gio.Settings({schema_id: "org.gnome.shell"});
for (const k of ["enabled-extensions", "disabled-extensions"])
    s.set_strv(k, s.get_strv(k).filter(u => u !== ARGV[0]));
Gio.Settings.sync();' "$uuid"
rm -rf "${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$uuid"
rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/reopen-apps"
echo "Reopen Apps is removed."
