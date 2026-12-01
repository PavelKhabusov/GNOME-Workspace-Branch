// D-Bus surface for raising/focusing windows from outside the shell —
// callers (home-kit-dash, scripts) can ask the extension to bring a
// matching window to the foreground, bypassing Wayland's focus-stealing
// prevention which otherwise turns external `code <path>` invocations
// into mere taskbar badges.
//
// All methods take a timestamp of `global.get_current_time()` and use
// `window.activate(timestamp)` so Mutter accepts the request as a
// user-initiated focus change.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

const IFACE = `
<node>
  <interface name="dev.pavel.WorkspaceBranch.Focus">
    <!-- Focus the first window whose wm_class matches \`cls\`.
         Returns true on success. -->
    <method name="FocusByClass">
      <arg type="s" direction="in" name="cls"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- Focus the window that best matches \`needle\` (case-insensitive).
         Editor titles read "<file> - <project> - App", so an exact
         "<project>" segment wins over a mere substring. Pass \`cls\` to
         restrict the search to one app (empty string = any window), which
         keeps a browser tab named after the project from stealing the
         match. Returns true on success. -->
    <method name="FocusByTitle">
      <arg type="s" direction="in" name="needle"/>
      <arg type="s" direction="in" name="cls"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- Try title match first, fall back to class match. Designed for
         the home-kit-dash "Open in VS Code" action: pass the workspace
         basename + the app's wm_class. Returns true on success. -->
    <method name="FocusByTitleOrClass">
      <arg type="s" direction="in" name="needle"/>
      <arg type="s" direction="in" name="cls"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- Politely close the first window whose title contains \`needle\`,
         falling back to class match. Uses Meta.Window.delete() so the app
         gets WM_DELETE and can prompt about unsaved changes. -->
    <method name="CloseByTitleOrClass">
      <arg type="s" direction="in" name="needle"/>
      <arg type="s" direction="in" name="cls"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- Press and release one key on a virtual keyboard, delivered to
         whatever has focus. Used by home-kit-dash to submit a prompt it has
         placed in the Claude Code chat input (the extension can prefill the
         input but exposes no "send"). Only a short whitelist of keys is
         accepted: Return, KP_Enter, Escape. -->
    <method name="PressKey">
      <arg type="s" direction="in" name="key"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- Paste text into whatever has focus (clipboard + Ctrl+V), then
         optionally press Enter. Works for any text, Cyrillic included,
         which per-key typing can't guarantee. The user's clipboard is put
         back afterwards. -->
    <!-- Paste images (as real clipboard images, so a chat input attaches
         them) and then text into whatever has focus, optionally pressing
         Enter. images are absolute paths to PNG files. -->
    <method name="PasteMessage">
      <arg type="s" direction="in" name="text"/>
      <arg type="as" direction="in" name="images"/>
      <arg type="b" direction="in" name="submit"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <method name="PasteText">
      <arg type="s" direction="in" name="text"/>
      <arg type="b" direction="in" name="submit"/>
      <arg type="b" direction="out" name="ok"/>
    </method>
    <!-- List visible windows as JSON [{id, class, title, focused}]. Debug aid. -->
    <method name="ListWindows">
      <arg type="s" direction="out" name="json"/>
    </method>
  </interface>
</node>`;

const PATH = '/dev/pavel/WorkspaceBranch/Focus';

export class FocusService {
    constructor() {
        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE, this);
    }

    enable() {
        try {
            this._dbus.export(Gio.DBus.session, PATH);
            console.log(`[workspace-branch] focus service exported at ${PATH}`);
        } catch (e) {
            console.warn(`[workspace-branch] focus service export failed: ${e}`);
        }
    }

    disable() {
        try { this._dbus.unexport(); } catch { /* ignore */ }
        this._vkbd?.run_dispose?.();
        this._vkbd = null;
    }

    // Returns the array of [Meta.Window] currently known to Mutter, newest first.
    _windows() {
        return global.get_window_actors()
            .map(a => a.meta_window)
            .filter(w => !!w);
    }

    _activate(win) {
        const ws = win.get_workspace();
        const ts = global.get_current_time();
        if (ws && global.workspace_manager.get_active_workspace() !== ws) {
            ws.activate(ts);
        }
        if (win.minimized) win.unminimize();
        win.activate(ts);
        // raise() ensures the window is at the top of the WM stack even when
        // activate() alone wasn't enough (e.g. another app held focus very
        // recently and Mutter is in focus-stealing-prevention mode).
        win.raise();
    }

    FocusByClass(cls) {
        const target = cls?.toLowerCase();
        if (!target) return false;
        for (const w of this._windows()) {
            const wc = (w.get_wm_class() || '').toLowerCase();
            if (wc === target) {
                this._activate(w);
                return true;
            }
        }
        return false;
    }

    // Editors title their windows "<file> - <project> - Visual Studio Code",
    // so the project name is its own " - "-separated segment. Matching that
    // segment exactly beats a substring test: "IMV" used to grab whatever
    // else happened to carry the word (a browser tab, a chat), and short
    // names matched half the desktop.
    _titleSegments(w) {
        return (w.get_title() || '')
            .toLowerCase()
            .split(/\s[-—]\s/)
            .map(s => s.trim())
            .filter(Boolean);
    }

    _rank(w, needle, cls) {
        const segs = this._titleSegments(w);
        const classMatches = !cls || (w.get_wm_class() || '').toLowerCase() === cls;
        // An exact segment in the right app is the only unambiguous hit.
        if (segs.includes(needle)) return classMatches ? 3 : 1;
        if (!classMatches) return 0;
        // Same app, name appears somewhere in the title — good enough when
        // nothing matched exactly (e.g. a renamed workspace).
        return segs.some(s => s.includes(needle)) ? 2 : 0;
    }

    /** Focus the best window for `needle`; `cls` (optional) restricts the
     *  search to one app so unrelated windows can't win the match. */
    FocusByTitle(needle, cls) {
        const n = needle?.toLowerCase();
        if (!n) return false;
        const c = cls?.toLowerCase() || '';
        let best = null;
        let bestRank = 0;
        for (const w of this._windows()) {
            const rank = this._rank(w, n, c);
            // Prefer a higher rank; among equals keep the first (newest).
            if (rank > bestRank) {
                best = w;
                bestRank = rank;
            }
        }
        if (!best) return false;
        this._activate(best);
        return true;
    }

    FocusByTitleOrClass(needle, cls) {
        return this.FocusByTitle(needle, cls) || this.FocusByClass(cls);
    }

    CloseByTitleOrClass(needle, cls) {
        const n = needle?.toLowerCase();
        const c = cls?.toLowerCase();
        if (n) {
            let best = null;
            let bestRank = 0;
            for (const w of this._windows()) {
                const rank = this._rank(w, n, c || '');
                if (rank > bestRank) {
                    best = w;
                    bestRank = rank;
                }
            }
            if (best) {
                best.delete(global.get_current_time());
                return true;
            }
        }
        // Title didn't match — try class. Picks the first window of that
        // class, which is fine when the caller only has one such window
        // open; otherwise prefer the title-based call.
        for (const w of this._windows()) {
            const wc = (w.get_wm_class() || '').toLowerCase();
            if (c && wc === c) {
                w.delete(global.get_current_time());
                return true;
            }
        }
        return false;
    }

    _keyboard() {
        if (!this._vkbd) {
            const backend = global.stage.context?.get_backend?.() ?? Clutter.get_default_backend();
            const seat = backend.get_default_seat();
            this._vkbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        return this._vkbd;
    }

    PressKey(key) {
        const ALLOWED = { Return: Clutter.KEY_Return, KP_Enter: Clutter.KEY_KP_Enter, Escape: Clutter.KEY_Escape };
        const keyval = ALLOWED[key];
        if (keyval === undefined) return false;
        const kbd = this._keyboard();
        const t = GLib.get_monotonic_time();
        kbd.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t + 1000, keyval, Clutter.KeyState.RELEASED);
        return true;
    }

    _tap(keyval, t) {
        const kbd = this._keyboard();
        kbd.notify_keyval(t, keyval, Clutter.KeyState.PRESSED);
        kbd.notify_keyval(t + 1000, keyval, Clutter.KeyState.RELEASED);
    }

    _ctrlV() {
        const kbd = this._keyboard();
        const t = GLib.get_monotonic_time();
        const KEY_LEFTCTRL = 29, KEY_V = 47;
        kbd.notify_key(t, KEY_LEFTCTRL, Clutter.KeyState.PRESSED);
        kbd.notify_key(t + 1000, KEY_V, Clutter.KeyState.PRESSED);
        kbd.notify_key(t + 2000, KEY_V, Clutter.KeyState.RELEASED);
        kbd.notify_key(t + 3000, KEY_LEFTCTRL, Clutter.KeyState.RELEASED);
    }

    _enter() {
        const kbd = this._keyboard();
        const t = GLib.get_monotonic_time();
        kbd.notify_key(t, 28, Clutter.KeyState.PRESSED);
        kbd.notify_key(t + 1000, 28, Clutter.KeyState.RELEASED);
    }

    PasteMessage(text, images, submit) {
        const clip = St.Clipboard.get_default();
        const type = St.ClipboardType.CLIPBOARD;
        clip.get_text(type, (_c, previous) => {
            // [delay ms, action] — each step waits for the previous one to
            // land; the chat needs a moment to ingest each pasted image.
            const steps = [];
            for (const path of images ?? []) {
                steps.push([60, () => {
                    try {
                        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
                        clip.set_content(type, 'image/png', GLib.Bytes.new(bytes));
                    } catch (e) {
                        console.warn(`[workspace-branch] PasteMessage: ${path}: ${e}`);
                    }
                }]);
                steps.push([80, () => this._ctrlV()]);
                steps.push([500, () => {}]);
            }
            if (text) {
                steps.push([60, () => clip.set_text(type, text)]);
                steps.push([80, () => this._ctrlV()]);
            }
            if (submit) steps.push([300, () => this._enter()]);
            steps.push([400, () => clip.set_text(type, previous ?? '')]);
            const run = i => {
                if (i >= steps.length) return;
                const [delay, fn] = steps[i];
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                    fn();
                    run(i + 1);
                    return GLib.SOURCE_REMOVE;
                });
            };
            run(0);
        });
        return true;
    }

    PasteText(text, submit) {
        if (typeof text !== 'string' || text.length === 0) return false;
        const clip = St.Clipboard.get_default();
        const type = St.ClipboardType.CLIPBOARD;
        clip.get_text(type, (_c, previous) => {
            clip.set_text(type, text);
            // Let the clipboard owner settle before the paste reads it.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                const kbd = this._keyboard();
                const t = GLib.get_monotonic_time();
                // Physical evdev keycodes, not keyvals: with a non-Latin
                // layout active (ru) the keyval "v" isn't on the keymap, so
                // notify_keyval silently sent nothing and the paste never
                // happened. Ctrl+V by key position works in any layout.
                const KEY_LEFTCTRL = 29, KEY_V = 47;
                kbd.notify_key(t, KEY_LEFTCTRL, Clutter.KeyState.PRESSED);
                kbd.notify_key(t + 1000, KEY_V, Clutter.KeyState.PRESSED);
                kbd.notify_key(t + 2000, KEY_V, Clutter.KeyState.RELEASED);
                kbd.notify_key(t + 3000, KEY_LEFTCTRL, Clutter.KeyState.RELEASED);
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
                    if (submit) {
                        const KEY_ENTER = 28;
                        const t2 = GLib.get_monotonic_time();
                        kbd.notify_key(t2, KEY_ENTER, Clutter.KeyState.PRESSED);
                        kbd.notify_key(t2 + 1000, KEY_ENTER, Clutter.KeyState.RELEASED);
                    }
                    // Restore what the user had copied.
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                        clip.set_text(type, previous ?? '');
                        return GLib.SOURCE_REMOVE;
                    });
                    return GLib.SOURCE_REMOVE;
                });
                return GLib.SOURCE_REMOVE;
            });
        });
        return true;
    }

    ListWindows() {
        const out = this._windows().map(w => ({
            id: w.get_id(),
            class: w.get_wm_class() || '',
            title: w.get_title() || '',
            focused: w.has_focus(),
            workspace: w.get_workspace()?.index() ?? -1,
        }));
        return JSON.stringify(out);
    }
}
