import { ChatImage } from './RichMarkdown';

const api = () => window.devdeck;

export interface Attachment {
  id?: string;
  name?: string;
  mime?: string;
  size?: number;
  kind?: string;
  dataUrl?: string;
  text?: string;
  path?: string;
  src?: string;
  error?: string;
}

const AT_IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const AT_TEXT_EXTS = new Set([
  'txt', 'text', 'md', 'markdown', 'json', 'jsonc', 'json5', 'xml', 'html', 'htm', 'xhtml',
  'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties', 'csv', 'tsv', 'log',
  'css', 'scss', 'sass', 'less', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'go', 'rs', 'c', 'h', 'cpp', 'cc',
  'cxx', 'hpp', 'cs', 'php', 'rb', 'swift', 'm', 'mm', 'dart', 'lua', 'r', 'sql', 'graphql',
  'gql', 'proto', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd', 'dockerfile', 'makefile',
  'gitignore', 'editorconfig', 'diff', 'patch', 'tex', 'latex',
]);

function fmtSize(n?: number) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function isTextLikeFile(file: File) {
  const mime = String(file.type || '').toLowerCase();
  const ext = (String(file.name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  if (mime.startsWith('text/')) return true;
  if (/^application\/(json|xml|javascript|x-yaml|yaml|x-sh|x-httpd-php|sql|graphql)$/.test(mime)) return true;
  return AT_TEXT_EXTS.has(ext);
}

export async function fileToAttachment(file: File): Promise<Attachment> {
  const name = file.name || `粘贴图片-${Date.now()}.png`;
  const mime = file.type || '';
  const size = file.size || 0;
  const id = 'att_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  if (mime.startsWith('image/') || AT_IMAGE_RE.test(name)) {
    if (size > 12 * 1024 * 1024) throw new Error('图片超过 12MB 限制');
    const dataUrl = await readFileAsDataURL(file);
    return { id, name, mime: mime || 'image/png', size, kind: 'image', dataUrl };
  }
  if (isTextLikeFile(file)) {
    if (size > 5 * 1024 * 1024) throw new Error('文本文件超过 5MB 限制');
    const text = await file.text();
    return { id, name, mime: mime || 'text/plain', size, kind: 'text', text };
  }
  if (size > 25 * 1024 * 1024) throw new Error('文件超过 25MB 限制');
  let path = '';
  try {
    path = api()?.attach?.pathForFile?.(file) || (file as any).path || '';
  } catch {
    path = '';
  }
  if (path) return { id, name, mime, size, kind: 'file', path };
  const dataUrl = await readFileAsDataURL(file);
  return { id, name, mime, size, kind: 'file', dataUrl };
}

export function AttachmentView({ items, onRemove }: { items: Attachment[]; onRemove?: (idx: number) => void }) {
  if (!items || !items.length) return null;
  return (
    <div className="orch-attach-list">
      {items.map((a, i) => {
        const isImg = a.kind === 'image';
        const src = a.dataUrl || a.src || '';
        return (
          <div key={a.id || i} className={'orch-attach-item' + (isImg ? ' is-image' : '')} title={a.name || ''}>
            {isImg ? (
              src ? (
                <ChatImage src={src} alt={a.name || '图片'} caption="" />
              ) : (
                <span className="orch-attach-icon">🖼</span>
              )
            ) : (
              <span className="orch-attach-icon">📄</span>
            )}
            <span className="orch-attach-name">{a.name || (isImg ? '图片' : '文件')}</span>
            {!isImg && <span className="orch-attach-size">{fmtSize(a.size)}</span>}
            {a.error && (
              <span className="orch-attach-err" title={a.error}>
                !
              </span>
            )}
            {onRemove && (
              <button type="button" className="orch-attach-x" title="移除" onClick={() => onRemove(i)}>
                ×
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

