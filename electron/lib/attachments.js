const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { PDFParse } = require('pdf-parse');
const { execFile } = require('child_process');

const MAX_ATTACH_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_ATTACH_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ATTACH_TEXT_CHARS = 120000;
const MAX_ATTACHMENTS = 12;
const EMPTY_MSG_FALLBACK = '（用户未填写文字，请查看以下附件）';

const IMAGE_EXT_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
};

const DOC_EXT_MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  rtf: 'application/rtf',
  odt: 'application/vnd.oasis.opendocument.text',
};

const TEXT_EXTS = new Set([
  'txt', 'text', 'md', 'markdown', 'json', 'jsonc', 'json5', 'xml', 'html', 'htm', 'xhtml',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties', 'csv', 'tsv', 'log',
  'css', 'scss', 'sass', 'less', 'styl', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'pyw', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'go', 'rs', 'c', 'h', 'cpp', 'cc',
  'cxx', 'hpp', 'hh', 'cs', 'php', 'rb', 'swift', 'm', 'mm', 'dart', 'lua', 'r', 'pl', 'pm',
  'sql', 'graphql', 'gql', 'proto', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'dockerfile', 'makefile', 'gitignore', 'editorconfig', 'diff', 'patch', 'tex', 'latex',
]);

function attExt(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function attMime(name, mime) {
  if (mime) return String(mime);
  const ext = attExt(name);
  return IMAGE_EXT_MIME[ext] || DOC_EXT_MIME[ext] || 'application/octet-stream';
}

function attKind(name, mime) {
  const ext = attExt(name);
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('image/') || Object.prototype.hasOwnProperty.call(IMAGE_EXT_MIME, ext)) return 'image';
  if (
    TEXT_EXTS.has(ext) ||
    m.startsWith('text/') ||
    /^application\/(json|xml|javascript|x-yaml|yaml|x-sh|x-httpd-php|sql|graphql)$/.test(m)
  ) {
    return 'text';
  }
  if (Object.prototype.hasOwnProperty.call(DOC_EXT_MIME, ext)) return 'doc';
  return 'binary';
}

function safeAttName(name) {
  return (
    String(name || 'file')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .slice(0, 120) || 'file'
  );
}

function parseDataUrl(dataUrl) {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(dataUrl || ''));
  if (!m) throw new Error('附件数据格式无效');
  const mime = m[1] || 'application/octet-stream';
  const buffer = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  return { mime, buffer };
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
}

function cleanupExtractedText(s) {
  return String(s || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function extractDocxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const f = zip.file('word/document.xml');
  if (!f) throw new Error('DOCX 中未找到正文');
  const xml = await f.async('string');
  let out = '';
  const re = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<\/w:p>/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) out += decodeXmlEntities(m[1]);
    else if (m[0].startsWith('<w:tab')) out += '\t';
    else out += '\n';
  }
  return cleanupExtractedText(out);
}

async function extractPptxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const files = Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => {
      const na = parseInt((a.match(/slide(\d+)\.xml/) || [])[1] || '0', 10);
      const nb = parseInt((b.match(/slide(\d+)\.xml/) || [])[1] || '0', 10);
      return na - nb;
    });
  if (!files.length) throw new Error('PPTX 中未找到幻灯片');
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const xml = await zip.file(files[i]).async('string');
    const texts = [];
    const re = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
    let m;
    while ((m = re.exec(xml))) texts.push(decodeXmlEntities(m[1]));
    out.push(`--- Slide ${i + 1} ---\n${texts.join(' ')}`);
  }
  return cleanupExtractedText(out.join('\n\n'));
}

async function extractXlsxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const sharedXml = (await (zip.file('xl/sharedStrings.xml') ? zip.file('xl/sharedStrings.xml').async('string') : '')) || '';
  const shared = [];
  if (sharedXml) {
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(sharedXml))) {
      let txt = '';
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let t;
      while ((t = tRe.exec(m[1]))) txt += decodeXmlEntities(t[1]);
      shared.push(txt);
    }
  }
  const sheets = Object.keys(zip.files)
    .filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f))
    .sort((a, b) => {
      const na = parseInt((a.match(/sheet(\d+)\.xml/) || [])[1] || '0', 10);
      const nb = parseInt((b.match(/sheet(\d+)\.xml/) || [])[1] || '0', 10);
      return na - nb;
    });
  if (!sheets.length) throw new Error('XLSX 中未找到工作表');
  const out = [];
  for (const sf of sheets) {
    const xml = await zip.file(sf).async('string');
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const cells = [];
      const cRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm;
      while ((cm = cRe.exec(rm[1]))) {
        const attrs = cm[1] || '';
        const inner = cm[2] || '';
        const type = (/t="([^"]+)"/.exec(attrs) || [])[1] || '';
        let val = '';
        if (type === 's') {
          const v = (/<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner) || [])[1] || '';
          val = shared[parseInt(v, 10)] || '';
        } else if (type === 'inlineStr') {
          const t = (/<t\b[^>]*>([\s\S]*?)<\/t>/.exec(inner) || [])[1] || '';
          val = decodeXmlEntities(t);
        } else {
          const v = (/<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner) || [])[1] || '';
          val = decodeXmlEntities(v);
        }
        cells.push(val.replace(/\s+/g, ' '));
      }
      rows.push(cells.join('\t'));
    }
    out.push(`--- ${path.basename(sf)} ---\n${rows.join('\n')}`);
  }
  return cleanupExtractedText(out.join('\n\n'));
}

function extractTextutil(filePath) {
  return new Promise((resolve, reject) => {
    execFile('textutil', ['-convert', 'txt', '-stdout', filePath], { maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(String(err.message || err).slice(0, 200)));
      resolve(String(stdout || ''));
    });
  });
}

async function extractDocumentText(buffer, ext, filePath) {
  if (ext === 'pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const r = await parser.getText();
      return cleanupExtractedText((r && r.text) || '');
    } finally {
      try {
        if (parser.destroy) await parser.destroy();
      } catch {
        /* ignore */
      }
    }
  }
  if (ext === 'docx') return extractDocxText(buffer);
  if (ext === 'pptx') return extractPptxText(buffer);
  if (ext === 'xlsx') return extractXlsxText(buffer);
  if (ext === 'doc' || ext === 'rtf' || ext === 'odt') {
    if (!filePath) throw new Error(`暂不支持解析 .${ext}（需要本地文件路径）`);
    return cleanupExtractedText(await extractTextutil(filePath));
  }
  throw new Error(`暂不支持解析 .${ext} 文件`);
}

/**
 * 把前端传来的附件规范化为可展示 + 可发送给模型的结构。
 * 返回项：{ id, name, mime, size, kind: 'image'|'file', path?, dataUrl?, text?, truncated?, error?, note? }
 */
async function prepareAttachments(rawList, uploadsDir) {
  const arr = Array.isArray(rawList) ? rawList.slice(0, MAX_ATTACHMENTS) : [];
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || 'att_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
    const name = safeAttName(raw.name || 'attachment');
    const ext = attExt(name);
    const declaredMime = String(raw.mime || '');
    const kindHint = attKind(name, declaredMime || raw.type);
    let size = Number(raw.size) || 0;
    let srcPath = '';
    if (raw.path && typeof raw.path === 'string') {
      try {
        if (fs.statSync(raw.path).isFile()) srcPath = raw.path;
      } catch {
        /* ignore */
      }
    }
    try {
      if (kindHint === 'image') {
        let buf;
        let mime = declaredMime || IMAGE_EXT_MIME[ext] || 'image/png';
        if (srcPath) {
          const st = fs.statSync(srcPath);
          size = st.size;
          if (size > MAX_ATTACH_IMAGE_BYTES) throw new Error('图片超过 12MB 限制');
          buf = fs.readFileSync(srcPath);
        } else if (typeof raw.dataUrl === 'string' && raw.dataUrl) {
          const d = parseDataUrl(raw.dataUrl);
          buf = d.buffer;
          if (d.mime) mime = d.mime;
        } else {
          throw new Error('缺少图片数据');
        }
        if (!buf || !buf.length) throw new Error('图片内容为空');
        if (buf.length > MAX_ATTACH_IMAGE_BYTES) throw new Error('图片超过 12MB 限制');
        if (!mime.startsWith('image/')) mime = IMAGE_EXT_MIME[ext] || 'image/png';
        // 图片统一落到 uploads 目录：srcPath 在 uploads 之外（如草稿附件/临时文件）时也复制一份，
        // 否则发送后清草稿会删掉文件、消息里的图（cockpit-image://file/<path>）就失效
        let savedPath = '';
        if (srcPath) {
          try {
            if (path.resolve(path.dirname(srcPath)) === path.resolve(uploadsDir)) savedPath = srcPath;
          } catch {
            /* ignore */
          }
        }
        if (!savedPath) {
          fs.mkdirSync(uploadsDir, { recursive: true });
          savedPath = path.join(uploadsDir, `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}_${name}`);
          fs.writeFileSync(savedPath, buf);
        }
        const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
        out.push({ id, name, mime, size: buf.length, kind: 'image', path: savedPath, dataUrl });
        continue;
      }

      if (srcPath) {
        const st = fs.statSync(srcPath);
        size = st.size;
        if (size > MAX_ATTACH_FILE_BYTES) throw new Error('文件超过 25MB 限制');
      }

      if (kindHint === 'text') {
        let text = '';
        if (typeof raw.text === 'string') text = raw.text;
        else if (srcPath) text = fs.readFileSync(srcPath, 'utf8');
        else if (typeof raw.dataUrl === 'string' && raw.dataUrl) text = parseDataUrl(raw.dataUrl).buffer.toString('utf8');
        else throw new Error('缺少文件内容');
        const truncated = text.length > MAX_ATTACH_TEXT_CHARS;
        if (truncated) text = text.slice(0, MAX_ATTACH_TEXT_CHARS);
        out.push({
          id,
          name,
          mime: declaredMime || 'text/plain',
          size: size || Buffer.byteLength(text, 'utf8'),
          kind: 'file',
          text,
          truncated,
          path: srcPath || undefined,
        });
        continue;
      }

      if (kindHint === 'doc') {
        let buffer = null;
        if (typeof raw.text === 'string' && raw.text) {
          // 前端已提取文本（兼容模式）
          const truncated = raw.text.length > MAX_ATTACH_TEXT_CHARS;
          out.push({
            id,
            name,
            mime: declaredMime || DOC_EXT_MIME[ext] || 'application/octet-stream',
            size,
            kind: 'file',
            text: truncated ? raw.text.slice(0, MAX_ATTACH_TEXT_CHARS) : raw.text,
            truncated,
            path: srcPath || undefined,
          });
          continue;
        }
        if (srcPath) buffer = fs.readFileSync(srcPath);
        else if (typeof raw.dataUrl === 'string' && raw.dataUrl) buffer = parseDataUrl(raw.dataUrl).buffer;
        else throw new Error('缺少文件数据');
        if (buffer.length > MAX_ATTACH_FILE_BYTES) throw new Error('文件超过 25MB 限制');
        let text = await extractDocumentText(buffer, ext, srcPath);
        const truncated = text.length > MAX_ATTACH_TEXT_CHARS;
        if (truncated) text = text.slice(0, MAX_ATTACH_TEXT_CHARS);
        out.push({
          id,
          name,
          mime: declaredMime || DOC_EXT_MIME[ext] || 'application/octet-stream',
          size: size || buffer.length,
          kind: 'file',
          text,
          truncated,
          path: srcPath || undefined,
        });
        continue;
      }

      // 未知二进制：保留文件信息与路径，供模型/任务参考
      out.push({
        id,
        name,
        mime: declaredMime || attMime(name, declaredMime),
        size,
        kind: 'file',
        path: srcPath || undefined,
        note: srcPath ? `二进制文件，未提取到文本内容（本地路径：${srcPath}）` : '二进制文件，未提取到文本内容。',
      });
    } catch (e) {
      out.push({
        id,
        name,
        mime: declaredMime || attMime(name, declaredMime),
        size,
        kind: kindHint === 'image' ? 'image' : 'file',
        error: String((e && e.message) || e).slice(0, 300),
      });
    }
  }
  return out;
}

/**
 * 把用户文字 + 规范化后的附件构造成发给模型的内容（string 或 OpenAI multimodal parts）。
 * 历史里只保存轻量路径标记，真正请求模型前由 expandMessagesForModel 转成 data URL。
 */
function buildUserContent(text, atts) {
  const typed = String(text || '').trim();
  if (!atts || !atts.length) return typed;
  const parts = [{ type: 'text', text: typed || EMPTY_MSG_FALLBACK }];
  for (const a of atts) {
    if (a.kind === 'image') {
      parts.push({ type: 'text', text: `【附件图片】${a.name}|${a.mime || 'image/png'}|${a.size || 0}` });
      if (a.path) parts.push({ type: 'image_url', image_url: { url: `cockpit-image://file/${encodeURIComponent(a.path)}` } });
      else if (a.dataUrl) parts.push({ type: 'image_url', image_url: { url: a.dataUrl } });
      continue;
    }
    if (a.error) {
      parts.push({
        type: 'text',
        text: `【附件说明】${a.name}|${a.mime || ''}|${a.size || 0}\n附件「${a.name}」无法读取：${a.error}`,
      });
      continue;
    }
    if (a.text !== undefined) {
      parts.push({
        type: 'text',
        text: `【附件文件】${a.name}|${a.mime || ''}|${a.size || 0}${a.truncated ? '|已截断' : ''}\n${a.text}\n【附件结束】`,
      });
      continue;
    }
    parts.push({
      type: 'text',
      text: `【附件说明】${a.name}|${a.mime || ''}|${a.size || 0}\n${a.note || '该文件未提取到文本内容。'}${a.path ? `\n本地路径：${a.path}` : ''}`,
    });
  }
  return parts;
}

/** 解析保存的历史 user content，给前端返回：用户输入的文字 + 附件列表（不含文件正文） */
function parseUserContent(content) {
  if (typeof content === 'string') return { text: content, attachments: [] };
  if (!Array.isArray(content)) return { text: '', attachments: [] };
  let text = '';
  let gotText = false;
  const attachments = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text' && typeof p.text === 'string') {
      const t = p.text;
      let m;
      if ((m = /^【附件文件】([^\n]*)/.exec(t))) {
        const [name, mime, size] = m[1].split('|');
        attachments.push({ kind: 'file', name: name || 'file', mime: mime || '', size: Number(size) || 0 });
        continue;
      }
      if ((m = /^【附件图片】([^\n]*)/.exec(t))) {
        const [name, mime, size] = m[1].split('|');
        attachments.push({ kind: 'image', name: name || 'image', mime: mime || '', size: Number(size) || 0, src: '' });
        continue;
      }
      if ((m = /^【附件说明】([^\n]*)/.exec(t))) {
        const [name, mime, size] = m[1].split('|');
        attachments.push({ kind: 'file', name: name || 'file', mime: mime || '', size: Number(size) || 0 });
        continue;
      }
      if (!gotText) {
        text = t === EMPTY_MSG_FALLBACK ? '' : t;
        gotText = true;
      }
      continue;
    }
    if (p.type === 'image_url' && p.image_url && typeof p.image_url.url === 'string') {
      let src = p.image_url.url;
      if (/^cockpit-image:\/\/file\//i.test(src)) {
        try {
          src = decodeURIComponent(src.slice('cockpit-image://file/'.length));
        } catch {
          /* ignore */
        }
      }
      const last = [...attachments].reverse().find((a) => a.kind === 'image' && !a.src);
      if (last) last.src = src;
      else attachments.push({ kind: 'image', name: 'image', mime: '', size: 0, src });
    }
  }
  return { text: text.trim(), attachments };
}

module.exports = {
  MAX_ATTACHMENTS,
  EMPTY_MSG_FALLBACK,
  prepareAttachments,
  buildUserContent,
  parseUserContent,
};
