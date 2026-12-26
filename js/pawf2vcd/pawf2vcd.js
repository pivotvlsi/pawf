#!/usr/bin/env node
'use strict';

const fs = require('fs');
const {
    MAGIC_HEADER,
    MAGIC_FOOTER,
    valueByteCount,
    unpackBitstring,
    decodeLeb128,
    readU64LE,
} = require('../pawf_common');

function makeVcdId(index) {
    const BASE = 94; // ASCII '!' (33) .. '~' (126)
    let id = '';
    let n = index;
    do {
        id += String.fromCharCode(33 + (n % BASE));
        n = Math.floor(n / BASE);
    } while (n > 0);
    return id;
}

class MinHeap {
    constructor() {
        this.data = [];
    }
    get size() {
        return this.data.length;
    }
    static less(a, b) {
        if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp;
        if (a.sigIdx !== b.sigIdx) return a.sigIdx < b.sigIdx;
        return a.transIdx < b.transIdx;
    }
    push(item) {
        const d = this.data;
        d.push(item);
        let i = d.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (!MinHeap.less(d[i], d[p])) break;
            [d[i], d[p]] = [d[p], d[i]];
            i = p;
        }
    }
    pop() {
        const d = this.data;
        const top = d[0];
        const last = d.pop();
        if (d.length > 0) {
            d[0] = last;
            let i = 0;
            const n = d.length;
            while (true) {
                let smallest = i;
                const l = (i << 1) + 1;
                const r = l + 1;
                if (l < n && MinHeap.less(d[l], d[smallest])) smallest = l;
                if (r < n && MinHeap.less(d[r], d[smallest])) smallest = r;
                if (smallest === i) break;
                [d[i], d[smallest]] = [d[smallest], d[i]];
                i = smallest;
            }
        }
        return top;
    }
}

function insertSignalIntoTree(root, sigPath, sigIdx) {
    let curr = root;
    const parts = sigPath.split('.');
    for (let i = 0; i < parts.length - 1; i++) {
        const scope = parts[i];
        if (!scope) continue;
        if (!curr.children.has(scope)) {
            curr.children.set(scope, { children: new Map(), signalIndices: [] });
        }
        curr = curr.children.get(scope);
    }
    curr.signalIndices.push(sigIdx);
}

function writeScopeTree(lines, node, signals, vcdIds) {
    for (const idx of node.signalIndices) {
        const s = signals[idx];
        let refName = s.name;
        if (!refName) {
            const dot = s.path.lastIndexOf('.');
            refName = dot === -1 ? s.path : s.path.slice(dot + 1);
        }
        lines.push(`$var wire ${s.width} ${vcdIds[idx]} ${refName} $end`);
    }
    const sortedScopes = Array.from(node.children.keys()).sort();
    for (const scope of sortedScopes) {
        lines.push(`$scope module ${scope} $end`);
        writeScopeTree(lines, node.children.get(scope), signals, vcdIds);
        lines.push('$upscope $end');
    }
}

function convertPawfToVcd(pawfPath, vcdPath) {
    if (!fs.existsSync(pawfPath)) {
        throw new Error(`Failed to open input PAWF file: ${pawfPath}`);
    }
    const buf = fs.readFileSync(pawfPath);
    if (buf.length < 32) {
        throw new Error('Invalid PAWF file: smaller than 32 bytes');
    }

    // 1. Validate Magic Header
    if (!buf.subarray(0, 8).equals(MAGIC_HEADER)) {
        throw new Error('Invalid PAWF magic header');
    }
    const jsonLen = Number(readU64LE(buf, 8));

    // 2. Validate Footer
    if (!buf.subarray(buf.length - 8, buf.length).equals(MAGIC_FOOTER)) {
        throw new Error('Invalid PAWF EOF footer marker');
    }
    const jsonOffset = Number(readU64LE(buf, buf.length - 16));

    if (jsonOffset + jsonLen > buf.length - 16) {
        throw new Error('PAWF JSON directory exceeds file bounds');
    }

    // 3. Parse JSON Directory
    const meta = JSON.parse(buf.subarray(jsonOffset, jsonOffset + jsonLen).toString('utf8'));
    const scopes = Array.isArray(meta.scopes) ? meta.scopes : [];
    const signals = Array.isArray(meta.signals) ? meta.signals : [];

    // 4. Decode all signal streams
    const decoded = new Array(signals.length);
    const vcdIds = new Array(signals.length);

    for (let i = 0; i < signals.length; i++) {
        const sm = signals[i];
        vcdIds[i] = makeVcdId(i);

        if (!sm.path) {
            if (typeof sm.scope_id === 'number' && sm.scope_id < scopes.length) {
                sm.path = `${scopes[sm.scope_id]}.${sm.name}`;
            } else {
                sm.path = sm.name || `sig_${i}`;
            }
        }
        if (!Number.isInteger(sm.width) || sm.width <= 0) {
            throw new Error(`Invalid signal width for signal: ${sm.path}`);
        }
        if (sm.stream_offset + sm.stream_bytes > buf.length - 16) {
            throw new Error(`Signal stream exceeds file bounds for signal: ${sm.path}`);
        }

        const valBytes = valueByteCount(sm.width);
        const state = { ptr: sm.stream_offset, end: sm.stream_offset + sm.stream_bytes };
        const timestamps = [];
        const values = [];
        let currentTime = 0n;

        while (state.ptr < state.end) {
            const deltaT = decodeLeb128(buf, state);
            currentTime += deltaT;
            if (state.ptr + valBytes > state.end) {
                throw new Error(`Truncated packed value in signal stream: ${sm.path}`);
            }
            timestamps.push(currentTime);
            for (let b = 0; b < valBytes; b++) {
                values.push(buf[state.ptr++]);
            }
        }

        decoded[i] = {
            timestamps,
            values: Uint8Array.from(values),
            width: sm.width,
            valBytes,
        };
    }

    // 5. Build VCD Header
    const lines = [];
    if (meta.date) {
        lines.push('$date', `  ${meta.date}`, '$end');
    }
    lines.push('$version', `  PAWF pawf2vcd.js v${meta.pawf_version || '1.0'}`, '$end');
    lines.push('$timescale', `  ${meta.timescale || '1ns'}`, '$end');

    const root = { children: new Map(), signalIndices: [] };
    for (let i = 0; i < signals.length; i++) {
        insertSignalIntoTree(root, signals[i].path, i);
    }
    writeScopeTree(lines, root, signals, vcdIds);
    lines.push('$enddefinitions $end');

    // 6. K-way chronological merge via MinHeap
    const heap = new MinHeap();
    for (let i = 0; i < signals.length; i++) {
        if (decoded[i].timestamps.length > 0) {
            heap.push({ timestamp: decoded[i].timestamps[0], sigIdx: i, transIdx: 0 });
        }
    }

    let hasEmittedTime = false;
    let lastEmittedTime = 0n;

    while (heap.size > 0) {
        const top = heap.pop();
        if (!hasEmittedTime || top.timestamp !== lastEmittedTime) {
            lines.push(`#${top.timestamp.toString()}`);
            lastEmittedTime = top.timestamp;
            hasEmittedTime = true;
        }

        const ds = decoded[top.sigIdx];
        const bits = unpackBitstring(ds.values, top.transIdx * ds.valBytes, ds.width);
        if (ds.width === 1) {
            lines.push(`${bits}${vcdIds[top.sigIdx]}`);
        } else {
            lines.push(`b${bits} ${vcdIds[top.sigIdx]}`);
        }

        const nextIdx = top.transIdx + 1;
        if (nextIdx < ds.timestamps.length) {
            heap.push({
                timestamp: ds.timestamps[nextIdx],
                sigIdx: top.sigIdx,
                transIdx: nextIdx,
            });
        }
    }

    fs.writeFileSync(vcdPath, lines.join('\n') + '\n', 'utf8');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
        console.error('Usage: node pawf2vcd.js <input.pawf> <output.vcd>');
        process.exit(0);
    }
    if (args.length !== 2) {
        console.error('Usage: node pawf2vcd.js <input.pawf> <output.vcd>');
        process.exit(1);
    }
    try {
        convertPawfToVcd(args[0], args[1]);
    } catch (err) {
        console.error(`pawf2vcd error: ${err.message}`);
        process.exit(1);
    }
}

module.exports = { convertPawfToVcd };
