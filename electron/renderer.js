'use strict';

const ROW_H = 34;
const RULER_H = 32;

const state = {
    meta: null,
    selectedScope: null, // null = all scopes
    activeTab: 'hierarchy',
    activeIds: [],
    loadedSignals: new Map(), // id -> { width, transitions: [[num, bits], ...], minTime, maxTime }
    viewStart: 0,
    viewEnd: 100,
    maxTime: 100,
    cursorT1: null,
    cursorT2: null,
    radix: 'hex',
    isPanning: false,
    panStartX: 0,
    panStartView: [0, 100],
};

// Main Tabs (Waveform | Hierarchy & Signals | Netlist)
const elTabWave = document.getElementById('tab-waveform');
const elTabHS = document.getElementById('tab-hierarchy-signals');
const elTabNetlist = document.getElementById('tab-netlist');
const elPanelWave = document.getElementById('panel-waveform');
const elPanelHS = document.getElementById('panel-hierarchy-signals');
const elPanelNetlist = document.getElementById('panel-netlist');

const elTree = document.getElementById('hierarchy-tree');
const elSigBrowser = document.getElementById('signal-browser');
const elNetlistView = document.getElementById('netlist-view');
const elActiveCount = document.getElementById('active-count-badge');
const elNetlistCount = document.getElementById('netlist-count-badge');
const elNetlistFileLabel = document.getElementById('netlist-file-label');

const elActive = document.getElementById('active-signals');
const elCanvas = document.getElementById('wave-canvas');
const ctx = elCanvas.getContext('2d');

const elSearch = document.getElementById('sig-search');
const elRadix = document.getElementById('radix-select');
const elScopeCount = document.getElementById('scope-count-badge');
const elSigCount = document.getElementById('sig-count-badge');
const elSignalsScopeInfo = document.getElementById('signals-scope-info');

const elT1 = document.getElementById('t1-readout');
const elT2 = document.getElementById('t2-readout');
const elDT = document.getElementById('dt-readout');
const elStatusFile = document.getElementById('status-file');
const elStatusMeta = document.getElementById('status-meta');
const elStatusLazy = document.getElementById('status-lazy');
const elStatusPerf = document.getElementById('status-perf');

function switchMainTab(tab) {
    state.activeTab = tab;
    elTabWave.classList.toggle('active', tab === 'waveform');
    elTabHS.classList.toggle('active', tab === 'hierarchy-signals');
    elTabNetlist.classList.toggle('active', tab === 'netlist');
    elPanelWave.classList.toggle('active', tab === 'waveform');
    elPanelHS.classList.toggle('active', tab === 'hierarchy-signals');
    elPanelNetlist.classList.toggle('active', tab === 'netlist');
    if (tab === 'waveform') resizeCanvas();
}

elTabWave.addEventListener('click', () => switchMainTab('waveform'));
elTabHS.addEventListener('click', () => switchMainTab('hierarchy-signals'));
elTabNetlist.addEventListener('click', () => switchMainTab('netlist'));

function formatValue(bits, width, radix) {
    if (!bits) return '—';
    if (width === 1) return bits;
    if (radix === 'bin') return `b${bits}`;
    if (/[xzXZ]/.test(bits)) return `b${bits}`;
    try {
        const val = BigInt('0b' + bits);
        if (radix === 'hex') return '0x' + val.toString(16).toUpperCase();
        if (radix === 'dec') return val.toString(10);
        if (radix === 'signed') {
            const signBit = 1n << BigInt(width - 1);
            const signed = (val & signBit) ? val - (1n << BigInt(width)) : val;
            return signed.toString(10);
        }
    } catch (_) {}
    return `b${bits}`;
}

function findValueAtTime(transitions, t) {
    if (!transitions || transitions.length === 0) return null;
    let lo = 0, hi = transitions.length - 1, best = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (transitions[mid][0] <= t) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best >= 0 ? transitions[best][1] : null;
}

function buildScopeTree(signals) {
    const root = { fullPath: '', children: new Map(), directCount: 0, totalCount: 0 };
    let scopeCount = 0;

    for (const s of signals) {
        const parts = s.path.split('.');
        let curr = root;
        curr.totalCount++;
        let acc = '';
        for (let i = 0; i < parts.length - 1; i++) {
            const sc = parts[i];
            acc = acc ? `${acc}.${sc}` : sc;
            if (!curr.children.has(sc)) {
                curr.children.set(sc, { fullPath: acc, children: new Map(), directCount: 0, totalCount: 0 });
                scopeCount++;
            }
            curr = curr.children.get(sc);
            curr.totalCount++;
        }
        curr.directCount++;
    }
    return { root, scopeCount };
}

function getVisibleSignals() {
    if (!state.meta) return [];
    const q = (elSearch.value || '').toLowerCase();
    return state.meta.signals.filter((s) => {
        if (state.selectedScope) {
            const prefix = state.selectedScope + '.';
            if (!s.path.startsWith(prefix)) return false;
        }
        if (q && !s.path.toLowerCase().includes(q) && !s.name.toLowerCase().includes(q)) {
            return false;
        }
        return true;
    });
}

function renderHierarchyTab() {
    elTree.innerHTML = '';
    if (!state.meta) return;

    const { root, scopeCount } = buildScopeTree(state.meta.signals);
    elScopeCount.textContent = String(scopeCount);

    function renderNode(container, node, depth) {
        for (const [scopeName, child] of node.children.entries()) {
            const scEl = document.createElement('div');
            scEl.className = 'tree-scope' + (state.selectedScope === child.fullPath ? ' selected' : '');
            scEl.style.paddingLeft = `${8 + depth * 14}px`;

            const hasKids = child.children.size > 0;
            scEl.innerHTML = `<span>${hasKids ? '▾' : '▪'} ${scopeName}</span><span class="scope-cnt">${child.totalCount}</span>`;

            const childBox = document.createElement('div');
            scEl.addEventListener('click', () => {
                state.selectedScope = child.fullPath;
                renderHierarchyTab();
                renderSignalsTab();
            });

            container.appendChild(scEl);
            if (hasKids) {
                container.appendChild(childBox);
                renderNode(childBox, child, depth + 1);
            }
        }
    }

    if (scopeCount === 0) {
        elTree.innerHTML = '<div class="empty-hint">No sub-scopes (root-level signals only). Switch to the <b>Signals</b> tab.</div>';
    } else {
        renderNode(elTree, root, 0);
    }
}

function renderSignalsTab() {
    elSigBrowser.innerHTML = '';
    if (!state.meta) return;

    const visible = getVisibleSignals();
    elSigCount.textContent = String(visible.length);
    elSignalsScopeInfo.textContent = state.selectedScope || 'All Scopes';

    if (visible.length === 0) {
        elSigBrowser.innerHTML = '<div class="empty-hint">No matching signals.</div>';
        return;
    }

    for (const s of visible) {
        const div = document.createElement('div');
        div.className = 'tree-sig' + (state.activeIds.includes(s.id) ? ' added' : '');
        div.title = `${s.path} (${s.width}b, ${s.transition_count} transitions) — click to toggle`;
        const displayName = state.selectedScope ? s.path.slice(state.selectedScope.length + 1) : s.path;
        div.innerHTML = `<span class="sig-name">${displayName}</span><span class="w-tag">[${s.width}b]</span>`;
        div.addEventListener('click', () => toggleSignal(s.id));
        elSigBrowser.appendChild(div);
    }
}

async function toggleSignal(sigId) {
    const idx = state.activeIds.indexOf(sigId);
    if (idx >= 0) {
        state.activeIds.splice(idx, 1);
        renderSignalsTab();
        renderActiveList();
        drawCanvas();
        return;
    }

    state.activeIds.push(sigId);
    if (!state.loadedSignals.has(sigId)) {
        const res = await window.pawfAPI.loadSignal({ id: sigId, maxPoints: 10000 });
        if (res.ok) {
            const transitions = res.transitions.map(([tStr, bits]) => [Number(tStr), bits]);
            const maxT = Number(res.max_time);
            state.loadedSignals.set(sigId, {
                width: res.width,
                transitions,
                minTime: Number(res.min_time),
                maxTime: maxT,
            });
            if (maxT > state.maxTime || state.loadedSignals.size === 1) {
                state.maxTime = Math.max(maxT, 10);
                state.viewStart = 0;
                state.viewEnd = state.maxTime * 1.05;
            }
            elStatusLazy.textContent = `Lazy Cache: ${res.cached_signals} / ${state.meta.signals.length} signals decoded`;
            elStatusPerf.textContent = `C++ Engine: ${res.elapsed_ms.toFixed(2)} ms (${res.cache_hit ? 'cache hit' : 'lazy seek'})`;
        }
    }

    renderSignalsTab();
    renderActiveList();
    drawCanvas();
}

function renderActiveList() {
    elActive.innerHTML = '';
    elActiveCount.textContent = String(state.activeIds.length);
    if (!state.meta) return;
    for (const id of state.activeIds) {
        const metaSig = state.meta.signals[id];
        const loaded = state.loadedSignals.get(id);
        const row = document.createElement('div');
        row.className = 'active-row';

        const valRaw = (loaded && state.cursorT1 !== null)
            ? findValueAtTime(loaded.transitions, state.cursorT1)
            : (loaded && loaded.transitions.length ? loaded.transitions[0][1] : null);
        const valStr = formatValue(valRaw, metaSig.width, state.radix);
        const valClass = valRaw && /[xX]/.test(valRaw) ? 'x-val' : (valRaw && /[zZ]/.test(valRaw) ? 'z-val' : '');

        row.innerHTML = `
            <span class="sig-label" title="Click to remove ${metaSig.path}">${metaSig.name}${metaSig.width > 1 ? `[${metaSig.width - 1}:0]` : ''}</span>
            <span class="sig-val ${valClass}">${valStr}</span>
        `;
        row.querySelector('.sig-label').addEventListener('click', () => toggleSignal(id));
        elActive.appendChild(row);
    }
}

function resizeCanvas() {
    const rect = elCanvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    elCanvas.width = Math.max(1, Math.floor(rect.width * dpr));
    elCanvas.height = Math.max(1, Math.floor(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawCanvas();
}

function timeToX(t, width) {
    const span = Math.max(1e-9, state.viewEnd - state.viewStart);
    return ((t - state.viewStart) / span) * width;
}

function xToTime(x, width) {
    const span = state.viewEnd - state.viewStart;
    return state.viewStart + (x / Math.max(1, width)) * span;
}

function drawCanvas() {
    const w = elCanvas.clientWidth;
    const h = elCanvas.clientHeight;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#0b0f17';
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, w, RULER_H);
    ctx.strokeStyle = '#233047';
    ctx.beginPath();
    ctx.moveTo(0, RULER_H);
    ctx.lineTo(w, RULER_H);
    ctx.stroke();

    const tickCount = Math.max(4, Math.floor(w / 110));
    const span = Math.max(1e-9, state.viewEnd - state.viewStart);
    const step = span / tickCount;
    const unit = state.meta ? state.meta.timescale : '';

    ctx.font = '11px Consolas, monospace';
    ctx.fillStyle = '#94a3b8';
    for (let i = 0; i <= tickCount; i++) {
        const t = state.viewStart + i * step;
        const x = timeToX(t, w);
        ctx.strokeStyle = 'rgba(35, 48, 71, 0.45)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.fillText(`${Math.round(t)}${unit}`, x + 4, 20);
    }

    state.activeIds.forEach((id, rowIdx) => {
        const yTop = RULER_H + rowIdx * ROW_H;
        const yMid = yTop + ROW_H / 2;
        const yHi = yTop + 6;
        const yLo = yTop + ROW_H - 6;

        ctx.strokeStyle = 'rgba(35, 48, 71, 0.5)';
        ctx.beginPath();
        ctx.moveTo(0, yTop + ROW_H);
        ctx.lineTo(w, yTop + ROW_H);
        ctx.stroke();

        const loaded = state.loadedSignals.get(id);
        if (!loaded || loaded.transitions.length === 0) return;
        const tr = loaded.transitions;

        for (let i = 0; i < tr.length; i++) {
            const [t0, bits] = tr[i];
            const t1 = (i + 1 < tr.length) ? tr[i + 1][0] : Math.max(state.viewEnd, state.maxTime);
            const x0 = Math.max(-2, timeToX(t0, w));
            const x1 = Math.min(w + 2, timeToX(t1, w));
            if (x1 < 0 || x0 > w) continue;

            if (loaded.width === 1) {
                const c = bits[0];
                ctx.lineWidth = 1.8;
                if (c === '1') {
                    ctx.strokeStyle = '#22c55e';
                    ctx.beginPath();
                    ctx.moveTo(x0, yHi);
                    ctx.lineTo(x1, yHi);
                    ctx.stroke();
                } else if (c === '0') {
                    ctx.strokeStyle = '#22c55e';
                    ctx.beginPath();
                    ctx.moveTo(x0, yLo);
                    ctx.lineTo(x1, yLo);
                    ctx.stroke();
                } else if (c === 'x' || c === 'X') {
                    ctx.fillStyle = 'rgba(239, 68, 68, 0.25)';
                    ctx.fillRect(x0, yHi, Math.max(1, x1 - x0), yLo - yHi);
                    ctx.strokeStyle = '#ef4444';
                    ctx.strokeRect(x0, yHi, Math.max(1, x1 - x0), yLo - yHi);
                } else {
                    ctx.strokeStyle = '#f59e0b';
                    ctx.beginPath();
                    ctx.moveTo(x0, yMid);
                    ctx.lineTo(x1, yMid);
                    ctx.stroke();
                }
                if (i > 0 && x0 >= 0 && x0 <= w) {
                    ctx.strokeStyle = '#22c55e';
                    ctx.beginPath();
                    ctx.moveTo(x0, yHi);
                    ctx.lineTo(x0, yLo);
                    ctx.stroke();
                }
            } else {
                const hasX = /[xX]/.test(bits);
                const hasZ = !hasX && /[zZ]/.test(bits);
                const strokeCol = hasX ? '#ef4444' : (hasZ ? '#f59e0b' : '#38bdf8');
                const fillCol = hasX ? 'rgba(239,68,68,0.18)' : (hasZ ? 'rgba(245,158,11,0.16)' : 'rgba(56,189,248,0.12)');
                const slant = Math.min(4, Math.max(0, (x1 - x0) / 4));

                ctx.beginPath();
                ctx.moveTo(x0, yMid);
                ctx.lineTo(x0 + slant, yHi);
                ctx.lineTo(x1 - slant, yHi);
                ctx.lineTo(x1, yMid);
                ctx.lineTo(x1 - slant, yLo);
                ctx.lineTo(x0 + slant, yLo);
                ctx.closePath();
                ctx.fillStyle = fillCol;
                ctx.fill();
                ctx.lineWidth = 1.4;
                ctx.strokeStyle = strokeCol;
                ctx.stroke();

                if (x1 - x0 > 38) {
                    const label = formatValue(bits, loaded.width, state.radix);
                    ctx.fillStyle = '#e2e8f0';
                    ctx.font = '11px Consolas, monospace';
                    ctx.fillText(label, x0 + slant + 5, yMid + 4, Math.max(10, x1 - x0 - 12));
                }
            }
        }
    });

    if (state.cursorT1 !== null) {
        const x1 = timeToX(state.cursorT1, w);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x1, 0);
        ctx.lineTo(x1, h);
        ctx.stroke();
    }
    if (state.cursorT2 !== null) {
        const x2 = timeToX(state.cursorT2, w);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x2, 0);
        ctx.lineTo(x2, h);
        ctx.stroke();
        ctx.setLineDash([]);
    }
}

function updateCursorReadouts() {
    const unit = state.meta ? state.meta.timescale : '';
    elT1.textContent = state.cursorT1 !== null ? `${Math.round(state.cursorT1)}${unit}` : '—';
    elT2.textContent = state.cursorT2 !== null ? `${Math.round(state.cursorT2)}${unit}` : '—';
    elDT.textContent = (state.cursorT1 !== null && state.cursorT2 !== null)
        ? `${Math.round(Math.abs(state.cursorT2 - state.cursorT1))}${unit}`
        : '—';
}

async function handleOpenResult(res) {
    if (!res || res.canceled) return;
    if (!res.ok) {
        elStatusPerf.textContent = `Error: ${res.error}`;
        return;
    }
    state.meta = res;
    state.selectedScope = null;
    state.activeIds = [];
    state.loadedSignals.clear();
    state.cursorT1 = null;
    state.cursorT2 = null;
    state.maxTime = 100;
    state.viewStart = 0;
    state.viewEnd = 100;

    elStatusFile.textContent = `${res.fileName}${res.convertedFromVcd ? ' (converted via C++ vcd2pawf)' : ''}`;
    elStatusMeta.textContent = `Top: ${res.top_module} | Timescale: ${res.timescale}`;
    elStatusLazy.textContent = `Lazy Cache: 0 / ${res.signals.length} signals decoded`;
    elStatusPerf.textContent = `C++ O(1) Open: ${res.elapsed_ms.toFixed(2)} ms`;

    renderHierarchyTab();
    renderSignalsTab();
    renderActiveList();
    updateCursorReadouts();
    drawCanvas();

    const initial = res.signals.slice(0, 6);
    for (const s of initial) {
        await toggleSignal(s.id);
    }
}

async function handleImportNetlist() {
    const res = await window.pawfAPI.openNetlistDialog();
    if (!res || res.canceled) return;
    if (!res.ok) {
        elStatusPerf.textContent = `Netlist Error: ${res.error}`;
        return;
    }
    elNetlistFileLabel.textContent = res.fileName;
    const modules = [];
    const modRe = /\bmodule\s+([A-Za-z_][A-Za-z0-9_$]*)/g;
    let m;
    while ((m = modRe.exec(res.content)) !== null) {
        modules.push(m[1]);
    }
    elNetlistCount.textContent = String(modules.length);

    elNetlistView.innerHTML = '';
    for (const modName of modules) {
        const div = document.createElement('div');
        div.className = 'netlist-mod';
        div.textContent = `module ${modName}`;
        elNetlistView.appendChild(div);
    }
    const pre = document.createElement('pre');
    pre.className = 'netlist-code';
    pre.textContent = res.content;
    elNetlistView.appendChild(pre);

    elStatusPerf.textContent = `Netlist imported: ${res.fileName} (${modules.length} module${modules.length === 1 ? '' : 's'})`;
    switchMainTab('netlist');
}

// Toolbar bindings
document.getElementById('btn-open').addEventListener('click', async () => {
    handleOpenResult(await window.pawfAPI.openFileDialog());
});
document.getElementById('btn-import-netlist').addEventListener('click', handleImportNetlist);
document.getElementById('btn-netlist-import-inline').addEventListener('click', handleImportNetlist);
document.getElementById('btn-sample').addEventListener('click', async () => {
    handleOpenResult(await window.pawfAPI.openSample());
});

document.getElementById('btn-zoom-in').addEventListener('click', () => {
    const mid = (state.viewStart + state.viewEnd) / 2;
    const half = (state.viewEnd - state.viewStart) * 0.35;
    state.viewStart = Math.max(0, mid - half);
    state.viewEnd = mid + half;
    drawCanvas();
});

document.getElementById('btn-zoom-out').addEventListener('click', () => {
    const mid = (state.viewStart + state.viewEnd) / 2;
    const half = (state.viewEnd - state.viewStart) * 0.75;
    state.viewStart = Math.max(0, mid - half);
    state.viewEnd = mid + half;
    drawCanvas();
});

document.getElementById('btn-zoom-fit').addEventListener('click', () => {
    state.viewStart = 0;
    state.viewEnd = Math.max(10, state.maxTime * 1.05);
    drawCanvas();
});

document.getElementById('btn-zoom-range').addEventListener('click', () => {
    if (state.cursorT1 !== null && state.cursorT2 !== null && state.cursorT1 !== state.cursorT2) {
        state.viewStart = Math.min(state.cursorT1, state.cursorT2);
        state.viewEnd = Math.max(state.cursorT1, state.cursorT2);
        drawCanvas();
    }
});

document.getElementById('btn-add-all').addEventListener('click', async () => {
    const visible = getVisibleSignals();
    for (const s of visible) {
        if (!state.activeIds.includes(s.id)) {
            await toggleSignal(s.id);
        }
    }
});

document.getElementById('btn-clear-all').addEventListener('click', () => {
    state.activeIds = [];
    renderSignalsTab();
    renderActiveList();
    drawCanvas();
});

document.getElementById('btn-clear-cursors').addEventListener('click', () => {
    state.cursorT1 = null;
    state.cursorT2 = null;
    updateCursorReadouts();
    renderActiveList();
    drawCanvas();
});

document.getElementById('btn-all-scopes').addEventListener('click', () => {
    state.selectedScope = null;
    elSearch.value = '';
    renderHierarchyTab();
    renderSignalsTab();
});

document.getElementById('btn-scope-reset').addEventListener('click', () => {
    state.selectedScope = null;
    elSearch.value = '';
    renderHierarchyTab();
    renderSignalsTab();
});

elRadix.addEventListener('change', () => {
    state.radix = elRadix.value;
    renderActiveList();
    drawCanvas();
});

elSearch.addEventListener('input', renderSignalsTab);

elCanvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = elCanvas.getBoundingClientRect();
    const mouseT = xToTime(e.clientX - rect.left, rect.width);
    const factor = e.deltaY < 0 ? 0.8 : 1.25;
    state.viewStart = Math.max(0, mouseT - (mouseT - state.viewStart) * factor);
    state.viewEnd = Math.max(state.viewStart + 1, mouseT + (state.viewEnd - mouseT) * factor);
    drawCanvas();
}, { passive: false });

elCanvas.addEventListener('mousedown', (e) => {
    const rect = elCanvas.getBoundingClientRect();
    const t = Math.max(0, xToTime(e.clientX - rect.left, rect.width));
    if (e.button === 1 || e.altKey) {
        state.isPanning = true;
        state.panStartX = e.clientX;
        state.panStartView = [state.viewStart, state.viewEnd];
        return;
    }
    if (e.shiftKey) state.cursorT2 = t;
    else state.cursorT1 = t;
    updateCursorReadouts();
    renderActiveList();
    drawCanvas();
});

window.addEventListener('mousemove', (e) => {
    if (!state.isPanning) return;
    const rect = elCanvas.getBoundingClientRect();
    const dx = e.clientX - state.panStartX;
    const span = state.panStartView[1] - state.panStartView[0];
    const dt = -(dx / Math.max(1, rect.width)) * span;
    state.viewStart = Math.max(0, state.panStartView[0] + dt);
    state.viewEnd = state.viewStart + span;
    drawCanvas();
});

window.addEventListener('mouseup', () => { state.isPanning = false; });

const dropZone = document.getElementById('drop-zone');
dropZone.addEventListener('dragover', (e) => e.preventDefault());
dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (e.dataTransfer.files.length > 0 && e.dataTransfer.files[0].path) {
        handleOpenResult(await window.pawfAPI.openFilePath(e.dataTransfer.files[0].path));
    }
});

window.addEventListener('resize', resizeCanvas);
resizeCanvas();
