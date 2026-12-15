// Замена WorkspacesView (большой actor с workspace previews в overview) на
// собственный subclass, который раскладывает workspaces в 2D по нашей topology.
//
// Подход тот же, что с GridThumbnailsBox: создаём подкласс через
// GObject.registerClass — для нового GType работает override vfunc_allocate.
// Затем patch'им WorkspacesDisplay._updateWorkspacesViews чтобы для primary
// monitor создавал наш subclass.

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WSV from 'resource:///org/gnome/shell/ui/workspacesView.js';
import { WorkspaceLayout } from 'resource:///org/gnome/shell/ui/workspace.js';

let _topology = null;
let _origUpdate = null;
let _display = null;
let _origAdjust = null;

function layerExtents(t) {
    let maxUp = 0, maxDown = 0;
    for (let c = 0; c < t.mainRowSize; c++) {
        for (let l = -1; t.indexAt(c, l) !== null; l--)
            if (-l > maxUp) maxUp = -l;
        for (let l = 1; t.indexAt(c, l) !== null; l++)
            if (l > maxDown) maxDown = l;
    }
    return { maxUp, maxDown };
}

function monitorRatio(view) {
    const m = Main.layoutManager.monitors[view._monitorIndex];
    return m && m.height > 0 ? m.width / m.height : 16 / 9;
}

// Полоски соседних слоёв обрезаются краем вида — плавно гасим верх и низ.
// Доля высоты вида, на которой прозрачность растёт от 0 до 1 (чуть больше
// «peek» из vfunc_allocate, чтобы активный воркспейс остался нетронутым).
const EDGE_FADE = 0.09;

let EdgeFadeEffect = null;
try {
    EdgeFadeEffect = GObject.registerClass(
    class EdgeFadeEffect extends Clutter.ShaderEffect {
        vfunc_get_static_snippet() {
            return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, '',
                `float ef_y = cogl_tex_coord_in[0].y;
                 float ef_a = smoothstep(0.0, ${EDGE_FADE.toFixed(3)}, ef_y) *
                              smoothstep(0.0, ${EDGE_FADE.toFixed(3)}, 1.0 - ef_y);
                 cogl_color_out *= ef_a;`);
        }
    });
} catch (e) {
    console.warn(`[workspace-branch] edge fade unavailable: ${e.message}`);
}

const PIVOT_TIME = 250;
const INACTIVE_SCALE = 0.94;
// Прозрачность соседей сверху/снизу, от которых видна только полоска.
const STRIP_OPACITY = 150;

// Нативный WorkspacesView живёт в 1D: центр вида — scrollAdjustment по
// линейному индексу, видны только соседи index±1. В сетке это ломается:
// переход main → отросток «проезжает» через все промежуточные индексы
// (слайд вбок вместо вертикали), а после вращения барабана adjustment
// доезжает до старого индекса, где уже лежит другой воркспейс. Поэтому
// центр (pivot) ведём сами, в координатах (col, layer).
const GridWorkspacesView = GObject.registerClass({
    Properties: {
        'pivot-t': GObject.ParamSpec.double(
            'pivot-t', null, null, GObject.ParamFlags.READWRITE, 0, 1, 1),
    },
}, class GridWorkspacesView extends WSV.WorkspacesView {
    _init(...args) {
        super._init(...args);
        // Соседи в 2D могут overflow за allocation — клипим, чтобы не
        // перекрывать dock и search bar.
        this.clip_to_allocation = true;

        try {
            if (EdgeFadeEffect) {
                this._edgeFade = new EdgeFadeEffect();
                this.add_effect(this._edgeFade);
            }
        } catch (e) {
            this._edgeFade = null;
        }

        this._pivotT = 1;
        this._pivotFrom = null;
        this._pivotTo = null;
        this._pivotWs = null;
        this._pivotPos = null;
        this._pivotLater = 0;
        this._syncPivot();

        const wm = global.workspace_manager;
        wm.connectObject(
            'workspaces-reordered', () => this._onReordered(),
            'notify::n-workspaces', () => this._queuePivotSync(),
            'active-workspace-changed', () => this._queuePivotSync(), this);
        this.connect('destroy', () => {
            if (this._pivotLater) {
                global.compositor.get_laters().remove(this._pivotLater);
                this._pivotLater = 0;
            }
        });
    }

    get pivot_t() {
        return this._pivotT ?? 1;
    }

    set pivot_t(v) {
        if (this._pivotT === v) return;
        this._pivotT = v;
        this._updateWorkspacesState();
        this.queue_relayout();
    }

    _posOf(metaWorkspace) {
        const idx = metaWorkspace ? metaWorkspace.index() : -1;
        return idx >= 0 && _topology ? _topology.positionOf(idx) : null;
    }

    // Центр вида в (col, layer). Во время жеста — по scrollAdjustment (палец
    // ведёт его дробно), иначе — своя анимация from → to.
    _pivot() {
        const t = _topology;
        if (this._gestureActive || !this._pivotTo) {
            const v = this._scrollAdjustment.value;
            const lo = Math.floor(v);
            const frac = v - lo;
            const pLo = t.positionOf(lo) ?? t.positionOf(0) ?? { col: 0, layer: 0 };
            const pHi = t.positionOf(Math.ceil(v)) ?? pLo;
            return {
                col:   pLo.col   + (pHi.col   - pLo.col)   * frac,
                layer: pLo.layer + (pHi.layer - pLo.layer) * frac,
            };
        }
        const f = this._pivotFrom, to = this._pivotTo, k = this._pivotT;
        return {
            col:   f.col   + (to.col   - f.col)   * k,
            layer: f.layer + (to.layer - f.layer) * k,
        };
    }

    // Вращение барабана — несколько reorder подряд, топология в это время уже
    // новая, а порядок Mutter ещё промежуточный. Синхронизируемся один раз,
    // перед отрисовкой кадра.
    _queuePivotSync() {
        if (this._pivotLater) return;
        this._pivotLater = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW, () => {
                this._pivotLater = 0;
                this._syncPivot();
                return GLib.SOURCE_REMOVE;
            });
    }

    _onReordered() {
        // Нативная анимация adjustment целится в индекс ДО перестановки —
        // обрываем её, иначе вид доедет до чужого воркспейса.
        const adj = this._scrollAdjustment;
        if (!this._gestureActive) {
            adj.remove_transition('value');
            adj.value = global.workspace_manager.get_active_workspace_index();
            this._animating = false;
        }
        this._queuePivotSync();
    }

    _syncPivot() {
        if (!_topology) return;
        const active = global.workspace_manager.get_active_workspace();
        const pos = this._posOf(active);
        if (!pos) return;

        if (!this._pivotTo) {
            this._pivotFrom = { ...pos };
            this._pivotTo = { ...pos };
            this._pivotT = 1;
        } else {
            // Сетка под нами сдвинулась (барабан, вставка/удаление колонки):
            // двигаем центр вместе с воркспейсом, за которым он следил.
            const tracked = this._posOf(this._pivotWs);
            if (tracked && this._pivotPos) {
                const dc = tracked.col - this._pivotPos.col;
                const dl = tracked.layer - this._pivotPos.layer;
                for (const p of [this._pivotFrom, this._pivotTo]) {
                    p.col += dc;
                    p.layer += dl;
                }
            }
            if (pos.col !== this._pivotTo.col || pos.layer !== this._pivotTo.layer) {
                this._pivotFrom = this._gestureActive ? { ...pos } : this._pivot();
                this._pivotTo = { ...pos };
                this.remove_transition('pivot-t');
                if (this._gestureActive || !this.mapped) {
                    this._pivotT = 1;
                } else {
                    this._pivotT = 0;
                    this.ease_property('pivot-t', 1, {
                        duration: PIVOT_TIME,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        onStopped: () => this._updateVisibility(),
                    });
                }
            }
        }
        this._pivotWs = active;
        this._pivotPos = { ...pos };
        this._updateWorkspacesState();
        this._updateVisibility();
        this.queue_relayout();
    }

    endTouchGesture() {
        super.endTouchGesture();
        this._pivotTo = null;
        this._syncPivot();
    }

    // Нативно видны только index±1. В сетке соседи — это слева/справа в ряду
    // и слой выше/ниже в колонке.
    _updateVisibility() {
        if (!_topology || !this._pivotTo) {
            super._updateVisibility();
            return;
        }
        const single = this._fitModeAdjustment.value === WSV.FitMode.SINGLE;
        const showAll = this._animating || this._gestureActive || !single ||
            this._pivotT < 1;
        const a = this._pivotTo;
        for (const workspace of this._workspaces) {
            if (showAll) {
                workspace.show();
                continue;
            }
            const p = this._posOf(workspace.metaWorkspace);
            workspace.visible = !!p &&
                Math.abs(p.col - a.col) + Math.abs(p.layer - a.layer) <= 1;
        }
    }

    _updateWorkspacesState() {
        super._updateWorkspacesState();
        // Фейд нужен только в режиме одного большого воркспейса: в сетке
        // «все окна» он бы гасил края самой сетки.
        if (this._edgeFade)
            this._edgeFade.enabled = this._fitModeAdjustment.value < 0.01;
        if (!_topology || !this._pivotTo) return;
        const pv = this._pivot();
        for (const w of this._workspaces) {
            const p = this._posOf(w.metaWorkspace);
            if (!p) continue;
            const d = Math.max(Math.abs(p.col - pv.col), Math.abs(p.layer - pv.layer));
            const scale = INACTIVE_SCALE + (1 - INACTIVE_SCALE) * (1 - Math.min(1, d));
            w.set_scale(scale, scale);
            const dl = Math.min(1, Math.abs(p.layer - pv.layer));
            const single = 1 - Math.max(0, Math.min(1, this._fitModeAdjustment.value));
            w.opacity = Math.round(255 - (255 - STRIP_OPACITY) * dl * single);
        }
    }

    vfunc_allocate(box) {
        const t = _topology;
        if (!t || t.mainRowSize === 0 || this._workspaces.length === 0) {
            super.vfunc_allocate(box);
            return;
        }

        this.set_allocation(box);

        const fitMode = this._fitModeAdjustment.value;
        const allWeight = Math.max(0, Math.min(1, fitMode));
        const [width, height] = box.get_size();
        const ratio = monitorRatio(this);

        // Промежуточные allocation во время анимации перехода в/из overview
        // приходят с вырожденным box (width/height ≈ 0). Тогда cellW/cellH
        // ниже становятся отрицательными → воркспейсы и WindowPreview внутри
        // получают отрицательный размер → Clutter сыпет assertion'ами и всё
        // мерцает. Пропускаем такие кадры на нативную раскладку.
        if (width <= 1 || height <= 1) {
            super.vfunc_allocate(box);
            return;
        }

        const cols = t.mainRowSize;
        const { maxUp, maxDown } = layerExtents(t);
        const rows = 1 + maxUp + maxDown;

        // === ALL params (compact 2D grid centered) ===
        const spacingAll = 16;
        // Клампим в неотрицательное: при узком box и большом cols/rows деление
        // могло дать отрицательный размер ячейки.
        const cellW = Math.max(1, (width  - (cols + 1) * spacingAll) / cols);
        const cellH = Math.max(1, (height - (rows + 1) * spacingAll) / rows);
        let allW = cellW, allH = cellH;
        if (allW / allH > ratio) allW = allH * ratio;
        else                     allH = allW / ratio;
        const allTotalW = cols * allW + (cols - 1) * spacingAll;
        const allTotalH = rows * allH + (rows - 1) * spacingAll;
        const allBaseX = (width - allTotalW) / 2;
        const allBaseY = (height - allTotalH) / 2 + maxUp * (allH + spacingAll);

        // === SINGLE params (большой active workspace в центре) ===
        // Сверху и снизу оставляем место под полоску соседнего слоя (peek) и
        // зазор до неё, одинаково с обеих сторон.
        const peek = Math.round(height * 0.08);
        const gap = Math.max(8, Math.round(height * 0.012));
        let singleH = Math.max(1, height - 2 * (peek + gap));
        let singleW = singleH * ratio;
        if (singleW > width * 0.85) {
            singleW = width * 0.85;
            singleH = singleW / ratio;
        }
        const spacingSingle = Math.round(singleW * 0.06);
        // Сосед ужат до INACTIVE_SCALE вокруг своего центра — его край отходит
        // на (1 − scale)/2 высоты. Компенсируем, чтобы зазор был ровно gap.
        const spacingSingleY = gap - singleH * (1 - INACTIVE_SCALE) / 2;

        const { col: pivotCol, layer: pivotLayer } = this._pivot();
        const singleBaseX = width / 2 - singleW / 2 - pivotCol   * (singleW + spacingSingle);
        const singleBaseY = height / 2 - singleH / 2 - pivotLayer * (singleH + spacingSingleY);

        const childBox = new Clutter.ActorBox();
        for (let i = 0; i < this._workspaces.length; i++) {
            const child = this._workspaces[i];
            const pos = this._posOf(child.metaWorkspace);
            if (!pos) {
                childBox.set_origin(-100000, 0);
                childBox.set_size(allW, allH);
                child.allocate_align_fill(childBox, 0.5, 0.5, false, false);
                continue;
            }

            // Lerp между SINGLE и ALL по fitMode
            const singleX = singleBaseX + pos.col   * (singleW + spacingSingle);
            const singleY = singleBaseY + pos.layer * (singleH + spacingSingleY);
            const allX    = allBaseX    + pos.col   * (allW    + spacingAll);
            const allY    = allBaseY    + pos.layer * (allH    + spacingAll);

            const x = singleX + (allX - singleX) * allWeight;
            const y = singleY + (allY - singleY) * allWeight;
            const w = Math.max(1, singleW + (allW - singleW) * allWeight);
            const h = Math.max(1, singleH + (allH - singleH) * allWeight);

            childBox.set_origin(x, y);
            childBox.set_size(w, h);
            child.allocate_align_fill(childBox, 0.5, 0.5, false, false);
        }
    }
});

function patchedUpdateWorkspacesViews() {
    for (let i = 0; i < this._workspacesViews.length; i++)
        this._workspacesViews[i].destroy();

    this._primaryIndex = Main.layoutManager.primaryIndex;
    this._workspacesViews = [];
    const monitors = Main.layoutManager.monitors;
    for (let i = 0; i < monitors.length; i++) {
        let view;
        if (i === this._primaryIndex) {
            view = new GridWorkspacesView(i,
                this._controls,
                this._scrollAdjustment,
                this._fitModeAdjustment,
                this._overviewAdjustment);
            view.visible = this._primaryVisible;
            this.bind_property('opacity', view, 'opacity', GObject.BindingFlags.SYNC_CREATE);
            this.add_child(view);
        } else {
            view = new WSV.SecondaryMonitorDisplay(i,
                this._controls,
                this._scrollAdjustment,
                this._fitModeAdjustment,
                this._overviewAdjustment);
            Main.layoutManager.overviewGroup.add_child(view);
        }
        this._workspacesViews.push(view);
    }
}

export function install(topology) {
    _topology = topology;
    _display = Main.overview?._overview?._controls?._workspacesDisplay;
    if (!_display) {
        console.warn('[workspace-branch] _workspacesDisplay not available');
        return;
    }
    if (_origUpdate) return;
    _origUpdate = WSV.WorkspacesDisplay.prototype._updateWorkspacesViews;

    // Нативная раскладка окон урезает область снизу, если превью воркспейса
    // выходит за нижний край монитора (место под подписи окон). В сетке нижние
    // соседи лежат за краем всегда — область схлопывалась, и окна оставались
    // крошечными у верхнего края. На основном мониторе область не трогаем.
    _origAdjust = WorkspaceLayout.prototype._adjustSpacingAndPadding;
    WorkspaceLayout.prototype._adjustSpacingAndPadding = function (rowSpacing, colSpacing, containerBox) {
        if (this._monitorIndex !== Main.layoutManager.primaryIndex)
            return _origAdjust.call(this, rowSpacing, colSpacing, containerBox);
        const [r, c] = _origAdjust.call(this, rowSpacing, colSpacing, null);
        return [r, c, containerBox];
    };
    WSV.WorkspacesDisplay.prototype._updateWorkspacesViews = patchedUpdateWorkspacesViews;
    _display._updateWorkspacesViews(); // пересоздать views с GridWorkspacesView для primary
    console.log('[workspace-branch] WorkspacesView swapped to Grid version');
}

export function uninstall() {
    if (_origUpdate) {
        WSV.WorkspacesDisplay.prototype._updateWorkspacesViews = _origUpdate;
        _origUpdate = null;
    }
    if (_origAdjust) {
        WorkspaceLayout.prototype._adjustSpacingAndPadding = _origAdjust;
        _origAdjust = null;
    }
    if (_display) {
        try { _display._updateWorkspacesViews(); } catch {}
    }
    _display = null;
    _topology = null;
}
