import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { Topology } from './lib/topology.js';
import { WorkspaceOps } from './lib/workspaces.js';
import { Navigator } from './lib/navigator.js';
import { Keybindings } from './lib/keybindings.js';
import { SystemKeys } from './lib/system-keys.js';
import { Indicator } from './lib/indicator.js';
import { BranchedIndicator } from './lib/branched-indicator.js';
import { Swipes } from './lib/swipes.js';
import * as OverviewPatch from './lib/overview-patch.js';
import * as AnimationPatch from './lib/animation-patch.js';
import * as VerticalSwipe from './lib/vertical-swipe.js';
import * as AutoCleanup from './lib/auto-cleanup.js';
import * as WorkspacesViewPatch from './lib/workspaces-view-patch.js';
import * as WindowRules from './lib/window-rules.js';
import * as PipPin from './lib/pip-pin.js';
import * as SteamRepaint from './lib/steam-repaint.js';
import * as PreviewIcons from './lib/preview-icons.js';
import * as Autostart from './lib/autostart.js';
import * as ScrollStrip from './lib/scroll-strip.js';
import { FocusService } from './lib/focus-service.js';

const OUR_KEY_NAMES = [
    'switch-up', 'switch-down', 'switch-left', 'switch-right',
    'create-up', 'create-down', 'extend-row-right', 'extend-row-left',
    'move-window-up', 'move-window-down', 'move-window-left', 'move-window-right',
    'remove-current',
];

const MUTTER_SCHEMA = 'org.gnome.mutter';
const DYNAMIC_KEY = 'dynamic-workspaces';

export default class WorkspaceBranchExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._mutter = new Gio.Settings({ schema_id: MUTTER_SCHEMA });

        // Static workspaces — иначе Mutter сам добавляет/удаляет последний пустой
        // и наша топология рассинхронизируется.
        this._dynamicWasOn = this._mutter.get_boolean(DYNAMIC_KEY);
        if (this._dynamicWasOn)
            this._mutter.set_boolean(DYNAMIC_KEY, false);

        this._topology = new Topology(this._settings);
        this._topology.load();

        this._ops = new WorkspaceOps(this._topology);
        this._navigator = new Navigator(this._topology, this._ops, this._settings);

        // Снимаем пересекающиеся системные accel-ы ДО регистрации наших,
        // иначе Mutter откажет в регистрации — Super+Down уйдёт в unmaximize.
        this._systemKeys = new SystemKeys(this._settings, OUR_KEY_NAMES);
        this._systemKeys.install();

        this._keybindings = new Keybindings(this._settings, this._navigator);
        this._keybindings.enable();

        const wm = global.workspace_manager;

        // Восстановление отростков после рестарта shell (Wayland теряет воркспейсы).
        // Сигналы подключаем ПОСЛЕ — чтобы append_new_workspace не путал handlerы.
        this._restoreAppendages();

        this._addedSignal = wm.connect('workspace-added',
            (_wm, idx) => this._topology.onWorkspaceAdded(idx));
        this._removedSignal = wm.connect('workspace-removed',
            (_wm, idx) => this._topology.onWorkspaceRemoved(idx));

        // Drum-инвариант: «активный всегда в main row». Активации воркспейса
        // мимо нашего switchUp/Down (клик по app в dock, по window-preview
        // в overview, app.activate из autostart) ловим тут. Проверку
        // отодвигаем в idle — иначе синхронная рекурсия rotateColumn в
        // пути обработки scroll/keybind ломала smooth scroll по панели.
        this._activeChangedSignal = wm.connect('active-workspace-changed',
            () => this._queueDrumInvariant());

        // Индикатор подписывается на те же сигналы — порядок connect гарантирует,
        // что topology обновится первой, а индикатор отрисует уже актуальное состояние.
        this._installIndicator();
        this._indicatorSettingId = this._settings.connect('changed::branched-indicator',
            () => this._reinstallIndicator());

        // Замена _thumbnailsBox в overview на наш GridThumbnailsBox для 2D-раскладки и DnD.
        OverviewPatch.install(this._topology, this._ops, this._settings);

        // Patch animateSwitch — пропускаем горизонтальный slide для
        // вертикальных/диагональных переходов (main↔отросток в топологии).
        AnimationPatch.install(this._topology);

        // gesture-override: захват 3-finger под вертикаль + overview на 4-finger.
        // Выкл по умолчанию — нативное 3-finger поведение остаётся.
        const gestureOverride = this._settings.get_boolean('gesture-override');

        // Super+scroll → switchUp/Down и scroll-over-panel работают всегда;
        // 4-finger лестница и захват 3-finger — только при gesture-override.
        this._swipes = new Swipes(this._navigator, gestureOverride);
        this._swipes.enable();

        // Native-style 3-finger vertical swipe with progress — только когда
        // мы реально забрали 3-finger у нативного overview.
        if (gestureOverride)
            VerticalSwipe.install(this._topology);

        // Авто-удаление пустых отростков при switch / window close.
        AutoCleanup.install(this._topology, this._ops);

        // Замена WorkspacesView через subclass+swap для 2D layout.
        WorkspacesViewPatch.install(this._topology);

        // Picture-in-Picture видео закрепляем на всех воркспейсах — иначе на
        // статических воркспейсах оно теряется при переключении колонки.
        // Ставим ДО WindowRules: pip-pin подключается к window-created первым,
        // его idle-колбэк успевает выставить on-all-workspaces раньше, и
        // WindowRules видит флаг и не роутит PiP в колонку приложения.
        PipPin.install(this._settings);
        SteamRepaint.install();

        // Window-routing engine читает правила прямо из window-rules.
        // Autostart раз за сессию запускает .desktop у правил с autostart=true.
        WindowRules.install(this._topology, this._ops, this._settings);

        // Иконки в превью/alt-tab для окон без .desktop (Unity): берём их из
        // поля `icon` того же правила, что роутит окно. Ставим ПОСЛЕ
        // WindowRules — фолбэк спрашивает у него правило для окна.
        PreviewIcons.install();

        Autostart.install(this._settings);
        ScrollStrip.install(this._settings);

        // D-Bus сервис для внешней фокусировки окон — home-kit-dash и
        // прочие скрипты дёргают gdbus, чтобы реально активировать окно
        // (Wayland focus-stealing prevention иначе превращает `code <path>`
        // в badge без фокуса).
        console.log('[workspace-branch] starting FocusService…');
        this._focusService = new FocusService();
        this._focusService.enable();
    }

    _installIndicator() {
        if (this._settings.get_boolean('branched-indicator')) {
            this._branched = new BranchedIndicator(this._topology, this._settings);
            if (this._branched.install()) return;
            // Не смогли подцепиться к ActivitiesButton — фолбэк на standalone.
            this._branched = null;
        }
        this._indicator = new Indicator(this._topology);
        Main.panel.addToStatusArea('workspace-branch', this._indicator);
    }

    _uninstallIndicator() {
        this._branched?.uninstall();
        this._branched = null;
        this._indicator?.destroy();
        this._indicator = null;
    }

    _reinstallIndicator() {
        this._uninstallIndicator();
        this._installIndicator();
    }

    _queueDrumInvariant() {
        if (this._drumInvariantSource) return;
        this._drumInvariantSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._drumInvariantSource = 0;
            this._enforceDrumInvariant();
            return GLib.SOURCE_REMOVE;
        });
    }

    _enforceDrumInvariant() {
        if (this._rotating) return;
        if (!this._settings?.get_boolean('drum-rotation')) return;
        const wm = global.workspace_manager;
        const idx = wm.get_active_workspace_index();
        const pos = this._topology?.positionOf(idx);
        if (!pos || pos.layer === 0) return;
        this._rotating = true;
        try {
            const direction = pos.layer > 0 ? 'down' : 'up';
            const steps = Math.abs(pos.layer);
            for (let i = 0; i < steps; i++) {
                if (!this._ops.rotateColumn(pos.col, direction)) break;
            }
        } finally {
            this._rotating = false;
        }
    }

    _restoreAppendages() {
        const wm = global.workspace_manager;
        const have = wm.n_workspaces;
        const need = this._topology.mainRowSize + this._topology.appendageCount;
        for (let i = have; i < need; i++)
            wm.append_new_workspace(false, global.get_current_time());
    }

    // Удаляем отростки без окон. Идём с конца, чтобы Mutter сдвигал индексы
    // только тех, что мы уже не трогаем; topology splice'ает массив с того же конца.
    _dropEmptyAppendages() {
        const wm = global.workspace_manager;
        const t = this._topology;
        for (let idx = wm.n_workspaces - 1; idx >= t.mainRowSize; idx--) {
            const ws = wm.get_workspace_by_index(idx);
            if (!ws) continue;
            if (ws.list_windows().length === 0 && !t.isPinned(idx))
                this._ops.remove(idx);
        }
    }

    disable() {
        this._focusService?.disable();
        this._focusService = null;

        PipPin.uninstall();
        SteamRepaint.uninstall();
        ScrollStrip.uninstall();
        Autostart.uninstall();
        PreviewIcons.uninstall();   // до WindowRules — фолбэк зависит от него
        WindowRules.uninstall();
        WorkspacesViewPatch.uninstall();
        AutoCleanup.uninstall();
        VerticalSwipe.uninstall();

        this._swipes?.disable();
        this._swipes = null;

        AnimationPatch.uninstall();
        OverviewPatch.uninstall();

        if (this._indicatorSettingId) {
            this._settings.disconnect(this._indicatorSettingId);
            this._indicatorSettingId = 0;
        }
        this._uninstallIndicator();

        const wm = global.workspace_manager;
        if (this._addedSignal) {
            wm.disconnect(this._addedSignal);
            this._addedSignal = null;
        }
        if (this._removedSignal) {
            wm.disconnect(this._removedSignal);
            this._removedSignal = null;
        }
        if (this._activeChangedSignal) {
            wm.disconnect(this._activeChangedSignal);
            this._activeChangedSignal = null;
        }
        if (this._drumInvariantSource) {
            GLib.source_remove(this._drumInvariantSource);
            this._drumInvariantSource = 0;
        }

        if (this._settings?.get_boolean('forget-empty-on-disable'))
            this._dropEmptyAppendages();

        this._keybindings?.disable();
        this._keybindings = null;
        this._systemKeys?.restore();
        this._systemKeys = null;
        this._navigator = null;
        this._ops = null;
        this._topology = null;

        if (this._dynamicWasOn && this._mutter)
            this._mutter.set_boolean(DYNAMIC_KEY, true);
        this._mutter = null;
        this._settings = null;
    }
}
