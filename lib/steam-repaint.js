// Steam CEF после смены воркспейса оставляет веб-вью чёрными (Valve
// steam-for-linux#13001, #13090): флаги -cef-* не помогают, лечит только
// minimize/unminimize. Делаем этот цикл сами, с выключенными анимациями.

import GLib from 'gi://GLib';
import St from 'gi://St';

const STEAM_CLASS_RE = /steam/i;

let _switchedId = 0;
let _inhibited = false;
const _sources = new Set();

function later(ms, fn) {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        _sources.delete(id);
        try { fn(); } catch (e) { console.log(`[workspace-branch] steam-repaint: ${e.message}`); }
        return GLib.SOURCE_REMOVE;
    });
    _sources.add(id);
}

function uninhibit() {
    if (!_inhibited) return;
    St.Settings.get().uninhibit_animations();
    _inhibited = false;
}

function onSwitched() {
    const ws = global.workspace_manager.get_active_workspace();
    const wins = ws.list_windows().filter(w =>
        !w.minimized && STEAM_CLASS_RE.test(w.get_wm_class() ?? ''));
    if (!wins.length) return;

    const focused = global.display.focus_window;
    if (_inhibited) return;
    St.Settings.get().inhibit_animations();
    _inhibited = true;
    try {
        for (const w of wins) w.minimize();
    } catch (e) {
        uninhibit();
        throw e;
    }
    later(1, () => {
        try {
            for (const w of wins) w.unminimize();
            if (focused && wins.includes(focused))
                focused.activate(global.get_current_time());
        } finally {
            uninhibit();
        }
    });
}

export function install() {
    if (_switchedId) return;
    _switchedId = global.workspace_manager.connect('workspace-switched', onSwitched);
}

export function uninstall() {
    if (_switchedId) {
        global.workspace_manager.disconnect(_switchedId);
        _switchedId = 0;
    }
    for (const id of _sources) GLib.source_remove(id);
    _sources.clear();
    uninhibit();
}
