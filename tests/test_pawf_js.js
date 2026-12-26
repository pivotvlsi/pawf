'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { MAGIC_HEADER, MAGIC_FOOTER, packBitstring, unpackBitstring, readU64LE } = require('../js/pawf_common');
const { PawfSignalDecoder } = require('../js/pawf_reader');

const ROOT = path.resolve(__dirname, '..');
const VCD2PAWF_JS = path.join(ROOT, 'js', 'vcd2pawf', 'vcd2pawf.js');
const PAWF2VCD_JS = path.join(ROOT, 'js', 'pawf2vcd', 'pawf2vcd.js');
const EXE = process.platform === 'win32' ? '.exe' : '';
const VCD2PAWF_CPP = path.join(ROOT, 'cpp', 'vcd2pawf', `vcd2pawf${EXE}`);
const PAWF2VCD_CPP = path.join(ROOT, 'cpp', 'pawf2vcd', `pawf2vcd${EXE}`);
const TMP_DIR = path.join(ROOT, 'tests', 'tmp_js_artifacts');

fs.mkdirSync(TMP_DIR, { recursive: true });

function runJs(script, arg1, arg2) {
    return spawnSync(process.execPath, [script, arg1, arg2], { encoding: 'utf8' });
}

function runBin(bin, arg1, arg2) {
    return spawnSync(bin, [arg1, arg2], { encoding: 'utf8' });
}

function parseVcdCanonical(vcdPath) {
    const text = fs.readFileSync(vcdPath, 'utf8');
    const tokens = text.trim() ? text.trim().split(/\s+/) : [];
    const widths = new Map();
    const traces = new Map();
    const idToPaths = new Map();
    const scopes = [];
    let timescale = '';
    let inDefs = true;
    let curT = 0n;
    let i = 0;

    function readUntilEnd() {
        const parts = [];
        while (i < tokens.length) {
            const t = tokens[i++];
            if (t === '$end') break;
            parts.push(t);
        }
        return parts.join(' ');
    }

    while (i < tokens.length) {
        const tok = tokens[i++];
        if (inDefs) {
            if (tok === '$date' || tok === '$version' || tok === '$comment') {
                readUntilEnd();
            } else if (tok === '$timescale') {
                timescale = readUntilEnd().replace(/\s+/g, '');
            } else if (tok === '$scope') {
                i++; // type
                const name = tokens[i++];
                readUntilEnd();
                scopes.push(name);
            } else if (tok === '$upscope') {
                readUntilEnd();
                if (scopes.length > 0) scopes.pop();
            } else if (tok === '$var') {
                i++; // type
                const w = parseInt(tokens[i++], 10);
                const id = tokens[i++];
                let ref = tokens[i++];
                readUntilEnd();
                const bp = ref.indexOf('[');
                if (bp > 0) ref = ref.slice(0, bp);
                const sigPath = scopes.length ? `${scopes.join('.')}.${ref}` : ref;
                widths.set(sigPath, w);
                if (!traces.has(sigPath)) traces.set(sigPath, []);
                if (!idToPaths.has(id)) idToPaths.set(id, []);
                idToPaths.get(id).push(sigPath);
            } else if (tok === '$enddefinitions') {
                readUntilEnd();
                inDefs = false;
            }
        } else {
            if (tok === '$comment') {
                readUntilEnd();
            } else if (
                tok === '$dumpvars' || tok === '$dumpon' || tok === '$dumpoff' ||
                tok === '$dumpall' || tok === '$end'
            ) {
                continue;
            } else if (tok[0] === '#') {
                curT = BigInt(tok.slice(1));
            } else if (tok[0] === 'b' || tok[0] === 'B') {
                const bits = tok.slice(1);
                const id = tokens[i++];
                for (const p of (idToPaths.get(id) || [])) {
                    const w = widths.get(p);
                    const packed = packBitstring(bits, w);
                    traces.get(p).push([curT.toString(), unpackBitstring(packed, 0, w)]);
                }
            } else if (tok[0] === 'r' || tok[0] === 'R') {
                i++;
            } else if ('01xXzZ'.includes(tok[0])) {
                const bits = tok[0];
                const id = tok.slice(1);
                for (const p of (idToPaths.get(id) || [])) {
                    const w = widths.get(p);
                    const packed = packBitstring(bits, w);
                    traces.get(p).push([curT.toString(), unpackBitstring(packed, 0, w)]);
                }
            }
        }
    }

    return {
        timescale,
        widths: Object.fromEntries([...widths.entries()].sort()),
        traces: Object.fromEntries([...traces.entries()].sort()),
    };
}

function verifyRoundtrip(name, vcdContent) {
    const inVcd = path.join(TMP_DIR, `${name}_in.vcd`);
    const midPawf = path.join(TMP_DIR, `${name}.pawf`);
    const outVcd = path.join(TMP_DIR, `${name}_out.vcd`);

    fs.writeFileSync(inVcd, vcdContent, 'utf8');

    const r1 = runJs(VCD2PAWF_JS, inVcd, midPawf);
    assert.strictEqual(r1.status, 0, `vcd2pawf.js failed: ${r1.stderr}`);

    const r2 = runJs(PAWF2VCD_JS, midPawf, outVcd);
    assert.strictEqual(r2.status, 0, `pawf2vcd.js failed: ${r2.stderr}`);

    const orig = parseVcdCanonical(inVcd);
    const round = parseVcdCanonical(outVcd);

    assert.deepStrictEqual(round.widths, orig.widths, 'widths mismatch');
    assert.deepStrictEqual(round.traces, orig.traces, 'traces mismatch');
    if (orig.timescale) {
        assert.strictEqual(round.timescale, orig.timescale, 'timescale mismatch');
    }
    return { inVcd, midPawf, outVcd, round };
}

const tests = [
    ['basic_4state_and_dumpvars', () => {
        const vcd = `
$date 2026-11-16T22:20:00Z $end
$version TestSim 1.0 $end
$timescale 1ns $end
$scope module test_top $end
$var wire 1 ! clk $end
$var wire 1 " rst_n $end
$var reg 8 # data [7:0] $end
$upscope $end
$enddefinitions $end
$dumpvars
0!
x"
b00000000 #
$end
#5
1!
0"
b1010xz01 #
#10
0!
1"
bXZ1001xz #
#15
z!
`;
        verifyRoundtrip('basic_4state', vcd);
    }],

    ['vcd_left_extension_rules', () => {
        const vcd = `
$timescale 10ps $end
$scope module top $end
$var wire 8 a bus8 $end
$var wire 5 b bus5 $end
$upscope $end
$enddefinitions $end
#0
b0 a
b1 b
#10
b1 a
bx b
#20
bx10 a
bz01 b
#30
bZ a
bX1 b
#40
b10110011 a
b10101 b
`;
        const { round } = verifyRoundtrip('left_ext', vcd);
        assert.strictEqual(round.traces['top.bus8'][0][1], '00000000');
        assert.strictEqual(round.traces['top.bus8'][1][1], '00000001');
        assert.strictEqual(round.traces['top.bus8'][2][1], 'xxxxxx10');
        assert.strictEqual(round.traces['top.bus8'][3][1], 'zzzzzzzz');
        assert.strictEqual(round.traces['top.bus5'][2][1], 'zzz01');
        assert.strictEqual(round.traces['top.bus5'][3][1], 'xxxx1');
    }],

    ['bit_width_boundaries_and_wide_buses', () => {
        const vcd = [
            '$timescale 1ns $end',
            '$scope module widths $end',
            '$var wire 1 a w1 $end',
            '$var wire 4 b w4 $end',
            '$var wire 5 c w5 $end',
            '$var wire 8 d w8 $end',
            '$var wire 9 e w9 $end',
            '$var wire 32 f w32 $end',
            '$var wire 64 g w64 $end',
            '$var wire 130 h w130 $end',
            '$upscope $end',
            '$enddefinitions $end',
            '#0',
            '1a',
            'b10xz b',
            'b1z0x1 c',
            'b1100xxzz d',
            'b101010101 e',
            'b1111000010100101xxxxzzzz00111100 f',
            'b10101010101010101111000011110000xxxxzzzz010101011100110000110011 g',
            `b10${'1'.repeat(64)}${'x'.repeat(32)}${'z'.repeat(32)} h`,
            '#100',
            '0a', 'b0101 b', 'b00000 c', 'b00000000 d', 'b000000000 e', 'b0 f', 'bx g', 'bz h',
        ].join('\n');
        verifyRoundtrip('bit_widths', vcd);
    }],

    ['large_64bit_timestamps_and_leb128', () => {
        const vcd = `
$timescale 1fs $end
$scope module ts $end
$var wire 1 ! clk $end
$upscope $end
$enddefinitions $end
#0
0!
#127
1!
#255
0!
#16639
1!
#1000000000000
0!
#1000000000000
1!
#18446744073709551610
0!
`;
        verifyRoundtrip('large_ts', vcd);
    }],

    ['nonzero_start_and_same_timestamp_events', () => {
        const vcd = `
$timescale 1ns $end
$scope module t $end
$var wire 1 ! a $end
$var wire 1 " b $end
$upscope $end
$enddefinitions $end
#500
0!
1"
1!
#500
0"
#501
x!
z"
`;
        verifyRoundtrip('same_ts', vcd);
    }],

    ['signal_aliasing_and_deep_hierarchy', () => {
        const vcd = `
$timescale 1ns $end
$scope module soc $end
$var wire 1 ! clk $end
$scope module cpu $end
$scope module alu $end
$var wire 1 ! alu_clk $end
$var wire 4 " op[3:0] $end
$upscope $end
$upscope $end
$scope module mem $end
$var wire 1 ! mem_clk $end
$var wire 4 " mem_op [3:0] $end
$upscope $end
$upscope $end
$enddefinitions $end
#0
0!
b0011 "
#10
1!
b1100 "
#20
0!
bxz10 "
`;
        verifyRoundtrip('aliasing_hier', vcd);
    }],

    ['zero_transition_and_empty_vcd', () => {
        verifyRoundtrip('zero_trans', `
$timescale 1ns $end
$scope module top $end
$var wire 1 ! never_changes $end
$var wire 8 " active $end
$upscope $end
$enddefinitions $end
#0
b10101010 "
`);
        verifyRoundtrip('empty_vcd', `
$timescale 1ns $end
$enddefinitions $end
`);
    }],

    ['many_signals_multichar_vcd_ids', () => {
        const lines = ['$timescale 1ns $end', '$scope module big $end'];
        const N = 150;
        for (let i = 0; i < N; i++) lines.push(`$var wire 1 s${i} sig_${i} $end`);
        lines.push('$upscope $end', '$enddefinitions $end', '#0');
        for (let i = 0; i < N; i++) lines.push(`${i % 2}s${i}`);
        lines.push('#10');
        for (let i = 0; i < N; i++) lines.push(`${(i + 1) % 2}s${i}`);
        verifyRoundtrip('many_signals', lines.join('\n'));
    }],

    ['crlf_comments_multiline_timescale_and_reals', () => {
        const vcd =
            '$comment\r\n  Header comment\r\n$end\r\n' +
            '$timescale\r\n  100 ps\r\n$end\r\n' +
            '$scope module crlf_top $end\r\n' +
            '$var wire 1 ! a $end\r\n' +
            '$var real 64 $ voltage $end\r\n' +
            '$upscope $end\r\n' +
            '$enddefinitions $end\r\n' +
            '$comment body comment $end\r\n' +
            '$dumpall\r\n0!\r\nr1.25 $\r\n$end\r\n' +
            '$dumpoff\r\n$end\r\n' +
            '$dumpon\r\n$end\r\n' +
            '#10\r\n1!\r\nR3.30 $\r\n';
        verifyRoundtrip('crlf_reals', vcd);
    }],

    ['binary_layout_and_pawf_reader_js_compatibility', () => {
        const buf = fs.readFileSync(path.join(TMP_DIR, 'basic_4state.pawf'));
        assert(buf.length >= 32);
        assert(buf.subarray(0, 8).equals(MAGIC_HEADER));
        const jsonLen = Number(readU64LE(buf, 8));
        const jsonOff = Number(readU64LE(buf, buf.length - 16));
        assert.strictEqual(jsonOff, 16);
        assert(buf.subarray(buf.length - 8).equals(MAGIC_FOOTER));

        const meta = JSON.parse(buf.subarray(jsonOff, jsonOff + jsonLen).toString('utf8'));
        assert.strictEqual(meta.signals.length, 3);

        const clk = meta.signals[0];
        const slice = new Uint8Array(buf.buffer, buf.byteOffset + clk.stream_offset, clk.stream_bytes);
        const decoded = PawfSignalDecoder.decodeStream(slice, clk.width);
        assert.strictEqual(decoded.count, 4);
        assert.deepStrictEqual(Array.from(decoded.timestamps), [0n, 5n, 10n, 15n]);
        assert.strictEqual(PawfSignalDecoder.findTransitionIndex(decoded.timestamps, 7n), 1);
        assert.strictEqual(PawfSignalDecoder.findTransitionIndex(decoded.timestamps, 15n), 3);
    }],

    ['cross_language_cpp_and_js_interoperability', () => {
        if (!fs.existsSync(VCD2PAWF_CPP) || !fs.existsSync(PAWF2VCD_CPP)) {
            throw new Error('C++ binaries not found for cross-compatibility test');
        }
        const inVcd = path.join(TMP_DIR, 'bit_widths_in.vcd');
        const jsPawf = path.join(TMP_DIR, 'interop_js.pawf');
        const cppVcd = path.join(TMP_DIR, 'interop_from_js.vcd');
        const cppPawf = path.join(TMP_DIR, 'interop_cpp.pawf');
        const jsVcd = path.join(TMP_DIR, 'interop_from_cpp.vcd');

        // JS -> C++
        assert.strictEqual(runJs(VCD2PAWF_JS, inVcd, jsPawf).status, 0);
        assert.strictEqual(runBin(PAWF2VCD_CPP, jsPawf, cppVcd).status, 0);

        // C++ -> JS
        assert.strictEqual(runBin(VCD2PAWF_CPP, inVcd, cppPawf).status, 0);
        assert.strictEqual(runJs(PAWF2VCD_JS, cppPawf, jsVcd).status, 0);

        const orig = parseVcdCanonical(inVcd);
        assert.deepStrictEqual(parseVcdCanonical(cppVcd), orig, 'JS->C++ interop mismatch');
        assert.deepStrictEqual(parseVcdCanonical(jsVcd), orig, 'C++->JS interop mismatch');
    }],

    ['error_handling_and_corrupted_inputs', () => {
        const missing = path.join(TMP_DIR, 'does_not_exist.vcd');
        const dummy = path.join(TMP_DIR, 'dummy.out');

        assert.notStrictEqual(runJs(VCD2PAWF_JS, missing, dummy).status, 0);
        assert.notStrictEqual(runJs(PAWF2VCD_JS, missing, dummy).status, 0);

        const trunc = path.join(TMP_DIR, 'trunc.pawf');
        fs.writeFileSync(trunc, 'PAWF\x01\x00\x00\x00short');
        assert.notStrictEqual(runJs(PAWF2VCD_JS, trunc, dummy).status, 0);

        const badMagic = path.join(TMP_DIR, 'bad_magic.pawf');
        const b1 = Buffer.alloc(40);
        b1.write('XXXX\x01\x00\x00\x00', 0, 'binary');
        b1.write('PAWF_EOF', 32, 'ascii');
        fs.writeFileSync(badMagic, b1);
        assert.notStrictEqual(runJs(PAWF2VCD_JS, badMagic, dummy).status, 0);

        const badEof = path.join(TMP_DIR, 'bad_eof.pawf');
        const b2 = Buffer.alloc(40);
        MAGIC_HEADER.copy(b2, 0);
        b2.write('BAD_EOF!', 32, 'ascii');
        fs.writeFileSync(badEof, b2);
        assert.notStrictEqual(runJs(PAWF2VCD_JS, badEof, dummy).status, 0);

        const nonMono = path.join(TMP_DIR, 'non_mono.vcd');
        fs.writeFileSync(
            nonMono,
            '$timescale 1ns $end\n$scope module t $end\n$var wire 1 ! a $end\n' +
            '$upscope $end\n$enddefinitions $end\n#20\n1!\n#10\n0!\n'
        );
        assert.notStrictEqual(runJs(VCD2PAWF_JS, nonMono, dummy).status, 0);
    }],
];

let passed = 0;
let failed = 0;

for (const [name, fn] of tests) {
    console.log(`[RUN ] ${name}`);
    try {
        fn();
        console.log(`[PASS] ${name}`);
        passed++;
    } catch (err) {
        console.error(`[FAIL] ${name}: ${err.message}`);
        failed++;
    }
}

fs.rmSync(TMP_DIR, { recursive: true, force: true });
console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
