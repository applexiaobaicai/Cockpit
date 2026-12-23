const fs = require('fs');
const path = require('path');

function list(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.name !== '.DS_Store')
    .map((e) => ({ name: e.name, path: path.join(dir, e.name), isDir: e.isDirectory() }))
    .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

function uniqueDest(destDir, name) {
  let target = path.join(destDir, name);
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let i = 2;
  while (fs.existsSync(path.join(destDir, `${base}-${i}${ext}`))) i++;
  return path.join(destDir, `${base}-${i}${ext}`);
}

function copy(src, destDir) {
  if (path.resolve(destDir).startsWith(path.resolve(src) + path.sep)) {
    throw new Error('不能复制到自身子目录');
  }
  const target = uniqueDest(destDir, path.basename(src));
  fs.cpSync(src, target, { recursive: true });
  return target;
}

function move(src, destDir) {
  const target = uniqueDest(destDir, path.basename(src));
  if (target.startsWith(path.resolve(src) + path.sep)) throw new Error('不能移动到自身子目录');
  fs.renameSync(src, target);
  return target;
}

function rename(p, newName) {
  if (!newName || /[\\/]/.test(newName)) throw new Error('名称非法');
  const target = path.join(path.dirname(p), newName);
  if (fs.existsSync(target)) throw new Error('同名已存在');
  fs.renameSync(p, target);
  return target;
}

function newFolder(parent, name) {
  if (!name || /[\\/]/.test(name)) throw new Error('名称非法');
  const p = path.join(parent, name);
  if (fs.existsSync(p)) throw new Error('同名已存在');
  fs.mkdirSync(p);
  return p;
}

function normalizeGitUrl(url, base) {
  const u = (url || '').trim();
  if (!u) throw new Error('请输入 git 地址');
  if (/^[a-z]+:\/\//i.test(u) || u.startsWith('git@')) return u;
  const b = (base || '').trim().replace(/\/$/, '');
  if (b) return `${b}/${u.replace(/^\//, '')}`;
  return u;
}

module.exports = { list, copy, move, rename, newFolder, uniqueDest, normalizeGitUrl };
