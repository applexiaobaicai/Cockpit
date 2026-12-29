import { memo, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import hljs from 'highlight.js/lib/common';
import plantumlEncoder from 'plantuml-encoder';
import { deflate } from 'pako';
import 'katex/dist/katex.min.css';
import 'highlight.js/styles/github-dark.css';

const devdeck = () => (window as any).devdeck;

/* ------------------------------------------------------------------ */
/* 图片：支持本地绝对路径 / file:// / cockpit-image:// / http(s) / data: */
/* ------------------------------------------------------------------ */

export function ChatImage({ src, alt, caption }: { src: string; alt?: string; caption?: string }) {
  const [resolved, setResolved] = useState<{ ok: boolean; src?: string; error?: string } | null>(null);
  const [preview, setPreview] = useState(false);
  const [imgErr, setImgErr] = useState('');
  useEffect(() => {
    let alive = true;
    setResolved(null);
    setImgErr('');
    if (!src) {
      setResolved({ ok: false, error: '空图片地址' });
      return;
    }
    if (/^(https?:|blob:|data:image\/)/i.test(src)) {
      setResolved({ ok: true, src });
      return;
    }
    devdeck()
      ?.orchestrator?.image(src)
      .then((r: any) => {
        if (!alive) return;
        if (r?.ok && r.src) setResolved({ ok: true, src: r.src });
        else setResolved({ ok: false, error: r?.error || '加载失败' });
      })
      .catch((e: any) => {
        if (alive) setResolved({ ok: false, error: String(e?.message || e) });
      });
    return () => {
      alive = false;
    };
  }, [src]);
  // 全屏看原图：ESC 关闭（点遮罩 / 点关闭按钮同样关闭）
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setPreview(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview]);
  const label = caption || alt || '';
  if (!resolved) return <div className="orch-img-loading">图片加载中…</div>;
  if (!resolved.ok) {
    return (
      <div className="orch-img-err">
        图片加载失败：{resolved.error}
        <div className="mono">{src}</div>
      </div>
    );
  }
  return (
    <>
      <figure className="orch-img-card">
        <img
          src={resolved.src}
          alt={label}
          title={label || '点击放大看原图'}
          onError={() => setImgErr('图片无法显示（格式不受支持或文件已损坏）')}
          onClick={() => setPreview(true)}
        />
        {imgErr && <figcaption className="orch-img-err">{imgErr}</figcaption>}
        {label && !imgErr && <figcaption>{label}</figcaption>}
      </figure>
      {preview && (
        <div
          className="orch-img-overlay"
          role="dialog"
          aria-modal="true"
          title="点击空白处或按 ESC 关闭"
          onClick={() => setPreview(false)}
        >
          <button
            type="button"
            className="orch-img-overlay-x"
            title="关闭（ESC）"
            onClick={(e) => {
              e.stopPropagation();
              setPreview(false);
            }}
          >
            ×
          </button>
          <img
            src={resolved.src}
            alt={label}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ */
/* 代码块 / 图表                                                       */
/* ------------------------------------------------------------------ */

function escapeHtml(s: string) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightCode(code: string, lang: string) {
  const l = String(lang || '').toLowerCase();
  if (!l || l === 'text' || l === 'txt' || l === 'plaintext' || l === 'plain') return escapeHtml(code);
  if (l === 'mermaid' || l === 'mmd' || l === 'plantuml' || l === 'puml' || l === 'dot' || l === 'graphviz') {
    return escapeHtml(code);
  }
  const alias: Record<string, string> = {
    svg: 'xml',
    html: 'xml',
    htm: 'xml',
    vue: 'xml',
    xml: 'xml',
    jsonc: 'json',
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    py: 'python',
    sh: 'bash',
    zsh: 'bash',
    shell: 'bash',
    yml: 'yaml',
    md: 'markdown',
    cxx: 'cpp',
    hpp: 'cpp',
    h: 'cpp',
  };
  const useLang = alias[l] || l;
  try {
    if (hljs.getLanguage(useLang)) return hljs.highlight(code, { language: useLang, ignoreIllegals: true }).value;
    return hljs.highlightAuto(code).value;
  } catch {
    return escapeHtml(code);
  }
}

function CopyButton({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    []
  );
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        await devdeck()?.clip?.write(text);
      } catch {
        /* ignore */
      }
    }
    setOk(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOk(false), 1400);
  };
  return (
    <button type="button" className="orch-code-btn" onClick={copy}>
      {ok ? '已复制' : '复制'}
    </button>
  );
}

function CodeCard({ lang, code, title }: { lang: string; code: string; title?: string }) {
  const label = title || lang || 'text';
  const html = useMemo(() => highlightCode(code, lang), [code, lang]);
  return (
    <div className="orch-code-card">
      <div className="orch-code-head">
        <span className="orch-code-lang">{label}</span>
        <CopyButton text={code} />
      </div>
      <pre className="orch-code">
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}

/* ---------------------------- Mermaid ----------------------------- */

let mermaidReady = false;
let mermaidSeq = 0;

async function renderMermaid(code: string) {
  const mod: any = await import('mermaid');
  const mermaid = mod.default || mod;
  if (!mermaidReady) {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
      themeVariables: {
        background: '#1b1b1f',
        primaryColor: '#2b2b33',
        primaryTextColor: '#e8e8ea',
        primaryBorderColor: '#4f8cff',
        lineColor: '#9a9aa5',
        secondaryColor: '#34343d',
        tertiaryColor: '#232329',
      },
    });
    mermaidReady = true;
  }
  const id = 'orch_mermaid_' + Date.now().toString(36) + '_' + mermaidSeq++;
  const r: any = await mermaid.render(id, code);
  return typeof r === 'string' ? r : r?.svg || '';
}

function MermaidDiagram({ code }: { code: string }) {
  const [svg, setSvg] = useState('');
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let alive = true;
    setSvg('');
    setErr('');
    renderMermaid(code)
      .then((out) => {
        if (alive) setSvg(out);
      })
      .catch((e: any) => {
        if (alive) setErr(String(e?.message || e || '渲染失败'));
      });
    return () => {
      alive = false;
    };
  }, [code]);

  if (err) {
    return (
      <div className="orch-diagram-fallback">
        <div className="orch-md-err">Mermaid 渲染失败：{err}</div>
        <CodeCard lang="mermaid" code={code} />
      </div>
    );
  }
  if (!svg) return <div className="orch-img-loading">图表渲染中…</div>;
  return (
    <div className={'orch-diagram-wrap' + (zoom ? ' zoom' : '')}>
      <div
        className="orch-mermaid-svg"
        title="点击放大/还原"
        onClick={() => setZoom((z) => !z)}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <div className="orch-diagram-note">Mermaid · 点击图表放大/还原</div>
    </div>
  );
}

/* --------------------- PlantUML / Graphviz ------------------------ */

function utf8ToBase64Url(bytes: Uint8Array) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function plantUmlUrl(code: string) {
  try {
    return 'https://www.plantuml.com/plantuml/svg/' + plantumlEncoder.encode(code);
  } catch {
    return '';
  }
}

function krokiUrl(type: string, code: string) {
  try {
    const bytes = deflate(new TextEncoder().encode(code));
    return `https://kroki.io/${type}/svg/${utf8ToBase64Url(bytes)}`;
  } catch {
    return '';
  }
}

function RemoteDiagram({ kind, code }: { kind: 'plantuml' | 'graphviz'; code: string }) {
  const [err, setErr] = useState('');
  const url = useMemo(() => (kind === 'plantuml' ? plantUmlUrl(code) : krokiUrl('graphviz', code)), [kind, code]);
  useEffect(() => setErr(''), [url]);
  if (!url || err) {
    return (
      <div className="orch-diagram-fallback">
        {err && <div className="orch-md-err">{err}</div>}
        <CodeCard lang={kind} code={code} />
      </div>
    );
  }
  return (
    <div className="orch-diagram-wrap">
      <img
        className="orch-remote-diagram"
        src={url}
        alt={kind + ' diagram'}
        onError={() =>
          setErr(
            `${kind === 'plantuml' ? 'PlantUML' : 'Graphviz'} 在线渲染失败（可能网络不可用或代码有误），已显示源码。`
          )
        }
      />
      <div className="orch-diagram-note">
        {kind === 'plantuml' ? 'PlantUML · 在线渲染' : 'Graphviz · 在线渲染（Kroki）'}
      </div>
    </div>
  );
}

/* ------------------------ SVG / HTML 预览 ------------------------- */

function SvgPreview({ code }: { code: string }) {
  const [zoom, setZoom] = useState(false);
  const [err, setErr] = useState('');
  const src = useMemo(() => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(code), [code]);
  if (err) {
    return (
      <div className="orch-diagram-fallback">
        <div className="orch-md-err">{err}</div>
        <CodeCard lang="svg" code={code} />
      </div>
    );
  }
  return (
    <div className={'orch-diagram-wrap orch-svg-wrap' + (zoom ? ' zoom' : '')}>
      <img
        className="orch-svg-img"
        src={src}
        alt="SVG 预览"
        title="点击放大/还原"
        onClick={() => setZoom((z) => !z)}
        onError={() => setErr('SVG 解析失败，已显示源码。')}
      />
      <div className="orch-diagram-note">SVG · 点击图片放大/还原</div>
    </div>
  );
}

function HtmlPreview({ code }: { code: string }) {
  return (
    <div className="orch-html-wrap">
      <iframe className="orch-html-frame" title="HTML 预览" sandbox="" srcDoc={code} loading="lazy" />
      <div className="orch-diagram-note">HTML 沙箱预览（脚本已禁用）</div>
    </div>
  );
}

/* --------------------------- Fence -------------------------------- */

const SPECIAL_LANGS = new Set(['mermaid', 'mmd', 'plantuml', 'puml', 'graphviz', 'dot', 'svg', 'html', 'htm']);

function SpecialBody({ lang, code }: { lang: string; code: string }) {
  if (lang === 'mermaid' || lang === 'mmd') return <MermaidDiagram code={code} />;
  if (lang === 'plantuml' || lang === 'puml') return <RemoteDiagram kind="plantuml" code={code} />;
  if (lang === 'graphviz' || lang === 'dot') return <RemoteDiagram kind="graphviz" code={code} />;
  if (lang === 'svg') return <SvgPreview code={code} />;
  if (lang === 'html' || lang === 'htm') return <HtmlPreview code={code} />;
  return <CodeCard lang={lang} code={code} />;
}

function Fence({ lang, code, streaming }: { lang: string; code: string; streaming?: boolean }) {
  const l = String(lang || '').toLowerCase();
  const special = SPECIAL_LANGS.has(l);
  const [showCode, setShowCode] = useState(false);

  if (!special) return <CodeCard lang={l} code={code} />;
  if (streaming) {
    return <CodeCard lang={l} code={code} title={`${l} · 生成中…`} />;
  }
  return (
    <div className="orch-fence orch-fence-special">
      <div className="orch-code-head">
        <span className="orch-code-lang">{l}</span>
        <div className="orch-fence-actions">
          <button type="button" className="orch-code-btn" onClick={() => setShowCode((v) => !v)}>
            {showCode ? '看图' : '看代码'}
          </button>
          <CopyButton text={code} />
        </div>
      </div>
      {showCode ? <CodeCard lang={l} code={code} /> : <SpecialBody lang={l} code={code} />}
    </div>
  );
}

function extractFence(children: any): { lang: string; code: string } {
  const arr = Array.isArray(children) ? children.flat(Infinity).filter(Boolean) : [children];
  const child: any = arr.find((x: any) => x && x.props && typeof x.props === 'object') || arr[0];
  const className = String(child?.props?.className || '');
  const m = /language-([\w-]+)/i.exec(className);
  const raw = child?.props?.children;
  const code = (Array.isArray(raw) ? raw.join('') : String(raw ?? '')).replace(/\n$/, '');
  return { lang: (m?.[1] || '').toLowerCase(), code };
}

/* --------------------------- Markdown ----------------------------- */

function safeUrl(url: string) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^(https?:|mailto:|tel:|cockpit-image:|file:|blob:|data:image\/)/i.test(u)) return u;
  if (u.startsWith('#')) return u;
  if (/^[./~]/.test(u)) return u;
  if (/^[a-zA-Z]:[\\/]/.test(u)) return u;
  return '';
}

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [rehypeKatex];

function RichMarkdown({
  text,
  streaming,
}: {
  text: string;
  streaming?: boolean;
}) {
  const components = useMemo<Components>(() => {
    const mdComponents: Components = {
      pre(props: any) {
        const { lang, code } = extractFence(props.children);
        return <Fence lang={lang} code={code} streaming={streaming} />;
      },
      img(props: any) {
        return <ChatImage src={String(props.src || '')} alt={String(props.alt || '')} caption={String(props.alt || props.title || '')} />;
      },
      a(props: any) {
        const href = String(props.href || '');
        const isLocal = /^(\/|~\/|file:\/\/)/.test(href.trim());
        const openLocal = (e: any) => {
          e.preventDefault();
          e.stopPropagation();
          const open = devdeck()?.fs?.openPath;
          if (!open) {
            console.warn('无法打开本地文件：openPath 不可用', href);
            return;
          }
          open(href)
            .then((r: any) => {
              if (r && r.ok === false) console.warn('打开本地文件失败：' + (r.error || '未知错误'), href);
            })
            .catch((err: any) => console.warn('打开本地文件失败：' + String(err?.message || err), href));
        };
        return (
          <a
            href={props.href}
            target="_blank"
            rel="noreferrer"
            title={props.href}
            onClick={isLocal ? openLocal : undefined}
            onAuxClick={isLocal ? openLocal : undefined}
          >
            {props.children}
          </a>
        );
      },
      table(props: any) {
        return (
          <div className="orch-table-wrap">
            <table>{props.children}</table>
          </div>
        );
      },
      input(props: any) {
        return <input {...props} readOnly tabIndex={-1} />;
      },
    };
    return mdComponents;
  }, [streaming]);

  if (!text) return null;
  if (streaming) {
    // W9-4(M7-b)：流式期不做全量 markdown 解析（O(已生成长度) 的 remark/rehype 每 delta 重跑），结束后再解析一次
    return (
      <div className="orch-md">
        <pre className="orch-md-streaming">{text}</pre>
      </div>
    );
  }
  return (
    <div className="orch-md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins as any}
        rehypePlugins={rehypePlugins as any}
        urlTransform={safeUrl}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}


export default memo(RichMarkdown, (a, b) => a.text === b.text && !!a.streaming === !!b.streaming);
