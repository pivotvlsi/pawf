#!/usr/bin/env node
'use strict';

const fs = require('fs');
const {
    MAGIC_HEADER,
    MAGIC_FOOTER,
    packBitstring,
    encodeLeb128,
    writeU64LE,
} = require('../pawf_common');

function tokenizeVcd(text) {
    const tokens = [];
    const len = text.length;
    let i = 0;
    while (i < len) {
        while (i < len && text.charCodeAt(i) <= 32) i++;
        if (i >= len) break;
        const start = i;
        while (i < len && text.charCodeAt(i) > 32) i++;
        tokens.push(text.slice(start, i));
    }
    return tokens;
}

function appendTransition(sb, currentTime, bits) {
    if (currentTime < sb.lastTime) {
        throw new Error(`Non-monotonic timestamp in VCD: ${currentTime} < ${sb.lastTime}`);
    }
    const deltaT = currentTime - sb.lastTime;
    sb.lastTime = currentTime;

    encodeLeb128(deltaT, sb.stream);
    const packed = packBitstring(bits, sb.meta.width);
    for (let i = 0; i < packed.length; i++) {
        sb.stream.push(packed[i]);
    }
    sb.meta.transition_count++;
}

function convertVcdToPawf(vcdPath, pawfPath) {
    if (!fs.existsSync(vcdPath)) {
        throw new Error(`Failed to open input VCD file: ${vcdPath}`);
    }
    const text = fs.readFileSync(vcdPath, 'utf8');
    const tokens = tokenizeVcd(text);

    const meta = {
        pawf_version: '1.0',
        timescale: '1ns',
        top_module: 'top',
        date: '',
        signals: [],
    };

    const signals = [];
    const idMap = new Map(); // VCD identifier -> array of signal indices
    const scopeStack = [];

    let inDefinitions = true;
    let currentTime = 0n;
    let idx = 0;

    function readUntilEnd() {
        const parts = [];
        while (idx < tokens.length) {
            const t = tokens[idx++];
            if (t === '$end') break;
            parts.push(t);
        }
        return parts.join(' ');
    }

    while (idx < tokens.length) {
        const tok = tokens[idx++];
        if (inDefinitions) {
            if (tok === '$date') {
                meta.date = readUntilEnd().trim();
            } else if (tok === '$version' || tok === '$comment') {
                readUntilEnd();
            } else if (tok === '$timescale') {
                const raw = readUntilEnd().replace(/\s+/g, '');
                if (raw.length > 0) meta.timescale = raw;
            } else if (tok === '$scope') {
                if (idx + 1 >= tokens.length) throw new Error('Malformed $scope in VCD');
                const _scopeType = tokens[idx++];
                const scopeName = tokens[idx++];
                readUntilEnd();
                if (scopeStack.length === 0) meta.top_module = scopeName;
                scopeStack.push(scopeName);
            } else if (tok === '$upscope') {
                readUntilEnd();
                if (scopeStack.length > 0) scopeStack.pop();
            } else if (tok === '$var') {
                if (idx + 3 >= tokens.length) throw new Error('Malformed $var in VCD');
                const _varType = tokens[idx++];
                const sizeStr = tokens[idx++];
                const idCode = tokens[idx++];
                const refName = tokens[idx++];
                readUntilEnd();

                let width = parseInt(sizeStr, 10);
                if (!Number.isFinite(width) || width <= 0) width = 1;

                let cleanName = refName;
                const bp = cleanName.indexOf('[');
                if (bp > 0) cleanName = cleanName.slice(0, bp);

                const fullPath = scopeStack.length > 0
                    ? `${scopeStack.join('.')}.${cleanName}`
                    : cleanName;

                const sigIdx = signals.length;
                signals.push({
                    meta: {
                        id: sigIdx,
                        name: cleanName,
                        path: fullPath,
                        width,
                        stream_offset: 0,
                        stream_bytes: 0,
                        transition_count: 0,
                    },
                    stream: [],
                    lastTime: 0n,
                });

                if (!idMap.has(idCode)) idMap.set(idCode, []);
                idMap.get(idCode).push(sigIdx);
            } else if (tok === '$enddefinitions') {
                readUntilEnd();
                inDefinitions = false;
            }
        } else {
            if (tok === '$comment') {
                readUntilEnd();
            } else if (
                tok === '$dumpvars' ||
                tok === '$dumpon' ||
                tok === '$dumpoff' ||
                tok === '$dumpall' ||
                tok === '$end'
            ) {
                continue;
            } else if (tok[0] === '#') {
                currentTime = BigInt(tok.slice(1));
            } else if (tok[0] === 'b' || tok[0] === 'B') {
                const bits = tok.slice(1);
                if (idx >= tokens.length) throw new Error('Unexpected EOF after vector value');
                const idCode = tokens[idx++];
                const targets = idMap.get(idCode);
                if (targets) {
                    for (const sIdx of targets) {
                        appendTransition(signals[sIdx], currentTime, bits);
                    }
                }
            } else if (tok[0] === 'r' || tok[0] === 'R') {
                if (idx < tokens.length) idx++; // skip real identifier
            } else if (
                tok[0] === '0' || tok[0] === '1' ||
                tok[0] === 'x' || tok[0] === 'X' ||
                tok[0] === 'z' || tok[0] === 'Z'
            ) {
                const bits = tok[0];
                const idCode = tok.slice(1);
                const targets = idMap.get(idCode);
                if (targets) {
                    for (const sIdx of targets) {
                        appendTransition(signals[sIdx], currentTime, bits);
                    }
                }
            }
        }
    }

    // Converge stream_offset values with serialized JSON byte length
    meta.signals = signals.map((sb) => {
        sb.meta.stream_bytes = sb.stream.length;
        return sb.meta;
    });

    let jsonBuf = Buffer.alloc(0);
    let jsonLen = 0;
    for (let iter = 0; iter < 10; iter++) {
        let offset = 16 + jsonLen;
        for (let i = 0; i < meta.signals.length; i++) {
            meta.signals[i].stream_offset = offset;
            offset += meta.signals[i].stream_bytes;
        }
        jsonBuf = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
        if (jsonBuf.length === jsonLen) break;
        jsonLen = jsonBuf.length;
    }

    const totalStreamBytes = signals.reduce((acc, sb) => acc + sb.stream.length, 0);
    const outBuf = Buffer.alloc(16 + jsonBuf.length + totalStreamBytes + 16);
    let pos = 0;

    // 1. Magic Header (16 bytes)
    MAGIC_HEADER.copy(outBuf, pos);
    pos += 8;
    writeU64LE(outBuf, pos, jsonBuf.length);
    pos += 8;

    // 2. JSON Metadata & Stream Directory
    jsonBuf.copy(outBuf, pos);
    pos += jsonBuf.length;

    // 3. Independent Signal Stream Blocks
    for (const sb of signals) {
        if (sb.stream.length > 0) {
            Buffer.from(sb.stream).copy(outBuf, pos);
            pos += sb.stream.length;
        }
    }

    // 4. Footer (16 bytes)
    writeU64LE(outBuf, pos, 16n);
    pos += 8;
    MAGIC_FOOTER.copy(outBuf, pos);

    fs.writeFileSync(pawfPath, outBuf);
}

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
        console.error('Usage: node vcd2pawf.js <input.vcd> <output.pawf>');
        process.exit(0);
    }
    if (args.length !== 2) {
        console.error('Usage: node vcd2pawf.js <input.vcd> <output.pawf>');
        process.exit(1);
    }
    try {
        convertVcdToPawf(args[0], args[1]);
    } catch (err) {
        console.error(`vcd2pawf error: ${err.message}`);
        process.exit(1);
    }
}

module.exports = { convertVcdToPawf };
