# Reopen Apps

After a restart, Ubuntu starts with an empty desktop. This GNOME extension opens the apps
you had open again, and puts their windows back in the same places.

![The message after login: Opening your apps, with their names](docs/opening.png)

*Right after login. The apps in this picture are made up, from the test below.*

## What it needs

GNOME 50 on Wayland, as in Ubuntu 26.04. GNOME will not load it on other major versions.

## Install

```bash
git clone https://github.com/Muhammad-Hamza-dev-1899/reopen-apps.git
cd reopen-apps
./install.sh
```

Log out and back in once. GNOME only loads new extensions at login. No sudo needed, and
nothing is downloaded. To remove it, run `./uninstall.sh`.

## Use

There is nothing to do. Restart or switch off as usual, with your apps open. At the next
login they open one after another. A message shows which ones, and has a **Stop** button.
Apps you closed yourself stay closed.

It also works if the laptop just went off, because the list is saved every five seconds.

An app that shows no window gets a second try. If that does not help either, a message
tells you which app is missing.

Sometimes a program that restarts itself during a logout leaves the desktop portal hanging,
a service that nearly every app needs. Apps then take up to two minutes to open after the
next login. This extension notices that and starts the portal again first.

## What comes back

| | |
|---|---|
| Windows | Workspace, position, size, full screen, minimized, and which one is on top |
| Chrome, Brave, Edge and similar | The tabs you had open |
| Firefox | The tabs, if **Open previous windows and tabs** is on in its settings |
| Files | The folders |
| Documents, pictures, videos | The file, if it is in the list of recent files and its name is in the window title |
| Everything else | The app itself. Many apps remember by themselves what was open |

## Limits

- **Text you did not save is lost.** It opens the apps again, it does not keep them running.
- Apps that are not in the app grid are not opened.
- In Files, only the tab in front comes back.
- It stops opening apps when less than 15% of the memory is left, and tells you which are
  missing.
- If the laptop stops while the apps are opening, it asks before it tries again.
- A new major GNOME version may need an update to this extension.

The list is in `~/.local/state/reopen-apps/windows.json`. It contains window titles, and
only you can read it.

## Tests

```bash
gjs -m tests/test_logic.js
/usr/bin/python3 tests/desktop_test.py
```

The second one pretends to restart several times, with made-up apps in separate, invisible
desktops. Your own session is not touched.

**Tested on:** Ubuntu 26.04 with GNOME 50.1, in those invisible desktops, and with Chrome,
Files and Papers as real apps.

## License

Licensed under the [MIT License](LICENSE).
