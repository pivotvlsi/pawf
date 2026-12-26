'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');

const ROOT = path.resolve(__dirname, '..');
const EXE = process.platform === 'win32' ? '.exe' : '';
const VCD2PAWF_BIN = path.join(ROOT, 'cpp', 'vcd2pawf', `vcd2pawf${EXE}`);
const ENGINE_BIN = path.join(ROOT, 'cpp', 'pawf_engine', `pawf_engine${EXE}`);
const CASES_DIR = path.join(ROOT, 'tests', 'testcases');
const TMP_DIR = path.join(ROOT, 'tests', 'tmp_engine_tests');

fs.mkdirSync(TMP_DIR, { recursive: true });

class EngineHarness {
    constructor() {
        this.proc = spawn(ENGINE_BIN, ['--server'], { stdio: ['pipe', 'pipe', 'pipe'] });
        this.pending = [];
        const rl = readline.createInterface({ input: this.proc.stdout });
        rl.on('line', (line) => {
            const w = this.pending.shift();
            if (w) w.resolve(JSON.parse(line));
        });
    }
    request(obj) {
        return new Promise((resolve, reject) => {
            this.pending.push({ resolve, reject });
            this.proc.stdin.write(JSON.stringify(obj) + '\n');
        });
    }
    async close() {
        await this.request({ cmd: 'quit' });
        this.proc.kill();
    }
}

function makePawfFromFixture(vcdFile) {
    const out = path.join(TMP_DIR, `${path.basename(vcdFile, '.vcd')}.pawf`);
    const r = spawnSync(VCD2PAWF_BIN, [path.join(CASES_DIR, vcdFile), out], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `vcd2pawf failed on ${vcdFile}: ${r.stderr}`);
    return out;
}

async function main() {
    const eng = new EngineHarness();
    let passed = 0;
    let failed = 0;

    async function runTest(name, fn) {
        console.log(`[RUN ] ${name}`);
        try {
            await fn();
            console.log(`[PASS] ${name}`);
            passed++;
        } catch (err) {
            console.error(`[FAIL] ${name}: ${err.message}`);
            failed++;
        }
    }

    await runTest('lazy_open_zero_signals_decoded', async () => {
        const pawf = makePawfFromFixture('01_basic_4state.vcd');
        const info = await eng.request({ cmd: 'open', path: pawf });
        assert.strictEqual(info.ok, true);
        assert.strictEqual(info.cached_signals, 0, 'open must not decode any signal streams');
        assert.strictEqual(info.signals.length, 3);
        assert.strictEqual(info.timescale, '1ns');
        assert.strictEqual(info.top_module, 'test_top');
    });

    await runTest('lazy_load_and_cache_hit', async () => {
        const r1 = await eng.request({ cmd: 'load_signal', id: 0 });
        assert.strictEqual(r1.ok, true);
        assert.strictEqual(r1.cache_hit, false);
        assert.strictEqual(r1.cached_signals, 1);
        assert.strictEqual(r1.transitions.length, 4);

        const r2 = await eng.request({ cmd: 'load_signal', id: 0 });
        assert.strictEqual(r2.ok, true);
        assert.strictEqual(r2.cache_hit, true);
        assert.strictEqual(r2.cached_signals, 1);
        assert.deepStrictEqual(r2.transitions, r1.transitions);
    });

    await runTest('windowed_query_and_max_points_decimation', async () => {
        const w = await eng.request({ cmd: 'load_signal', id: 0, start: '5', end: '10' });
        assert.strictEqual(w.ok, true);
        assert.strictEqual(w.cache_hit, true);
        // Window [5, 10] should include t=5 and t=10
        assert.deepStrictEqual(w.transitions.map((t) => t[0]), ['5', '10']);

        const dec = await eng.request({ cmd: 'load_signal', id: 0, max_points: 2 });
        assert.strictEqual(dec.ok, true);
        assert(dec.transitions.length <= 3, 'decimation should bound transition count');
    });

    await runTest('wide_buses_and_64bit_timestamps_in_engine', async () => {
        const pawfWide = makePawfFromFixture('03_wide_buses.vcd');
        const infoW = await eng.request({ cmd: 'open', path: pawfWide });
        assert.strictEqual(infoW.ok, true);
        assert.strictEqual(infoW.signals.length, 8);
        const s130 = await eng.request({ cmd: 'load_signal', id: 7 });
        assert.strictEqual(s130.ok, true);
        assert.strictEqual(s130.width, 130);
        assert.strictEqual(s130.transitions[0][1].length, 130);

        const pawfTs = makePawfFromFixture('04_large_64bit_timestamps.vcd');
        const infoT = await eng.request({ cmd: 'open', path: pawfTs });
        assert.strictEqual(infoT.ok, true);
        const clk = await eng.request({ cmd: 'load_signal', id: 0 });
        assert.strictEqual(clk.ok, true);
        assert.strictEqual(clk.max_time, '18446744073709551610');
    });

    await runTest('zero_transition_signal_in_engine', async () => {
        const pawf = makePawfFromFixture('06_zero_transitions.vcd');
        const info = await eng.request({ cmd: 'open', path: pawf });
        assert.strictEqual(info.ok, true);
        const idle = await eng.request({ cmd: 'load_signal', id: 0 });
        assert.strictEqual(idle.ok, true);
        assert.strictEqual(idle.total_transitions, 0);
        assert.deepStrictEqual(idle.transitions, []);
    });

    await runTest('all_8_fixture_files_open_and_lazy_load', async () => {
        const files = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.vcd')).sort();
        assert.strictEqual(files.length, 8);
        for (const f of files) {
            const pawf = makePawfFromFixture(f);
            const info = await eng.request({ cmd: 'open', path: pawf });
            assert.strictEqual(info.ok, true, `open failed for ${f}`);
            assert.strictEqual(info.cached_signals, 0);
            if (info.signals.length > 0) {
                const sig0 = await eng.request({ cmd: 'load_signal', id: 0 });
                assert.strictEqual(sig0.ok, true, `load_signal(0) failed for ${f}`);
            }
        }
    });

    await runTest('error_handling_bad_file_and_oob_signal', async () => {
        const badSig = await eng.request({ cmd: 'load_signal', id: 99999 });
        assert.strictEqual(badSig.ok, false);

        const badFile = await eng.request({ cmd: 'open', path: path.join(TMP_DIR, 'missing.pawf') });
        assert.strictEqual(badFile.ok, false);

        const badCmd = await eng.request({ cmd: 'unknown_cmd' });
        assert.strictEqual(badCmd.ok, false);
    });

    await eng.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });

    console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
