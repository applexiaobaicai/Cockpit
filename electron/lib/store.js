const fs = require('fs');
const path = require('path');
// W12-5（M41）：userData 不再在这里绑死 —— 由宿主（electron/main.js）通过 init({ dir }) 注入；
// require 期只做一次「有 Electron app 就记住它、没有就留空」的探测，纯 node 下不抛。
let electronApp = null;
try {
  electronApp = require('electron').app || null;
} catch {
  /* 非 Electron 环境：无 app */
}
const { writeAtomic } = require('./atomic-write');

const DEFAULTS = { roots: [], presets: [], tunnels: [], ports: {}, favorites: {}, sessFavs: [] };

let baseDir = '';
function init(o = {}) {
  baseDir = String((o && o.dir) || '').trim();
  if (!baseDir && electronApp) {
    try {
      baseDir = electronApp.getPath('userData');
    } catch {
      /* 非 Electron 环境留空 */
    }
  }
  return module.exports;
}

// 未显式 init() 时惰性回退到 Electron app.getPath('userData')（兼容既有自测的 electron 打桩）
function dir() {
  if (!baseDir && electronApp) init();
  return baseDir;
}

function file() {
  return path.join(dir(), 'devdeck.json');
}

function read() {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    try { fs.renameSync(file(), `${file()}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
}

function write(data) {
  writeAtomic(file(), JSON.stringify(data, null, 2));
}

function patch(partial) {
  const data = { ...read(), ...partial };
  write(data);
  return data;
}

// W7-6：编排器 run 记录独立成文件（紧凑 JSON，无缩进；原子写走 atomic-write）
// devdeck.json 只留 {id,status,endedAt} 兼容壳，避免 400ms 去抖整写配置时重复序列化整份 run 表
function runsPath() {
  return path.join(dir(), 'orchestrator-runs.json');
}

// 读不到/坏文件返回 null（调用方回退 devdeck.json 的 orchestrator.runs）
function readRuns() {
  try {
    const raw = JSON.parse(fs.readFileSync(runsPath(), 'utf8'));
    return Array.isArray(raw) ? raw : Array.isArray(raw && raw.runs) ? raw.runs : [];
  } catch {
    return null;
  }
}

function writeRuns(runs) {
  writeAtomic(runsPath(), JSON.stringify(Array.isArray(runs) ? runs : []));
}

module.exports = { init, read, write, patch, file, runsPath, readRuns, writeRuns };
