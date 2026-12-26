// Runs without a desktop:  gjs -m tests/test_logic.js
import GLib from 'gi://GLib';
import System from 'system';
import {autostarted, browserCommand, command, fit, order, pair, programOf} from '../extension/logic.js';

let failures = 0;
function check(what, got, wanted) {
    const good = JSON.stringify(got) === JSON.stringify(wanted);
    failures += !good;
    print(`${good ? 'ok   ' : 'FAIL '} ${what}${good ? '' : `: got ${JSON.stringify(got)}`}`);
}

const saved = titles => titles.map(title => ({title}));
const titles = pairs => pairs.map(p => p?.title ?? null);
check('pairs windows by title', titles(pair(['B', 'A'], saved(['A', 'B']))), ['B', 'A']);
check('ignores counters', titles(pair(['(12) Mail', 'News'], saved(['News', '(3) Mail']))), ['(3) Mail', 'News']);
check('an unknown title takes what is left', titles(pair(['New Tab', 'A'], saved(['A', 'B']))), ['B', 'A']);
check('more windows than before', titles(pair(['X', 'A', 'Y'], saved(['A', 'B']))), ['B', 'A', null]);
check('no title yet', titles(pair([null], saved(['A']))), ['A']);
check('titles with only numbers do not all match', titles(pair(['7', '5'], saved(['5', '7']))), ['7', '5']);

check('fills in a file', command('viewer --new "%f"', 'file:///tmp/a%20b.pdf'), ['viewer', '--new', '/tmp/a b.pdf']);
check('fills in an address', command('files --new-window %U', 'file:///tmp/a%20b'), ['files', '--new-window', 'file:///tmp/a%20b']);
check('leaves it out if there is none', command('app %U --icon %i --rate=5%%'), ['app', '--icon', '--rate=5%']);
check('survives a broken entry', command('app "oops'), []);

check('browsers bring their tabs back', browserCommand('/usr/bin/brave-browser-stable %U'), ['/usr/bin/brave-browser-stable', '--restore-last-session']);
check('web apps do not', browserCommand('/opt/google/chrome/google-chrome --profile-directory=Default --app-id=abc'), null);
check('other apps do not', [browserCommand('/snap/bin/firefox %u'), browserCommand('')], [null, null]);

check('recognises programs', [programOf('/usr/bin/chat --hidden'), programOf('env A=1 /snap/bin/mail %u'), programOf('python3 /opt/x/app.py -v')],
    ['chat', 'mail', 'python3 /opt/x/app.py']);

const folder = GLib.dir_make_tmp('reopen-XXXXXX');
const entry = (dir, name, text) => {
    GLib.mkdir_with_parents(`${folder}/${dir}`, 0o700);
    GLib.file_set_contents(`${folder}/${dir}/${name}`, `[Desktop Entry]\n${text}\n`);
};
entry('system', 'chat.desktop', 'Exec=/usr/bin/chat --hidden');
entry('system', 'old.desktop', 'Exec=old');
entry('user', 'old.desktop', 'Exec=old\nHidden=true');
entry('user', 'off.desktop', 'Exec=off\nX-GNOME-Autostart-enabled=false');
entry('user', 'broken.desktop', 'Exec');
const auto = autostarted([`${folder}/system`, `${folder}/user`, `${folder}/missing`]);
check('finds what starts by itself', [[...auto.ids], [...auto.programs]], [['chat.desktop'], ['chat']]);
GLib.spawn_sync(null, ['rm', '-r', folder], null, GLib.SpawnFlags.SEARCH_PATH, null);

const windows = [{app: 'files'}, {app: 'browser'}, {app: 'webapp'}, {app: 'tray'}, {app: 'files'}];
check('the app used last comes last, web apps after browsers',
    order(windows, {isWebApp: a => a === 'webapp', isAutostarted: a => a === 'tray'}), ['browser', 'files', 'webapp', 'tray']);

const screens = [{x: 0, y: 32, width: 1920, height: 1048}, {x: 1920, y: 0, width: 1280, height: 720}];
check('keeps a place that exists', fit([2000, 100, 600, 400], screens), [2000, 100, 600, 400]);
check('a missing screen moves it to the first one', fit([2000, 100, 600, 400], screens.slice(0, 1)), [660, 356, 600, 400]);
check('and makes it fit', fit([5000, 0, 3000, 2000], screens), [0, 32, 1920, 1048]);

print(failures ? `${failures} failed` : 'All good');
System.exit(failures ? 1 : 0);
