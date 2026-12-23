import { useEffect, useRef, useState } from 'react';
import monaco from '../monaco';
import { langOf } from '../langOf';

const api = () => window.devdeck;

interface Props {
  path: string;
  reloadToken?: number;
}

/** 文件内容页签：只读展示选中文件的文本内容（Monaco） */
export default function FileViewer({ path, reloadToken }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!hostRef.current) return;
    const ed = monaco.editor.create(hostRef.current, {
      theme: 'vs-dark',
      readOnly: true,
      automaticLayout: true,
      fontSize: 12.5,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      wordWrap: 'off',
      tabSize: 2,
    });
    editorRef.current = ed;
    return () => {
      ed.dispose();
      editorRef.current = null;
      modelRef.current?.dispose();
      modelRef.current = null;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api()
      .fs.readText(path)
      .then((r: any) => {
        if (!alive) return;
        if (!r?.ok) {
          editorRef.current?.setModel(null);
          modelRef.current?.dispose();
          modelRef.current = null;
          setError(r?.error || '读取失败');
          return;
        }
        const model = monaco.editor.createModel(String(r.content ?? ''), langOf(path));
        editorRef.current?.setModel(model);
        modelRef.current?.dispose();
        modelRef.current = model;
      })
      .catch((e: any) => {
        if (alive) setError(e?.message || String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [path, reloadToken]);

  return (
    <div className="file-viewer">
      <div className="file-viewer-host" ref={hostRef} />
      {loading && <div className="file-viewer-overlay">加载中…</div>}
      {error && <div className="file-viewer-overlay error">{error}</div>}
    </div>
  );
}
