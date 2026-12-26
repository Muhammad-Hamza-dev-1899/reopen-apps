// Decides which window goes where and how an app is started again.
// Nothing from GNOME Shell is used here, so tests/test_logic.js can run it alone.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Titles often contain counters, such as "(3) Inbox".
export const withoutNumbers = title => (title ?? '').replace(/\d+/g, '').trim();

// Pairs the open windows of one app with the saved ones: the same title first,
// then titles that differ in numbers only, then simply in order.
export function pair(titles, saved) {
    const result = titles.map(() => null);
    const left = [...saved];
    const match = same => titles.forEach((title, i) => {
        const at = result[i] ? -1 : left.findIndex(s => same(title, s.title));
        if (at >= 0)
            [result[i]] = left.splice(at, 1);
    });
    match((a, b) => a === b);
    match((a, b) => withoutNumbers(a) !== '' && withoutNumbers(a) === withoutNumbers(b));
    match(() => true);
    return result;
}

const words = exec => {
    try {
        return GLib.shell_parse_argv(exec)[1];
    } catch {
        return [];
    }
};

// The command of a desktop entry, with a file or folder filled in if there is one.
export function command(exec, uri = null) {
    return words(exec).flatMap(word => {
        if (/^%[uU]$/.test(word))
            return uri ? [uri] : [];
        if (/^%[fF]$/.test(word))
            return uri ? [Gio.File.new_for_uri(uri).get_path() ?? uri] : [];
        return /^%[a-zA-Z]$/.test(word) ? [] : [word.replace(/%%/g, '%')];
    });
}

// Browsers based on Chromium only bring back the last tabs when asked to. Web
// apps use the same program, with --app-id, and have nothing to bring back.
export function browserCommand(exec) {
    const argv = command(exec);
    const known = /(^|\/)(brave|google-chrome|chromium|microsoft-edge|vivaldi|opera)[^/]*$/;
    if (!known.test(argv[0] ?? '') || argv.some(a => /^--app(-id)?=/.test(a)))
        return null;
    return [...argv, '--restore-last-session'];
}

// What a desktop entry runs, to recognise the same app in another entry.
export function programOf(exec) {
    const argv = command(exec).filter(a => a !== 'env' && !/^\w+=/.test(a));
    const name = GLib.path_get_basename(argv[0] ?? '');
    return /^(python|gjs|node|java|bash|sh|flatpak)[\d.]*$/.test(name) ? argv.slice(0, 2).join(' ') : name;
}

// The apps that start by themselves at login. Later folders win over earlier ones.
export function autostarted(folders) {
    const entries = new Map();
    for (const folder of folders) {
        let files;
        try {
            files = Gio.File.new_for_path(folder).enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        } catch {
            continue;
        }
        for (const info of files) {
            const name = info.get_name();
            const file = new GLib.KeyFile();
            const get = key => {
                try {
                    return file.get_string('Desktop Entry', key);
                } catch {
                    return '';
                }
            };
            try {
                file.load_from_file(`${folder}/${name}`, GLib.KeyFileFlags.NONE);
            } catch {
                continue;
            }
            const off = get('Hidden') === 'true' || get('X-GNOME-Autostart-enabled') === 'false';
            entries.set(name, off ? null : programOf(get('Exec')));
        }
    }
    const on = [...entries].filter(([, program]) => program);
    return {ids: new Set(on.map(([id]) => id)), programs: new Set(on.map(([, program]) => program))};
}

// The order to start the apps in. The windows are saved from the bottom to the
// top, so the app that was used last comes last. Browsers go before their web
// apps, and apps that start by themselves get the most time to do so.
export function order(windows, {isWebApp, isAutostarted}) {
    const last = new Map(windows.map((w, i) => [w.app, i]));
    const rank = id => (isAutostarted(id) ? 2 : isWebApp(id) ? 1 : 0);
    return [...last.keys()].sort((a, b) => rank(a) - rank(b) || last.get(a) - last.get(b));
}

// Keeps a window reachable if its screen is not connected any more.
export function fit([x, y, width, height], screens) {
    const [cx, cy] = [x + width / 2, y + height / 2];
    if (screens.some(s => cx >= s.x && cx < s.x + s.width && cy >= s.y && cy < s.y + s.height))
        return [x, y, width, height];
    const [s] = screens;
    const [w, h] = [Math.min(width, s.width), Math.min(height, s.height)];
    return [s.x + Math.round((s.width - w) / 2), s.y + Math.round((s.height - h) / 2), w, h];
}
