import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {trySpawn} from 'resource:///org/gnome/shell/misc/util.js';

import {autostarted, browserCommand, command, fit, order, pair, programOf} from './logic.js';
import {freePortal} from './portal.js';
import {Recorder, appOf, isWanted} from './recorder.js';

// How long to wait for the window of one app before going on with the next.
const APP_SECONDS = 5;
// How long an app that starts by itself gets to do so.
const SELF_SECONDS = 10;
// Windows that come later than that are still put in their place.
const LATE_SECONDS = 15;
// Some apps move or resize their own window right after it opened.
const CHECK_AGAIN = [500, 1500, 3000];
// Leave some memory for working with the apps.
const MEMORY_LEFT = 0.15;

// GNOME Shell is this young when it loads the extensions at login.
const LOGIN_SECONDS = 120;

// Switching the extension off and on again, or unlocking the screen, is not a login.
let firstTime = true;

const wait = ms => new Promise(done => GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, ms, done));

function secondsSinceStart() {
    const read = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const ticks = Number(read('/proc/self/stat').split(') ').pop().split(' ')[19]);
    return Number(read('/proc/uptime').split(' ')[0]) - ticks / 100;
}

// Opens the saved apps one after another and puts their windows where they were.
class Reopening {
    constructor(session, icon, portal) {
        this._session = session;
        this._icon = icon;
        this._portal = portal;
        this._meminfo = '/proc/meminfo';
        this._open = new Set();
        this._placed = new Map();
        this._came = new Set();
        this._startedAt = GLib.get_monotonic_time();
        this._saved = Map.groupBy(session.windows, w => w.app);
    }

    async run() {
        // Apps that are opened before the portal works would hang.
        await this._portal;
        if (this.stopped)
            return;
        const system = Shell.AppSystem.get_default();
        const apps = new Map([...this._saved.keys()].map(id => [id, system.lookup_app(id)]).filter(([, app]) => app));
        if (apps.size === 0)
            return;
        const exec = id => apps.get(id).get_app_info().get_commandline() ?? '';
        const auto = autostarted([
            ...GLib.get_system_config_dirs().reverse(), GLib.get_user_config_dir()].map(d => `${d}/autostart`));
        const isAutostarted = id => auto.ids.has(id) || (!browserCommand(exec(id)) && auto.programs.has(programOf(exec(id))));
        const ids = order(this._session.windows.filter(w => apps.has(w.app)),
            {isWebApp: id => /--app(-id)?=/.test(exec(id)), isAutostarted});

        this._prepareWorkspaces();
        global.display.connectObject(
            'window-created', (_display, window) => this._onWindow(window),
            // Otherwise there is a message for each window that opens on another workspace.
            'window-demands-attention', (_display, window) => this._placed.has(window) && window.unset_demands_attention(),
            this);
        this._notice = this._notify('Opening your apps…', ids.map(id => apps.get(id).get_name()).join(', '));
        this._notice.addAction('Stop', () => this.stop());
        global.get_window_actors().forEach(a => this._onWindow(a.meta_window));

        for (let i = 0; i < ids.length && !this.stopped; i++) {
            if (this._memoryLeft() < MEMORY_LEFT && !this._anyway) {
                const rest = ids.slice(i);
                this._askAboutRest(rest.map(id => apps.get(id).get_name()));
                rest.forEach(id => apps.delete(id));
                break;
            }
            await this._start(apps.get(ids[i]), this._saved.get(ids[i]), isAutostarted(ids[i]));
        }
        for (let i = 0; i < LATE_SECONDS && !this.stopped && !this._allPlaced(apps); i++)
            await wait(1000);
        // An app can give up while the laptop is still busy with the login. Not the ones that
        // did open: those were closed by the user since.
        const missing = () => ids.filter(id => apps.has(id) && !this._came.has(id));
        for (const id of missing()) {
            if (!this.stopped)
                await this._start(apps.get(id), this._saved.get(id), false);
        }
        if (!this.stopped && missing().length > 0) {
            this._notify('Not all apps were opened',
                `No window came from: ${missing().map(id => apps.get(id).get_name()).join(', ')}.`);
        }
        if (!this.stopped)
            await wait(CHECK_AGAIN.at(-1));
        if (!this.stopped)
            this._restack();
        this.stop();
    }

    stop() {
        if (this.stopped)
            return;
        this.stopped = true;
        global.display.disconnectObject(this);
        this._open.forEach(w => w.disconnectObject(this));
        this._notice?.destroy();
        this._workspaces?.forEach(w => w.index() >= 0 && Main.wm.keepWorkspaceAlive(w, 1));
    }

    _notify(title, body) {
        const source = new MessageTray.Source({title: 'Reopen Apps', iconName: this._icon});
        const notice = new MessageTray.Notification({source, title, body});
        Main.messageTray.add(source);
        source.addNotification(notice);
        return notice;
    }

    // Makes the workspaces that were there, and keeps them while they are still empty.
    _prepareWorkspaces() {
        const manager = global.workspace_manager;
        const needed = Math.max(this._session.active, ...this._session.windows.map(w => w.workspace ?? 0)) + 1;
        while (manager.n_workspaces < needed)
            manager.append_new_workspace(false, global.get_current_time());
        this._workspaces = Array.from({length: needed}, (_, i) => manager.get_workspace_by_index(i));
        const longest = (this._saved.size * (SELF_SECONDS + APP_SECONDS) + LATE_SECONDS + 10) * 1000;
        this._workspaces.forEach(w => Main.wm.keepWorkspaceAlive(w, longest));
        this._workspaces[this._session.active]?.activate(global.get_current_time());
        Main.overview.hide();
    }

    _memoryLeft() {
        try {
            const text = new TextDecoder().decode(GLib.file_get_contents(this._meminfo)[1]);
            const kb = name => Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))[1]);
            return kb('MemAvailable') / kb('MemTotal');
        } catch {
            return 1;
        }
    }

    _askAboutRest(names) {
        this._notify('Not all apps were opened', `Memory is almost full. Not opened: ${names.join(', ')}.`);
    }

    async _start(app, saved, startsItself) {
        // Give it the time to appear by itself. Starting it a second time shows its window.
        if (startsItself)
            await this._appeared(app, 1, SELF_SECONDS);
        if (app.get_n_windows() > 0 || this.stopped)
            return;
        const info = app.get_app_info();
        const exec = info.get_commandline() ?? '';
        const browser = browserCommand(exec);
        const uris = saved.map(s => s.open).filter(uri => uri && Gio.File.new_for_uri(uri).query_exists(null));
        try {
            if (browser) {
                trySpawn(browser);
                await this._appeared(app, 1);
            } else if (uris.length > 0) {
                // One at a time, because the first one has to be ready to get the others.
                for (let i = 0; i < uris.length && !this.stopped; i++) {
                    trySpawn(command(exec, uris[i]));
                    await this._appeared(app, i + 1);
                }
            } else {
                app.launch(0, -1, Shell.AppLaunchGpu.APP_PREF);
                await this._appeared(app, 1);
            }
        } catch (e) {
            console.warn(`Reopen Apps: ${app.get_name()}: ${e.message}`);
        }
    }

    async _appeared(app, count, seconds = APP_SECONDS) {
        for (let i = 0; i < seconds * 5 && !this.stopped; i++) {
            if (app.get_windows().filter(isWanted).length >= count)
                return;
            await wait(200);
        }
    }

    _allPlaced(apps) {
        const placed = new Set(this._placed.values());
        return this._session.windows.every(w => placed.has(w) || !apps.has(w.app));
    }

    _onWindow(window) {
        window.connectObject(
            'configure', (_window, config) => {
                const saved = this._match(window);
                if (saved && config.get_is_initial() && !saved.maximized && !saved.fullscreen)
                    config.set_rect(new Mtk.Rectangle(this._rect(saved)));
            },
            // Browsers and editors open with another title first.
            'notify::title', () => this._match(window),
            'unmanaging', () => {
                window.disconnectObject(this);
                this._open.delete(window);
                this._placed.delete(window);
            }, this);
        this._open.add(window);
        this._match(window);
        // Not after "shown", which never comes for windows on other workspaces.
        CHECK_AGAIN.forEach(async ms => {
            await wait(ms);
            const saved = this._open.has(window) && !this.stopped ? this._match(window) : null;
            if (!saved)
                return;
            this._put(window, saved);
            // Only now, because a window gets no proper size if it is put away before it was drawn.
            if (saved.minimized && !window.minimized)
                window.minimize();
        });
    }

    // Decides again which window is which, for all windows of this app.
    _match(window) {
        const saved = this._saved.get(appOf(window)?.get_id());
        if (!saved || !isWanted(window) || this.stopped)
            return null;
        this._came.add(saved[0].app);
        const windows = global.get_window_actors().map(a => a.meta_window)
            .filter(w => isWanted(w) && appOf(w) === appOf(window));
        if (!windows.includes(window))
            windows.push(window);
        windows.sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
        pair(windows.map(w => w.title), saved).forEach((entry, i) => {
            if (this._placed.get(windows[i]) === (entry ?? undefined))
                return;
            if (entry)
                this._placed.set(windows[i], entry);
            else
                this._placed.delete(windows[i]);
            this._put(windows[i], entry);
        });
        return this._placed.get(window) ?? null;
    }

    _rect(saved) {
        const screens = Main.layoutManager.monitors.map(m => Main.layoutManager.getWorkAreaForMonitor(m.index));
        const primary = Main.layoutManager.primaryIndex;
        const [x, y, width, height] = fit(saved.place, [screens[primary], ...screens.filter((_, i) => i !== primary)]);
        return {x, y, width, height};
    }

    _put(window, saved) {
        if (!saved || !window.get_compositor_private())
            return;
        if (saved.workspace === -1)
            window.stick();
        else if (saved.workspace !== null && window.get_workspace()?.index() !== saved.workspace)
            window.change_workspace_by_index(saved.workspace, false);

        if (saved.fullscreen) {
            if (!window.is_fullscreen())
                window.make_fullscreen();
        } else if (saved.maximized) {
            if (window.get_maximize_flags() !== saved.maximized)
                window.set_maximize_flags(saved.maximized);
        }
        if (!saved.fullscreen && saved.maximized !== 3) {
            const {x, y, width, height} = this._rect(saved);
            const now = window.get_frame_rect();
            if (now.x !== x || now.y !== y || now.width !== width || now.height !== height) {
                if (!saved.maximized && window.is_maximized())
                    window.unmaximize();
                window.move_resize_frame(true, x, y, width, height);
            }
        }
    }

    // Puts the windows on top of each other as before, unless the user has already started working.
    _restack() {
        const idle = global.backend.get_core_idle_monitor().get_idletime() * 1000;
        if (idle < GLib.get_monotonic_time() - this._startedAt)
            return;
        const windows = [...this._placed].sort(([, a], [, b]) =>
            this._session.windows.indexOf(a) - this._session.windows.indexOf(b)).map(([w]) => w);
        windows.forEach(w => w.raise());
        windows.filter(w => !w.minimized && w.showing_on_its_workspace() &&
            w.located_on_workspace(global.workspace_manager.get_active_workspace())).at(-1)
            ?.focus(global.get_current_time());
    }
}

export default class ReopenAppsExtension extends Extension {
    enable() {
        const folder = `${GLib.get_user_state_dir()}/reopen-apps`;
        GLib.mkdir_with_parents(folder, 0o700);
        this._file = Gio.File.new_for_path(`${folder}/windows.json`);
        this._unfinished = Gio.File.new_for_path(`${folder}/unfinished`);
        this._icon = 'view-restore-symbolic';
        this._recorder = new Recorder(this._file);
        this._recorder.ended = () => {
            this._reopening?.stop();
            this._finished();
        };

        const login = firstTime && secondsSinceStart() < LOGIN_SECONDS;
        firstTime = false;
        const session = login ? this._load() : null;
        // Also if there is nothing to open, because what the user opens would hang too.
        this._portal = login ? freePortal() : null;
        this._recorder.paused = session?.windows?.length > 0;
        this._recorder.start();
        // On a busy login, the desktop can be ready before the extensions are loaded.
        if (this._recorder.paused && Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._begin(session), this);
        else if (this._recorder.paused)
            this._begin(session);
    }

    disable() {
        Main.layoutManager.disconnectObject(this);
        this._question?.destroy();
        this._reopening?.stop();
        this._recorder.stop();
        this._recorder = this._reopening = null;
    }

    _load() {
        try {
            return JSON.parse(new TextDecoder().decode(this._file.load_contents(null)[1]));
        } catch {
            return null; // The first time there is nothing yet.
        }
    }

    _begin(session) {
        if (!this._unfinished.query_exists(null)) {
            this._reopen(session);
            return;
        }
        // The last time was never finished, so maybe one of the apps brought the laptop down.
        const source = new MessageTray.Source({title: 'Reopen Apps', iconName: this._icon});
        this._question = new MessageTray.Notification({
            source, title: 'Your apps were not opened',
            body: 'The laptop stopped while they were opening the last time.',
            urgency: MessageTray.Urgency.CRITICAL,
        });
        this._question.connect('destroy', () => {
            this._question = null;
            if (!this._reopening)
                this._finished();
        });
        this._question.addAction('Open them', () => this._reopen(session));
        Main.messageTray.add(source);
        source.addNotification(this._question);
    }

    async _reopen(session) {
        this._reopening = new Reopening(session, this._icon, this._portal);
        try {
            this._unfinished.replace_contents('opening', null, false, Gio.FileCreateFlags.NONE, null);
            await this._reopening.run();
        } catch (e) {
            console.warn(`Reopen Apps: ${e.message}\n${e.stack}`);
            this._reopening?.stop();
        }
        this._reopening = null;
        this._finished();
    }

    _finished() {
        try {
            this._unfinished.delete(null);
        } catch {
            // It was not there.
        }
        if (this._recorder)
            this._recorder.paused = false;
    }
}
