"""Pretends to restart: opens made-up apps in a separate, invisible GNOME desktop, ends
it, starts it again and looks where the windows are. Your own session is not touched.

    /usr/bin/python3 tests/desktop_test.py [--pictures FOLDER] [part...]

The parts (places, ending, stopping, asking, late, memory, documents,
stuck, failing) run at the same time.
"""

import argparse
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
UUID = "reopen-apps@local"

APP = '''
import sys, os, gi
gi.require_version("Gtk", "4.0")
from gi.repository import Gtk, GLib, Gio
app_id, kind = sys.argv[1:3]
if kind.startswith("not"):  # Gives up without a window, the times that are in its kind.
    count = os.path.dirname(__file__) + "/" + app_id
    open(count, "a").write("x")
    if str(os.path.getsize(count)) in kind: sys.exit()
if kind == "asks" and os.path.exists(os.path.dirname(__file__) + "/stuck"):  # Hangs without the portal.
    import time; time.sleep(60)
def window(app, title):
    w = Gtk.ApplicationWindow(application=app, title=title, default_width=420, default_height=300)
    w.set_child(Gtk.Label(label=title)); w.present()
    return w
def start(app):
    if kind == "notes":  # Opens its own windows again, in another order, and names them later.
        for title in ("Work (4)", "Shopping"):
            w = window(app, "Notes"); GLib.timeout_add(700, w.set_title, title)
    elif kind == "stubborn":  # Goes back to its own size after it opened.
        w = window(app, "Stubborn")
        def resize(): w.unmaximize(); w.set_default_size(300, 200)
        GLib.timeout_add(150, resize)
    else:
        window(app, app_id.split(".")[-1])
def files(app, found, *_):
    for f in found: window(app, f.get_basename())
app = Gtk.Application(application_id=app_id, flags=Gio.ApplicationFlags.HANDLES_OPEN)
app.connect("activate", start); app.connect("open", files)
app.run(sys.argv[:1] + sys.argv[3:])
'''
# Stands in for systemd. Restarting the portal takes a second, and then it works again.
SYSTEMD = '''
import os, sys, gi
from gi.repository import Gio, GLib
folder, state = sys.argv[1:]
units = {"graphical-session.target": ["active", 200], "xdg-desktop-portal.service": [state, 100 if state == "activating" else 300],
         "xdg-desktop-portal-gnome.service": ["inactive", 0]}
xml = """<node><interface name="org.freedesktop.systemd1.Manager">
<method name="LoadUnit"><arg type="s" direction="in"/><arg type="o" direction="out"/></method>
<method name="StartUnit"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="o" direction="out"/></method>
<method name="RestartUnit"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="o" direction="out"/></method>
</interface><interface name="org.freedesktop.DBus.Properties">
<method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method></interface></node>"""
manager, properties = Gio.DBusNodeInfo.new_for_xml(xml).interfaces
def works():
    units["xdg-desktop-portal.service"] = ["active", 300]
    if os.path.exists(folder + "/stuck"): os.remove(folder + "/stuck")
def called(_bus, _from, path, _interface, method, values, call):
    if method == "Get":
        now, since = list(units.values())[int(path[-1])]
        value = GLib.Variant("s", now) if values[1] == "ActiveState" else GLib.Variant("t", since)
        return call.return_value(GLib.Variant("(v)", (value,)))
    if method != "LoadUnit":
        open(folder + "/systemd-calls", "a").write(f"{method} {values[0]}\\n")
        if method == "RestartUnit": GLib.timeout_add(1000, works)
    call.return_value(GLib.Variant("(o)", (f"/unit/{list(units).index(values[0])}",)))
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
bus.register_object("/org/freedesktop/systemd1", manager, called)
for i in range(3): bus.register_object(f"/unit/{i}", properties, called)
Gio.bus_own_name_on_connection(bus, "org.freedesktop.systemd1", 0, lambda *_: print("ready", flush=True), None)
GLib.MainLoop().run()
'''
APPS = {  # name: (kind, more lines for the desktop entry)
    "Editor": ("plain", ""), "Chat": ("plain", ""), "Music": ("plain", ""), "Browser": ("plain", ""),
    "Slow": ("asks", ""), "Shy": ("not2", ""), "Broken": ("not23", ""),
    "Notes": ("notes", ""), "Stubborn": ("stubborn", ""), "Viewer": ("viewer", "MimeType=application/pdf;\n"),
}


class Desktop:
    def __init__(self, folder, shots):
        self.dir, self.shots, self.shell, self.starts = folder, shots, None, 0
        (folder / "run").mkdir(mode=0o700)
        self.data = folder / "data"
        extension = self.data / "gnome-shell/extensions" / UUID
        shutil.copytree(ROOT / "extension", extension)
        recorder = extension / "recorder.js"
        recorder.write_text(recorder.read_text().replace("SAVE_SECONDS = 5", "SAVE_SECONDS = 1"))  # Less waiting.
        (self.data / "applications").mkdir()
        (folder / "app.py").write_text(APP)
        for name, (kind, more) in APPS.items():
            code = "%U" if kind == "viewer" else ""
            (self.data / "applications" / f"local.test.{name}.desktop").write_text(
                f"[Desktop Entry]\nType=Application\nName={name}\nIcon=application-x-executable\n{more}"
                f"Exec=/usr/bin/python3 {folder}/app.py local.test.{name} {kind} {code}\n")
        self.env = {**os.environ, "HOME": str(folder), "XDG_DATA_HOME": str(self.data),
                    "XDG_CONFIG_HOME": str(folder / "config"), "XDG_CACHE_HOME": str(folder / "cache"),
                    "XDG_STATE_HOME": str(folder / "state"), "XDG_RUNTIME_DIR": str(folder / "run"),
                    "GSETTINGS_BACKEND": "keyfile", "NO_AT_BRIDGE": "1", "GDK_BACKEND": "wayland"}
        for name in ("DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "GNOME_KEYRING_CONTROL", "XDG_SESSION_ID"):
            self.env.pop(name, None)
        self.log = open(folder / "shell.log", "w")
        for schema, name, value in (
            ("org.gnome.shell", "enabled-extensions", f"['{UUID}']"),
            ("org.gnome.shell", "welcome-dialog-last-shown-version", "'999'"),
            ("org.gnome.mutter", "dynamic-workspaces", "true"),
        ):
            subprocess.run(["gsettings", "set", schema, name, value], env=self.env, check=True)
        self.state = folder / "state/reopen-apps/windows.json"

    def start(self, extension=True, portal=None):
        """Logs in. With "portal", there is a systemd that says it is in this state."""
        self.starts += 1
        # Buses of its own, so that the test desktop cannot reach the login manager or
        # anything else in the real session. They get the test's folders too: services
        # started from "dbus-run-session" would replace /run/user/1000/doc.
        self.buses = []
        for kind in ("SYSTEM", "SESSION"):
            bus = subprocess.Popen(
                ["dbus-daemon", "--session", "--nofork", "--nopidfile", "--print-address"],
                env=self.env, stdout=subprocess.PIPE, stderr=self.log, text=True)
            self.env[f"DBUS_{kind}_BUS_ADDRESS"] = bus.stdout.readline().strip()
            self.buses.append(bus)
        if portal:
            systemd = subprocess.Popen([sys.executable, "-c", SYSTEMD, str(self.dir), portal], env=self.env,
                                       stdout=subprocess.PIPE, stderr=self.log, text=True)
            systemd.stdout.readline()
            self.buses.insert(0, systemd)
        self.shell = subprocess.Popen(
            ["gnome-shell", "--headless", "--unsafe-mode", "--no-x11", f"--wayland-display=reopen-{self.starts}",
             "--virtual-monitor", "1600x900"], env=self.env, stdout=self.log, stderr=self.log)
        self.wait(lambda: self.js("Main.layoutManager._startingUp") is False, 25, "the desktop to start")
        if extension:
            self.wait(lambda: self.js("!!S?._recorder"), 25, "the extension to load")

    def stop(self):
        """Switches off."""
        for process in (self.shell, *self.buses):
            process.kill()
            process.wait()
        self.shell = None
        # The shared-documents folder of the test desktop goes away a moment later.
        end = time.monotonic() + 5
        while str(self.dir) in pathlib.Path("/proc/self/mountinfo").read_text() and time.monotonic() < end:
            time.sleep(0.05)

    def open(self, name, *titles):
        self.js(f"(Shell.AppSystem.get_default().lookup_app('local.test.{name}.desktop').launch(0, -1, 0), true)")
        for title in titles or (name,):
            self.wait(lambda title=title: self.js(f"!!W({json.dumps(title)})"), 10, title)

    def js(self, code):
        # S is the extension, W finds a window by its title.
        code = (f"(() => {{ const S = Main.extensionManager.lookup('{UUID}')?.stateObj;"
                " const all = () => global.get_window_actors().map(a => a.meta_window);"
                " const W = t => all().find(w => w.title === t);"
                f" return ({code}); }})()")
        reply = subprocess.run(
            ["gdbus", "call", "--session", "--dest", "org.gnome.Shell", "--object-path", "/org/gnome/Shell",
             "--method", "org.gnome.Shell.Eval", code], env=self.env, capture_output=True, text=True)
        if not reply.stdout.startswith("(true, "):
            return None if reply.returncode else f"failed: {reply.stdout}"
        value = reply.stdout.strip()[7:-1]
        value = value[1:-1].replace("\\\\", "\\").replace("\\'", "'") if value[:1] in "'\"" else value
        return json.loads(value) if value else None

    def windows(self):
        """Every window: workspace, place, maximized, minimized."""
        return dict(self.js(
            "all().filter(w => w.get_window_type() === 0).map(w => { const r = w.get_frame_rect();"
            " return [w.title, [w.get_workspace().index(), w.is_maximized() ? 'full' : [r.x, r.y, r.width, r.height],"
            " w.minimized]]; })") or [])

    def finished(self, seconds=45):
        return self.soon(lambda: self.js("!!S && !S._reopening && !S._question"), seconds)

    def confirm(self, signal="ConfirmedReboot"):
        self.js(f"(Main.endSessionDialog._dbusImpl.emit_signal('{signal}', null), true)")
        time.sleep(0.3)

    def notices(self):
        return self.js("Main.messageTray.getSources().filter(s => s.title === 'Reopen Apps')"
                       ".flatMap(s => s.notifications.map(n => [n.title, n.body]))")

    def press(self, label):
        """Presses a button in a notification."""
        return self.js("Main.messageTray.getSources().flatMap(s => s.notifications).flatMap(n => n.actions)"
                       f".filter(a => a.label === {json.dumps(label)}).map(a => (a.activate(), 1)).length")

    def wait(self, ready, seconds, what):
        if not self.soon(ready, seconds):
            raise SystemExit(f"Gave up waiting for {what}\n" + (self.dir / "shell.log").read_text()[-600:])

    def soon(self, ready, seconds=5):
        end = time.monotonic() + seconds
        while time.monotonic() < end and not ready():
            time.sleep(0.1)
        return ready()

    def shot(self, name):
        if self.shots:
            subprocess.run(["gdbus", "call", "--session", "--dest", "org.gnome.Shell", "--object-path",
                            "/org/gnome/Shell/Screenshot", "--method", "org.gnome.Shell.Screenshot.Screenshot",
                            "false", "false", str(self.shots / f"{name}.png")], env=self.env, capture_output=True)


failures = 0


def check(what, got, wanted=True):
    global failures
    good = wanted(got) if callable(wanted) else got == wanted
    failures += not good
    print(("ok    " if good else "FAIL  ") + what + ("" if good else f": got {got!r}\n      wanted {wanted!r}"), flush=True)


def places(d):
    d.start()
    check("the first login opens nothing", [d.windows(), d.notices()], [{}, []])
    for name in ("Editor", "Chat", "Music", "Stubborn", "Browser"):
        d.open(name)
    d.open("Notes", "Shopping", "Work (4)")
    d.js("(() => { const put = (t, x, y, w, h) => W(t).move_resize_frame(true, x, y, w, h);"
         " put('Editor', 60, 80, 700, 500); put('Browser', 700, 200, 800, 600); put('Shopping', 900, 60, 500, 400);"
         " put('Work (4)', 40, 300, 600, 450); W('Stubborn').unmaximize(); put('Stubborn', 300, 100, 640, 480);"
         " return true; })()")
    time.sleep(0.5)
    d.js("(W('Shopping').change_workspace_by_index(1, true), true)")
    time.sleep(0.3)
    d.js("(W('Stubborn').change_workspace_by_index(1, true), W('Chat').change_workspace_by_index(2, true), true)")
    time.sleep(0.3)
    d.js("(W('Chat').maximize(), W('Music').minimize(), W('Browser').raise(), W('Editor').raise(),"
         " global.workspace_manager.get_workspace_by_index(0).activate_with_focus(W('Editor'), 0), true)")
    time.sleep(1)
    before = d.windows()
    stack = d.js("all().filter(w => w.get_workspace().index() === 0 && !w.minimized).map(w => w.title)")
    check("the test set everything up", [len(before), sorted({w[0] for w in before.values()})], [7, [0, 1, 2]])
    d.confirm()
    d.stop()

    d.start()
    check("tells that it is opening them", d.soon(d.notices) and d.notices()[0][0], "Opening your apps…")
    d.shot("opening")
    check("finishes", d.finished())
    after = d.windows()
    for title in before:
        check(f"{title}: same place", after.get(title), before[title])
    check("nothing else is open", sorted(after), sorted(before))
    check("the same windows are on top", d.js(
        "all().filter(w => w.get_workspace().index() === 0 && !w.minimized).map(w => w.title)"), stack)
    check("the last used window has the keyboard", d.js("global.display.focus_window?.title"), "Editor")
    check("one empty workspace is left at the end", d.js("global.workspace_manager.n_workspaces"), 4)
    check("the message is gone", d.notices(), [])
    check("no messages about windows that are ready", d.js("Main.messageTray.getSources().map(s => s.title)"),
          lambda titles: not set(titles) & set(APPS))
    d.shot("reopened")


def ending(d):
    d.start()
    saved = lambda: sorted(w["title"] for w in json.loads(d.state.read_text())["windows"])  # noqa: E731
    d.open("Editor")
    d.open("Chat")
    check("saves by itself, for when the power goes off", d.soon(lambda: d.state.exists() and saved() == ["Chat", "Editor"], 7))
    check("only you can read it", oct(d.state.stat().st_mode & 0o777), "0o600")
    d.js("(W('Chat').delete(0), true)")
    check("forgets an app you close", d.soon(lambda: saved() == ["Editor"], 7))
    d.open("Music")
    d.confirm("ConfirmedShutdown")
    check("saves at once when you switch off", saved(), ["Editor", "Music"])
    d.js("(all().forEach(w => w.delete(0)), true)")
    time.sleep(2.5)
    check("apps that close while switching off are kept", saved(), ["Editor", "Music"])
    d.stop()

    (d.dir / "config/autostart").mkdir(parents=True)
    (d.dir / "config/autostart/local.test.Music.desktop").write_text(
        (d.data / "applications/local.test.Music.desktop").read_text())
    d.start()  # Without a session manager, so Music does not start by itself here.
    d.js("(Shell.AppSystem.get_default().lookup_app('local.test.Music.desktop').launch(0, -1, 0), true)")
    check("finishes", d.finished())
    check("an app that starts by itself is not opened twice", sorted(d.windows()), ["Editor", "Music"])
    d.js("(Main.extensionManager.disableExtension('reopen-apps@local'), true)")
    time.sleep(0.5)
    d.js("(all().forEach(w => w.delete(0)), Main.extensionManager.enableExtension('reopen-apps@local'), true)")
    time.sleep(3)
    check("switching it on later opens nothing", d.windows(), {})


def stopping(d):
    d.start()
    for name in ("Editor", "Chat", "Music"):
        d.open(name)
    d.confirm()
    d.stop()
    kept = d.state.read_text()
    d.start()
    d.wait(lambda: d.windows(), 15, "the first app")
    check("Stop is pressed", d.press("Stop"), 1)
    check("Stop stops", d.finished(5) and len(d.windows()), lambda n: 1 <= n <= 2)
    time.sleep(2)
    check("and nothing more opens", len(d.windows()), lambda n: 1 <= n <= 2)
    d.stop()

    d.state.write_text(kept)
    d.start()
    d.wait(lambda: d.windows(), 15, "the first app")
    d.confirm()
    check("switching off while they open keeps the whole list", d.state.read_text(), kept)
    time.sleep(2)
    check("starts no more apps then", len(d.windows()), lambda n: 1 <= n <= 2)
    check("and does not ask at the next login", (d.state.parent / "unfinished").exists(), False)


def asking(d):
    d.start()
    d.open("Editor")
    d.open("Chat")
    d.confirm()
    d.stop()
    kept = d.state.read_text()
    d.start()
    d.wait(lambda: d.windows(), 15, "the first app")
    d.stop()  # The power went off in the middle.
    check("keeps the list if the power goes off while opening", d.state.read_text(), kept)

    d.start()
    check("asks first after that", d.soon(d.notices) and [d.notices()[0][0], d.windows()], ["Your apps were not opened", {}])
    d.shot("asking")
    d.press("Open them")
    check("and opens them if you want", d.finished() and sorted(d.windows()), ["Chat", "Editor"])
    check("the next login will not ask", (d.state.parent / "unfinished").exists(), False)


def late(d):
    d.start()
    d.open("Editor")
    d.confirm()
    d.stop()
    enabled = lambda on: subprocess.run(  # noqa: E731
        ["gsettings", "set", "org.gnome.shell", "enabled-extensions", f"['{UUID}']" if on else "[]"], env=d.env, check=True)
    enabled(False)
    d.start(extension=False)
    check("nothing is open yet", d.windows(), {})
    enabled(True)
    check("opens the apps, even if it is loaded after the desktop is ready",
          d.soon(d.windows, 10) and d.finished() and sorted(d.windows()), ["Editor"])
    d.confirm()
    d.stop()

    enabled(False)
    module = d.data / "gnome-shell/extensions" / UUID / "extension.js"
    module.write_text(module.read_text().replace("LOGIN_SECONDS = 120", "LOGIN_SECONDS = 0"))
    d.start(extension=False)
    enabled(True)
    d.wait(lambda: d.js("!!S?._recorder"), 10, "the extension to load")
    time.sleep(2.5)
    check("opens nothing if you switch it on during the day", [d.windows(), d.notices()], [{}, []])


def memory(d):
    d.start()
    d.open("Editor")
    d.confirm()
    d.stop()
    (d.dir / "meminfo").write_text("MemTotal: 1000 kB\nMemAvailable: 100 kB\n")
    module = d.data / "gnome-shell/extensions" / UUID / "extension.js"
    module.write_text(module.read_text().replace("'/proc/meminfo'", f"'{d.dir}/meminfo'"))
    d.start()
    check("opens nothing when memory is almost full, and says so", d.finished() and [d.windows(), d.notices()],
          lambda got: got[0] == {} and got[1][0][0] == "Not all apps were opened" and "Editor" in got[1][0][1])


def documents(d):
    names = ["Holiday plan.pdf", "Bill 12.pdf"]
    recent = "".join(
        f'<bookmark href="file://{d.dir}/{n.replace(" ", "%20")}" added="2026-01-01T00:00:00Z" modified="2026-01-01T00:00:00Z"'
        f' visited="2026-01-01T00:00:00Z"><info><metadata owner="http://freedesktop.org"><mime:mime-type type="application/pdf"/>'
        "</metadata></info></bookmark>" for n in names)
    (d.data / "recently-used.xbel").write_text(
        '<?xml version="1.0" encoding="UTF-8"?><xbel version="1.0" xmlns:bookmark="http://www.freedesktop.org/standards/desktop-bookmarks"'
        f' xmlns:mime="http://www.freedesktop.org/standards/shared-mime-info">{recent}</xbel>')
    for name in names:
        (d.dir / name).write_text("made up")
    d.start()
    d.js("(Shell.AppSystem.get_default().lookup_app('local.test.Viewer.desktop').get_app_info().launch_uris("
         f"{json.dumps([(d.dir / n).as_uri() for n in names])}, null), true)")
    d.wait(lambda: [w[1][2] > 0 for w in d.windows().values()] == [True, True], 10, "the documents")
    d.js(f"(W('{names[0]}').move_resize_frame(true, 50, 60, 500, 400),"
         f" W('{names[1]}').move_resize_frame(true, 800, 300, 450, 350), true)")
    time.sleep(0.7)
    before = d.windows()
    d.confirm()
    d.stop()
    d.start()
    check("finishes", d.finished())
    check("documents are open again, in the same places", d.windows(), before)


def stuck(d):
    calls = d.dir / "systemd-calls"
    d.start()
    d.open("Editor")
    d.open("Slow")
    d.confirm()
    d.stop()
    kept = d.state.read_text()
    d.start(portal="active")
    check("a portal that works is left alone", [d.finished() and sorted(d.windows()), calls.exists()], [["Editor", "Slow"], False])
    d.stop()

    d.state.write_text(kept)
    (d.dir / "stuck").write_text("")
    d.start(portal="activating")
    check("a portal that hangs since the logout does not stop the apps",
          d.soon(lambda: sorted(d.windows()) == ["Editor", "Slow"], 10), True)
    check("because it is started again", calls.read_text().splitlines(),
          ["StartUnit xdg-desktop-portal-gnome.service", "RestartUnit xdg-desktop-portal.service"])
    check("finishes", d.finished())
    check("and there is nothing to complain about", d.notices(), [])


def failing(d):
    d.start()
    for name in ("Editor", "Shy", "Broken"):
        d.open(name)
    d.confirm()
    d.stop()
    d.start()
    d.wait(lambda: d.js("!!W('Editor')"), 15, "the first app")
    d.js("(W('Editor').delete(0), true)")
    check("finishes", d.finished())
    check("tries again if an app gave up, but not if you closed it", sorted(d.windows()), ["Shy"])
    check("tells which app did not open", d.notices(), [["Not all apps were opened", "No window came from: Broken."]])


PARTS = {"places": places, "ending": ending, "stopping": stopping, "asking": asking, "late": late, "memory": memory,
         "documents": documents, "stuck": stuck, "failing": failing}


def run(part, pictures):
    with tempfile.TemporaryDirectory(prefix="reopen-", ignore_cleanup_errors=True) as folder:
        desktop = Desktop(pathlib.Path(folder), pictures)
        try:
            PARTS[part](desktop)
            errors = [line for line in (desktop.dir / "shell.log").read_text().splitlines()
                      if "reopen-apps" in line or "Reopen Apps" in line or "JS ERROR" in line or "g_file" in line]
            errors = [line for line in errors if "the desktop portal was stuck" not in line]
            check("no errors in the log", errors, [])
        finally:
            if desktop.shell:
                desktop.stop()
    remove(desktop.dir)
    return failures


def remove(folder):
    """Deletes the test's files. Programs that are just ending may still write some."""
    end = time.monotonic() + 3
    while folder.exists() and time.monotonic() < end:
        shutil.rmtree(folder, ignore_errors=True)
        time.sleep(0.05)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pictures", type=pathlib.Path)
    parser.add_argument("parts", nargs="*", choices=[*PARTS, []])
    options = parser.parse_args()
    if options.pictures:
        options.pictures = options.pictures.resolve()
        options.pictures.mkdir(parents=True, exist_ok=True)
    if len(options.parts) == 1:
        sys.exit(1 if run(options.parts[0], options.pictures) else 0)

    more = ["--pictures", str(options.pictures)] if options.pictures else []
    tests = [(part, subprocess.Popen([sys.executable, __file__, *more, part], stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True)) for part in options.parts or PARTS]
    outputs = [(part, test.communicate()[0], test.returncode) for part, test in tests]
    for part, output, _ in outputs:
        print(f"== {part}\n{output}", end="")
    bad = [part for part, _, code in outputs if code]
    print(f"Failed: {', '.join(bad)}" if bad else "All good")
    sys.exit(1 if bad else 0)
