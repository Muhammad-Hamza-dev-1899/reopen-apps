// Remembers which windows are open, and where.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {withoutNumbers} from './logic.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call');

const SAVE_SECONDS = 5;
// If the session is still there this long after it was ended, that was cancelled.
const CANCELLED_SECONDS = 300;

export const appOf = window => Shell.WindowTracker.get_default().get_window_app(window);

// Ordinary windows of apps that can be started again.
export function isWanted(window) {
    if (!window || window.get_window_type() !== Meta.WindowType.NORMAL ||
        window.is_skip_taskbar() || window.get_transient_for())
        return false;
    return appOf(window)?.get_app_info()?.should_show() ?? false;
}

// Finds the document in a window by its title, in the list of recent files.
class Documents {
    constructor() {
        this._path = `${GLib.get_user_data_dir()}/recently-used.xbel`;
        this._known = new Map();
    }

    find(window) {
        const info = appOf(window).get_app_info();
        const types = info.get_supported_types() ?? [];
        // Browsers and editors with tabs bring back their own.
        if (!/%[fFuU]/.test(info.get_commandline() ?? '') || types.length === 0 ||
            types.includes('x-scheme-handler/http') || info.get_id() === 'org.gnome.TextEditor.desktop')
            return null;
        const title = window.title ?? '';
        const key = `${info.get_id()} ${title}`;
        if (!this._known.has(key))
            this._known.set(key, this._search(title, types));
        return this._known.get(key);
    }

    _search(title, types) {
        const recent = new GLib.BookmarkFile();
        try {
            recent.load_from_file(this._path);
        } catch {
            return null;
        }
        const [best] = recent.get_uris()
            .map(uri => ({uri, name: GLib.path_get_basename(GLib.uri_unescape_string(uri, null) ?? uri)}))
            .filter(({uri, name}) => name.length > 2 && title.includes(name) && types.includes(recent.get_mime_type(uri)))
            .map(d => ({...d, used: recent.get_visited_date_time(d.uri)?.to_unix() ?? 0}))
            .sort((a, b) => b.name.length - a.name.length || b.used - a.used);
        return best?.uri ?? null;
    }
}

export class Recorder {
    constructor(file) {
        this._file = file;
        this._documents = new Documents();
        this._folders = {};
        this._signals = [];
        // While apps are being opened, what is on the screen is not worth keeping yet.
        this.paused = false;
        this.ended = () => {};
    }

    start() {
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAVE_SECONDS, () => {
            this._askFolders().catch(() => {});
            this._save();
            return GLib.SOURCE_CONTINUE;
        });

        // Apps close one by one while the session ends, so save it all before that and then stop.
        const none = Gio.DBusSignalFlags.NONE;
        const session = Gio.DBus.session, system = Gio.DBus.system;
        const listen = (bus, sender, name, signal, path, action) => this._signals.push([bus,
            bus.signal_subscribe(sender, name, signal, path, null, none, (_c, _s, _p, _i, got, values) => action(got, values))]);
        listen(session, null, 'org.gnome.SessionManager.EndSessionDialog', null,
            '/org/gnome/SessionManager/EndSessionDialog', got => got.startsWith('Confirmed') && this._end(true));
        listen(session, 'org.gnome.SessionManager', 'org.gnome.SessionManager', 'SessionOver', null,
            () => this._end());
        listen(system, 'org.freedesktop.login1', 'org.freedesktop.login1.Manager', 'PrepareForShutdown', null,
            (_got, values) => values.deepUnpack()[0] && this._end());
    }

    stop() {
        this._signals.forEach(([bus, id]) => bus.signal_unsubscribe(id));
        this._signals = [];
        for (const timer of [this._timer, this._cancelled]) {
            if (timer)
                GLib.source_remove(timer);
        }
        this._timer = this._cancelled = 0;
        this._ending = false;
    }

    // All apps are still open when the user confirms. With the other signals, some may be gone already.
    _end(confirmed = false) {
        if (this._ending && !confirmed)
            return;
        this._ending = false;
        this._save(true);
        this.ended();
        this._ending = true;
        if (this._cancelled)
            GLib.source_remove(this._cancelled);
        this._cancelled = GLib.timeout_add_seconds_once(GLib.PRIORITY_DEFAULT, CANCELLED_SECONDS, () => {
            this._cancelled = 0;
            this._ending = false;
        });
    }

    snapshot() {
        const primary = global.display.get_primary_monitor();
        const windows = global.get_window_actors().map(a => a.meta_window).filter(isWanted);
        return {
            active: global.workspace_manager.get_active_workspace_index(),
            // From the bottom to the top.
            windows: windows.map(window => {
                const {x, y, width, height} = window.get_frame_rect();
                const everywhere = window.is_on_all_workspaces();
                return {
                    app: appOf(window).get_id(),
                    title: window.title,
                    open: this._folder(window) ?? this._documents.find(window),
                    // -1: the user wants it on all of them. null: a second screen has no workspaces.
                    workspace: !everywhere ? window.get_workspace().index()
                        : window.get_monitor() === primary || !Meta.prefs_get_workspaces_only_on_primary() ? -1 : null,
                    place: [x, y, width, height],
                    maximized: window.get_maximize_flags(),
                    fullscreen: window.is_fullscreen(),
                    minimized: window.minimized,
                };
            }),
        };
    }

    _save(now = false) {
        if (this._ending || this.paused)
            return;
        const session = this.snapshot();
        // A counter in a title is not worth writing to the disk for.
        const text = JSON.stringify(session, (key, value) => (key === 'title' ? withoutNumbers(value) : value));
        if (text === this._saved && !now)
            return;
        this._saved = text;
        const bytes = new TextEncoder().encode(JSON.stringify(session));
        const flags = Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION;
        try {
            if (now)
                this._file.replace_contents(bytes, null, false, flags, null);
            else
                this._file.replace_contents_bytes_async(new GLib.Bytes(bytes), null, false, flags, null,
                    (file, result) => {
                        try {
                            file.replace_contents_finish(result);
                        } catch (e) {
                            console.warn(`Reopen Apps: ${e.message}`);
                        }
                    });
        } catch (e) {
            console.warn(`Reopen Apps: ${e.message}`);
        }
    }

    // Which folder each window of Files shows.
    async _askFolders() {
        if (!global.get_window_actors().some(a => a.meta_window.get_gtk_window_object_path()?.includes('/Nautilus/')))
            return;
        const reply = await Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['org.freedesktop.FileManager1', 'OpenWindowsWithLocations']),
            null, Gio.DBusCallFlags.NO_AUTO_START, 2000, null);
        [this._folders] = reply.recursiveUnpack();
    }

    _folder(window) {
        const tabs = this._folders[window.get_gtk_window_object_path()] ?? [];
        return tabs.find(uri => GLib.path_get_basename(GLib.uri_unescape_string(uri, null) ?? '') === window.title) ??
            tabs[0] ?? null;
    }
}
