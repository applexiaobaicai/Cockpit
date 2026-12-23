const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = { roots: [], presets: [], tunnels: [], ports: {}, favorites: {}, sessFavs: [] };

function file() {
  return path.join(app.getPath('userData'), 'devdeck.json');
}

function read() {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULTS));
  }
}

function write(data) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(data, null, 2), 'utf8');
}

function patch(partial) {
  const data = { ...read(), ...partial };
  write(data);
  return data;
}

module.exports = { read, write, patch, file };
