'use strict';

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const readline = require('readline');

const REPO_ROOT = path.resolve(__dirname, '..');
const EXE = process.platform === 'win32' ? '.exe' : '';
const ENGINE_BIN = path.join(REPO_ROOT, 'cpp', 'pawf_engine', `pawf_engine${EXE}`);
const VCD2PAWF_BIN = path.join(REPO_ROOT, 'cpp', 'vcd2pawf', `vcd2pawf${EXE}`);

class CppEngineClient {
    constructor() {
        this.proc = null;
        this.pending = [];
    }

    start() {
        if (this.proc) return;
        if (!fs.existsSync(ENGINE_BIN)) {
            throw new Error(`C++ engine not built: ${ENGINE_BIN}. Run "mingw32-make all" in repo root.`);
        }
        this.proc = spawn(ENGINE_BIN, ['--server'], { stdio: ['pipe', 'pipe', 'pipe'] });
        const rl = readline.createInterface({ input: this.proc.stdout });
        rl.on('line', (line) => {
            const waiter = this.pending.shift();
            if (!waiter) return;
            try {
                waiter.resolve(JSON.parse(line));
            } catch (err) {
                waiter.reject(new Error(`Invalid JSON from C++ engine: ${err.message}`));
            }
        });
        this.proc.on('exit', () => {
            this.proc = null;
            while (this.pending.length > 0) {
                this.pending.shift().reject(new Error('C++ engine exited unexpectedly'));
            }
        });
    }

    request(payload) {
        this.start();
        return new Promise((resolve, reject) => {
            this.pending.push({ resolve, reject });
            this.proc.stdin.write(JSON.stringify(payload) + '\n');
        });
    }

    stop() {
        if (this.proc) {
            try {
                this.proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n');
            } catch (_) {}
            this.proc.kill();
            this.proc = null;
        }
    }
}

const engine = new CppEngineClient();
let mainWindow = null;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 1000,
        minHeight: 650,
        backgroundColor: '#0b0f17',
        title: 'PivotVLSI PAWF Viewer',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });

    mainWindow.setMenuBarVisibility(false);
    mainWindow.loadFile(path.join(__dirname, 'index.html'));

    // Allow F5 / Ctrl+R to reload live HTML/CSS/JS edits immediately
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r'))) {
            event.preventDefault();
            mainWindow.webContents.reloadIgnoringCache();
        }
    });
}

async function openWaveformFile(filePath) {
    let targetPawf = filePath;
    let convertedFromVcd = false;

    if (filePath.toLowerCase().endsWith('.vcd')) {
        const tmpPawf = path.join(os.tmpdir(), `pawf_view_${path.basename(filePath)}.pawf`);
        const res = spawnSync(VCD2PAWF_BIN, [filePath, tmpPawf], { encoding: 'utf8' });
        if (res.status !== 0) {
            return { ok: false, error: `vcd2pawf conversion failed: ${res.stderr || res.error}` };
        }
        targetPawf = tmpPawf;
        convertedFromVcd = true;
    }

    const info = await engine.request({ cmd: 'open', path: targetPawf });
    if (!info.ok) return info;
    return {
        ...info,
        filePath,
        fileName: path.basename(filePath),
        convertedFromVcd,
    };
}

ipcMain.handle('dialog:open-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Open PAWF or VCD Waveform',
        properties: ['openFile'],
        filters: [
            { name: 'Waveform Files', extensions: ['pawf', 'vcd'] },
            { name: 'PAWF Files', extensions: ['pawf'] },
            { name: 'VCD Files', extensions: ['vcd'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true };
    return openWaveformFile(res.filePaths[0]);
});

ipcMain.handle('dialog:open-netlist', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Import Netlist (Verilog / SystemVerilog / SPICE)',
        properties: ['openFile'],
        filters: [
            { name: 'Netlist Files', extensions: ['v', 'sv', 'vh', 'svh', 'net', 'sp', 'spice', 'txt'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (res.canceled || res.filePaths.length === 0) return { canceled: true };
    const filePath = res.filePaths[0];
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        return { ok: true, filePath, fileName: path.basename(filePath), content };
    } catch (err) {
        return { ok: false, error: `Failed to read netlist: ${err.message}` };
    }
});

ipcMain.handle('file:open-path', async (_evt, filePath) => {
    return openWaveformFile(filePath);
});

ipcMain.handle('file:open-sample', async () => {
    const sampleVcd = path.join(REPO_ROOT, 'tests', 'testcases', '01_basic_4state.vcd');
    if (!fs.existsSync(sampleVcd)) {
        return { ok: false, error: 'Sample testcase not found in tests/testcases/' };
    }
    return openWaveformFile(sampleVcd);
});

ipcMain.handle('engine:load-signal', async (_evt, req) => {
    return engine.request({
        cmd: 'load_signal',
        id: req.id,
        ...(req.start !== undefined ? { start: String(req.start) } : {}),
        ...(req.end !== undefined ? { end: String(req.end) } : {}),
        ...(req.maxPoints !== undefined ? { max_points: req.maxPoints } : {}),
    });
});

app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    engine.stop();
    if (process.platform !== 'darwin') app.quit();
});
