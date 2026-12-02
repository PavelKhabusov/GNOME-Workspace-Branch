// Лента окон (beta): окна выбранных приложений стоят колонками на всю высоту,
// воркспейс шире экрана и листается вбок. Порядок, ширины и прокрутка
// сохраняются между перезапусками по стабильному ключу окна.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const STATE_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'workspace-branch']);
const STATE_FILE = GLib.build_filenamev([STATE_DIR, 'strip.json']);
const WIDTH_PRESETS = [1 / 3, 1 / 2, 2 / 3, 1];
const SCROLL_STEP = 160;
const EDGE = 80;
const KEYS = [
    ['strip-focus-prev', () => focusNeighbour(-1)],
    ['strip-focus-next', () => focusNeighbour(1)],
    ['strip-move-prev', () => moveFocused(-1)],
    ['strip-move-next', () => moveFocused(1)],
    ['strip-cycle-width', () => cycleWidth()],
];

let _settings = null;
let _signals = [];
let _winSignals = new Map();
let _keys = [];
let _relayoutSource = 0;
let _gatherSource = 0;
let _saveSource = 0;
let _grabbing = false;
let _state = { order: [], widths: {}, offsets: {} };
const _winKey = new Map();

function log(msg) {
    console.log(`[workspace-branch] strip: ${msg}`);
}

function safe(fn) {
    return (...args) => {
        try { return fn(...args); } catch (e) { log(`error ${e.message}\n${e.stack}`); }
        return undefined;
    };
}

function enabled() {
    return _settings?.get_boolean('strip-enabled');
}

function loadState() {
    try {
        const [ok, bytes] = GLib.file_get_contents(STATE_FILE);
        if (ok) {
            const s = JSON.parse(new TextDecoder().decode(bytes));
            _state = { order: s.order ?? [], widths: s.widths ?? {}, offsets: s.offsets ?? {} };
        }
    } catch { }
}

function saveSoon() {
    if (_saveSource) return;
    _saveSource = GLib.timeout_add(GLib.PRIORITY_LOW, 1000, () => {
        _saveSource = 0;
        try {
            GLib.mkdir_with_parents(STATE_DIR, 0o755);
            GLib.file_set_contents(STATE_FILE, JSON.stringify(_state, null, 1));
        } catch (e) { log(`save failed ${e.message}`); }
        return GLib.SOURCE_REMOVE;
    });
}

function isCandidate(w) {
    if (!w || w.get_window_type() !== Meta.WindowType.NORMAL) return false;
    if (w.get_transient_for() || w.is_on_all_workspaces() || w.is_fullscreen() || w.minimized) return false;
    const cls = w.get_wm_class() ?? '';
    return _settings.get_strv('strip-wm-classes').some(c => c.toLowerCase() === cls.toLowerCase());
}

// VS Code: «файл — Проект — Visual Studio Code» → «Проект»
function keyOf(w) {
    const cls = w.get_wm_class() ?? '?';
    const parts = (w.get_title() ?? '').split(/ [—-] /).map(s => s.trim()).filter(Boolean);
    let name = parts.length >= 2 ? parts[parts.length - 2] : (parts[0] ?? '');
    name = name.replace(/^\[.*?\]\s*/, '').replace(/^●\s*/, '');
    return `${cls}:${name}`;
}

function stripWindows(ws) {
    const wins = ws.list_windows().filter(isCandidate);
    const idx = w => {
        const i = _state.order.indexOf(_winKey.get(w) ?? keyOf(w));
        return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    return wins.sort((a, b) => idx(a) - idx(b) || a.get_stable_sequence() - b.get_stable_sequence());
}

function workArea(ws) {
    return ws.get_work_area_for_monitor(global.display.get_primary_monitor());
}

// доля экрана с учётом зазоров: три колонки по 1/3 (и две по 1/2) ровно заполняют экран
// зазор подгоняется под экран, чтобы 1/2, 1/3 и 2/3 делились без остатка: тогда любые соседние
// колонки ровно встают в экран при любой прокрутке
function gapFor(wa) {
    const g0 = _settings.get_int('strip-gap');
    for (let d = 0; d <= 12; d++)
        for (const g of [g0 - d, g0 + d])
            if (g >= 0 && (wa.width + g) % 6 === 0) return g;
    return g0;
}

function colWidth(wa, part) {
    const gap = gapFor(wa);
    return Math.floor((wa.width + gap) * part - gap);
}

function widthOf(w, wa) {
    let saved = _state.widths[_winKey.get(w)];
    // ширина, выставленная пресетом, пересчитывается под текущий зазор и экран
    if (saved != null) for (const p of WIDTH_PRESETS) if (Math.abs(saved - colWidth(wa, p)) <= 8) saved = colWidth(wa, p);
    return Math.min(wa.width, Math.max(320, Math.round(saved ?? colWidth(wa, 1 / 3))));
}

function layout(ws, { keepFocus = true } = {}) {
    const wins = stripWindows(ws);
    if (!wins.length) return;
    const wa = workArea(ws);
    const gap = gapFor(wa);
    const widths = wins.map(w => widthOf(w, wa));
    let total = widths.reduce((a, b) => a + b, 0) + gap * (wins.length - 1);
    // доли округляются вниз: остаток в пару пикселей отдаём последней колонке, иначе по краям экрана щель
    const slack = wa.width - total;
    if (slack > 0 && slack <= wins.length) { widths[widths.length - 1] += slack; total = wa.width; }
    const wsKey = String(ws.index());
    let offset = _wsOffset.get(ws) ?? _state.offsets[wsKey] ?? 0;
    const focus = global.display.focus_window;
    // доводим ленту до окна только при смене фокуса: заголовки VS Code меняются постоянно, и иначе лента прыгала назад
    if (keepFocus && _reveal && focus && wins.includes(focus) && GLib.get_monotonic_time() - _lastScroll > 800000) {
        let x = 0;
        for (let i = 0; i < wins.length; i++) {
            if (wins[i] === focus) {
                if (x < offset) offset = x;
                if (x + widths[i] > offset + wa.width) offset = x + widths[i] - wa.width;
                break;
            }
            x += widths[i] + gap;
        }
    }
    if (keepFocus && focus && wins.includes(focus)) _reveal = false;
    offset = Math.max(0, Math.min(offset, Math.max(0, total - wa.width)));
    if (total <= wa.width) offset = -Math.round((wa.width - total) / 2);
    _state.offsets[wsKey] = Math.max(0, offset);
    _wsOffset.set(ws, Math.max(0, offset));
    let x = wa.x - offset;
    for (let i = 0; i < wins.length; i++) {
        const w = wins[i];
        if (w.is_maximized?.() || w.get_maximize_flags?.()) w.unmaximize();
        // Mutter держит на экране не меньше EDGE px — окно, у которого видно меньше, сразу прячем, иначе оно «залипает» у края
        const visible = x + widths[i] > wa.x + EDGE && x < wa.x + wa.width - EDGE;
        // Mutter не даёт увести окно целиком за экран: невидимые прячем у края под соседями
        const px = visible ? x : (x < wa.x ? wa.x - widths[i] + 1 : wa.x + wa.width - 1);
        // user_op=true: иначе Mutter держит окно целиком в рабочей области и лента не уезжает влево
        const cur = w.get_frame_rect();
        if (cur.width === widths[i] && cur.height === wa.height) {
            if (cur.x !== px || cur.y !== wa.y) w.move_frame(true, px, wa.y);
        } else w.move_resize_frame(true, px, wa.y, widths[i], wa.height);
        setHidden(w, !visible);
        x += widths[i] + gap;
    }
    const r = wins[0].get_frame_rect();
    if (_debug++ < 20) log(`ws${wsKey} n=${wins.length} wa=${wa.x},${wa.width} offset=${Math.round(offset)} first want=${wa.x - offset} got=${r.x},${r.width}`);
}

const _hidden = new Set();
let _reveal = false;
// индексы воркспейсов меняются (барабан), поэтому прокрутку в сессии держим по самому воркспейсу
const _wsOffset = new WeakMap();
let _wsSwitched = 0;
let _lastScroll = 0;
let _debug = 0;

function setHidden(w, hide) {
    const actor = w.get_compositor_private();
    if (!actor) return;
    if (hide) {
        if (!_hidden.has(w)) {
            _hidden.add(w);
            actor.hide();
            w.lower();
        }
    } else if (_hidden.has(w)) {
        _hidden.delete(w);
        actor.show();
    }
}

function showAll() {
    for (const w of _hidden) {
        try { w.get_compositor_private()?.show(); } catch { }
    }
    _hidden.clear();
}

function relayoutAll() {
    if (!enabled() || _grabbing) return;
    const wm = global.workspace_manager;
    for (let i = 0; i < wm.get_n_workspaces(); i++) layout(wm.get_workspace_by_index(i));
    saveSoon();
}

function relayoutSoon() {
    if (_relayoutSource) return;
    _relayoutSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
        _relayoutSource = 0;
        safe(relayoutAll)();
        return GLib.SOURCE_REMOVE;
    });
}

function insertKey(key, afterKey) {
    if (_state.order.includes(key)) return;
    const i = afterKey ? _state.order.indexOf(afterKey) : -1;
    if (i < 0) _state.order.push(key);
    else _state.order.splice(i + 1, 0, key);
}

function track(w) {
    if (_winSignals.has(w)) return;
    const focus = global.display.focus_window;
    const key = keyOf(w);
    _winKey.set(w, key);
    if (isCandidate(w)) insertKey(key, focus && focus !== w ? _winKey.get(focus) : null);
    const ids = [
        w.connect('notify::title', safe(() => onTitle(w))),
        w.connect('workspace-changed', () => relayoutSoon()),
        w.connect('notify::minimized', () => relayoutSoon()),
        w.connect('notify::fullscreen', () => relayoutSoon()),
        w.connect('unmanaged', () => untrack(w)),
    ];
    _winSignals.set(w, ids);
    relayoutSoon();
}

function untrack(w) {
    for (const id of _winSignals.get(w) ?? []) {
        try { w.disconnect(id); } catch { }
    }
    _winSignals.delete(w);
    _winKey.delete(w);
    _hidden.delete(w);
    relayoutSoon();
}

// окно появляется с заголовком «Visual Studio Code», проект приходит позже:
// временный ключ заменяется сохранённым местом проекта
function onTitle(w) {
    const old = _winKey.get(w);
    const key = keyOf(w);
    if (key === old) return;
    _winKey.set(w, key);
    const i = _state.order.indexOf(old);
    const taken = [..._winKey.entries()].some(([o, k]) => o !== w && k === old);
    if (_state.order.includes(key)) {
        if (i >= 0 && !taken) _state.order.splice(i, 1);
    } else if (i >= 0 && !taken) {
        _state.order[i] = key;
        if (_state.widths[old] && !_state.widths[key]) _state.widths[key] = _state.widths[old];
    } else insertKey(key, old);
    relayoutSoon();
}

function onGrabEnd(w, op) {
    _grabbing = false;
    if (!w || !isCandidate(w)) return relayoutSoon();
    const key = _winKey.get(w);
    const r = w.get_frame_rect();
    const moving = op === Meta.GrabOp.MOVING || op === Meta.GrabOp.KEYBOARD_MOVING;
    if (!moving) {
        _state.widths[key] = r.width;
    } else {
        const ws = w.get_workspace();
        const others = stripWindows(ws).filter(o => o !== w);
        const cx = r.x + r.width / 2;
        let pos = others.findIndex(o => {
            const or = o.get_frame_rect();
            return cx < or.x + or.width / 2;
        });
        if (pos < 0) pos = others.length;
        _state.order = _state.order.filter(k => k !== key);
        const anchor = pos < others.length ? _winKey.get(others[pos]) : null;
        const ai = anchor ? _state.order.indexOf(anchor) : -1;
        if (ai < 0) _state.order.push(key);
        else _state.order.splice(ai, 0, key);
    }
    relayoutSoon();
}

function activeStrip() {
    const ws = global.workspace_manager.get_active_workspace();
    return [ws, stripWindows(ws)];
}

function focusNeighbour(dir) {
    const [, wins] = activeStrip();
    if (!wins.length) return;
    let i = wins.indexOf(global.display.focus_window);
    i = i < 0 ? 0 : Math.max(0, Math.min(wins.length - 1, i + dir));
    wins[i].activate(global.get_current_time());
    relayoutSoon();
}

function moveFocused(dir) {
    const [, wins] = activeStrip();
    const w = global.display.focus_window;
    const i = wins.indexOf(w);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= wins.length) return;
    const a = _state.order.indexOf(_winKey.get(w));
    const b = _state.order.indexOf(_winKey.get(wins[j]));
    if (a < 0 || b < 0) return;
    [_state.order[a], _state.order[b]] = [_state.order[b], _state.order[a]];
    _reveal = true;
    relayoutSoon();
}

function cycleWidth() {
    const [ws, wins] = activeStrip();
    const w = global.display.focus_window;
    if (!wins.includes(w)) return;
    const wa = workArea(ws);
    const gap = gapFor(wa);
    const cur = (w.get_frame_rect().width + gap) / (wa.width + gap);
    const next = WIDTH_PRESETS.find(p => p > cur + 0.02) ?? WIDTH_PRESETS[0];
    _state.widths[_winKey.get(w)] = colWidth(wa, next);
    _reveal = true;
    relayoutSoon();
}

function onScroll(_actor, event) {
    if (!enabled() || event.type() !== Clutter.EventType.SCROLL) return Clutter.EVENT_PROPAGATE;
    const mods = event.get_state();
    if (!(mods & Clutter.ModifierType.MOD4_MASK) || !(mods & Clutter.ModifierType.SHIFT_MASK))
        return Clutter.EVENT_PROPAGATE;
    const [ws, wins] = activeStrip();
    if (!wins.length) return Clutter.EVENT_PROPAGATE;
    let d = 0;
    const dir = event.get_scroll_direction();
    if (dir === Clutter.ScrollDirection.SMOOTH) {
        const [dx, dy] = event.get_scroll_delta();
        d = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * 40;
    } else if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) d = -SCROLL_STEP;
    else d = SCROLL_STEP;
    const k = String(ws.index());
    _lastScroll = GLib.get_monotonic_time();
    _reveal = false;
    _state.offsets[k] = (_wsOffset.get(ws) ?? _state.offsets[k] ?? 0) + d;
    _wsOffset.set(ws, _state.offsets[k]);
    safe(() => layout(ws, { keepFocus: false }))();
    saveSoon();
    return Clutter.EVENT_STOP;
}

// окна ленты, разъехавшиеся по воркспейсам (stack-правило, старая сессия), собираем к первому
function gather() {
    if (!enabled()) return;
    const all = global.get_window_actors().map(a => a.meta_window).filter(isCandidate);
    if (all.length < 2) return;
    const idx = w => { const i = _state.order.indexOf(_winKey.get(w)); return i < 0 ? 1e9 : i; };
    all.sort((a, b) => idx(a) - idx(b));
    const home = all[0].get_workspace();
    for (const w of all.slice(1))
        if (w.get_workspace() !== home) w.change_workspace(home);
    relayoutSoon();
}

function onEnabledChanged() {
    if (!enabled()) showAll();
    if (enabled()) {
        for (const a of global.get_window_actors()) safe(track)(a.meta_window);
        safe(gather)();
    }
}

export function install(settings) {
    _settings = settings;
    loadState();
    if (settings.get_boolean('strip-dev-eval')) global.context.unsafe_mode = true;
    const d = global.display;
    _signals.push([d, d.connect('window-created', (_d, w) => safe(track)(w))]);
    _signals.push([d, d.connect('grab-op-begin', () => { _grabbing = true; })]);
    _signals.push([d, d.connect('grab-op-end', (_d, w, op) => safe(onGrabEnd)(w, op))]);
    _signals.push([d, d.connect('notify::focus-window', () => { if (GLib.get_monotonic_time() - _wsSwitched > 700000) _reveal = true; relayoutSoon(); })]);
    _signals.push([d, d.connect('workareas-changed', () => relayoutSoon())]);
    const wm = global.workspace_manager;
    _signals.push([wm, wm.connect('active-workspace-changed', () => { _wsSwitched = GLib.get_monotonic_time(); _reveal = false; })]);
    _signals.push([global.stage, global.stage.connect('captured-event', safe(onScroll))]);
    _signals.push([settings, settings.connect('changed::strip-enabled', safe(onEnabledChanged))]);
    _signals.push([settings, settings.connect('changed::strip-wm-classes', () => relayoutSoon())]);
    for (const a of global.get_window_actors()) safe(track)(a.meta_window);
    const mode = Shell.ActionMode.NORMAL;
    for (const [key, fn] of KEYS) {
        if (Main.wm.addKeybinding(key, settings, Meta.KeyBindingFlags.NONE, mode, safe(() => enabled() && fn())))
            _keys.push(key);
    }
    relayoutSoon();
    _gatherSource = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
        _gatherSource = 0;
        safe(gather)();
        return GLib.SOURCE_REMOVE;
    });
    log(`installed, enabled=${enabled()}`);
}

export function uninstall() {
    for (const [obj, id] of _signals) {
        try { obj.disconnect(id); } catch { }
    }
    _signals = [];
    for (const w of [..._winSignals.keys()]) {
        for (const id of _winSignals.get(w)) {
            try { w.disconnect(id); } catch { }
        }
    }
    _winSignals.clear();
    _winKey.clear();
    showAll();
    for (const k of _keys) Main.wm.removeKeybinding(k);
    _keys = [];
    if (_gatherSource) GLib.source_remove(_gatherSource);
    _gatherSource = 0;
    if (_relayoutSource) GLib.source_remove(_relayoutSource);
    _relayoutSource = 0;
    if (_saveSource) {
        GLib.source_remove(_saveSource);
        _saveSource = 0;
        try {
            GLib.mkdir_with_parents(STATE_DIR, 0o755);
            GLib.file_set_contents(STATE_FILE, JSON.stringify(_state, null, 1));
        } catch { }
    }
    _settings = null;
}
