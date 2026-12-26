// Nearly every app asks the desktop portal something while it starts. If a program asks for
// it in the middle of a logout, it is started without a desktop and hangs, also into the next
// login. For up to two minutes, every app that is opened then hangs with it.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.DBusConnection.prototype, 'call');

const PORTAL = 'xdg-desktop-portal.service';
const BACKEND = 'xdg-desktop-portal-gnome.service';
const DESKTOP = 'graphical-session.target';
const SECONDS = 5;

const wait = ms => new Promise(done => GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, ms, done));

async function call(path, name, method, types, ...values) {
    const reply = await Gio.DBus.session.call('org.freedesktop.systemd1', path, name, method,
        new GLib.Variant(types, values), null, Gio.DBusCallFlags.NO_AUTO_START, 2000, null);
    return reply.recursiveUnpack()[0];
}

const manager = (method, types, ...values) =>
    call('/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager', method, types, ...values);

async function look(unit) {
    const path = await manager('LoadUnit', '(s)', unit);
    const get = name =>
        call(path, 'org.freedesktop.DBus.Properties', 'Get', '(ss)', 'org.freedesktop.systemd1.Unit', name);
    return {state: await get('ActiveState'), since: await get('InactiveExitTimestampMonotonic')};
}

async function untilActive(unit) {
    let now = await look(unit);
    for (let i = 0; i < SECONDS * 5 && now.state !== 'active'; i++) {
        await wait(200);
        now = await look(unit);
    }
    return now;
}

// Starts the portal again if it is left over from before this login.
export async function freePortal() {
    try {
        const desktop = await untilActive(DESKTOP);
        const portal = await look(PORTAL);
        if (desktop.state !== 'active' || portal.state === 'inactive' || portal.since >= desktop.since)
            return;
        // D-Bus believes that both are on their way already, and does not start them again
        // itself. The portal waits for its backend, so that one is needed too.
        await manager('StartUnit', '(ss)', BACKEND, 'replace');
        await manager('RestartUnit', '(ss)', PORTAL, 'replace');
        const {state} = await untilActive(PORTAL);
        console.log(`Reopen Apps: the desktop portal was stuck since the last logout, now it is ${state}`);
    } catch (e) {
        // Without systemd there is nothing to do.
        const none = [Gio.DBusError.SERVICE_UNKNOWN, Gio.DBusError.NAME_HAS_NO_OWNER];
        if (!none.some(code => e.matches?.(Gio.DBusError, code)))
            console.warn(`Reopen Apps: ${e.message}`);
    }
}
