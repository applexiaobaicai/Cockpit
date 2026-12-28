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

module.exports = { read, write, patch, file };
