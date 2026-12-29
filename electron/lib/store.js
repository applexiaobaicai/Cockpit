const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { writeAtomic } = require('./atomic-write');

const DEFAULTS = { roots: [], presets: [], tunnels: [], ports: {}, favorites: {}, sessFavs: [] };

function file() {
  return path.join(app.getPath('userData'), 'devdeck.json');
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
  return path.join(app.getPath('userData'), 'orchestrator-runs.json');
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

module.exports = { read, write, patch, file, runsPath, readRuns, writeRuns };
