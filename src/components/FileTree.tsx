import { useEffect, useState } from 'react';
import type { MouseEvent } from 'react';

const api = () => window.devdeck;

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
}

interface CtxTarget {
  path: string;
  isDir: boolean;
  isRoot: boolean;
}

interface Props {
  roots: string[];
  projectMap: Record<string, { type: string }>;
  branches?: Record<string, string | null>;
  selected: string | null;
  version: number;
  onSelect: (dir: string) => void;
  onOpenFile?: (path: string) => void;
  onSwitchBranch?: (dir: string) => void;
  onRefresh?: (dir?: string) => void | Promise<void>;
  onContextMenu: (e: MouseEvent, target: CtxTarget) => void;
}

export default function FileTree({ roots, projectMap, branches, selected, version, onSelect, onOpenFile, onSwitchBranch, onRefresh, onContextMenu }: Props) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [cache, setCache] = useState<Record<string, FsEntry[]>>({});
  const [selPath, setSelPath] = useState<string | null>(null);
  const [busyDir, setBusyDir] = useState<string | null>(null);

  const refreshRoot = async (dir: string) => {
    setBusyDir(dir);
    try {
      await onRefresh?.(dir);
    } finally {
      setTimeout(() => setBusyDir((d) => (d === dir ? null : d)), 400);
    }
  };

  const load = async (dir: string) => {
    const entries = await api().fs.list(dir);
    setCache((c) => ({ ...c, [dir]: entries }));
  };

  // 版本变化时刷新已展开目录
  useEffect(() => {
    (async () => {
      const dirs = [ ...roots, ...expanded ];
      const next: Record<string, FsEntry[]> = {};
      for (const d of dirs) {
        try {
          next[d] = await api().fs.list(d);
        } catch {
          /* 忽略已删除目录 */
        }
      }
      setCache(next);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, roots.length]);

  const toggle = async (dir: string) => {
    const next = new Set(expanded);
    if (next.has(dir)) {
      next.delete(dir);
    } else {
      next.add(dir);
      if (!cache[dir]) await load(dir);
    }
    setExpanded(next);
  };

  const renderDir = (dir: string, depth: number, isRoot: boolean) => {
    const isOpen = expanded.has(dir) || isRoot;
    const entries = isRoot ? cache[dir] : cache[dir];
    return (
      <div key={dir}>
        <div
          className={'tree-node' + ((selPath ?? selected) === dir ? ' active' : '')}
          style={{ paddingLeft: 8 + depth * 14 }}
          title={dir}
          onClick={() => {
            setSelPath(dir);
            onSelect(dir);
          }}
          onDoubleClick={() => toggle(dir)}
          onContextMenu={(e) => onContextMenu(e, { path: dir, isDir: true, isRoot })}
        >
          <span
            className="tree-caret"
            onClick={(e) => {
              e.stopPropagation();
              toggle(dir);
            }}
          >
            {isOpen ? '▾' : '▸'}
          </span>
          <span className="tree-ico">📁</span>
          <span className="tree-label">{dir.replace(/^.*\//, '')}</span>
          {projectMap[dir] && branches?.[dir] && (
            <span
              className="badge branch clickable"
              title={'切换分支（当前 ' + branches[dir] + '）'}
              onClick={(e) => {
                e.stopPropagation();
                onSwitchBranch?.(dir);
              }}
            >
              ⎇ {branches[dir]}
            </span>
          )}
          {projectMap[dir] && (
            <span className={'badge ' + (projectMap[dir].type === 'fullstack' ? 'fs' : projectMap[dir].type === 'backend' ? 'be' : projectMap[dir].type === 'script' ? 'sc' : 'fe')}>
              {projectMap[dir].type === 'fullstack' ? '全栈' : projectMap[dir].type === 'backend' ? '后端' : projectMap[dir].type === 'script' ? '脚本' : '前端'}
            </span>
          )}
          {isRoot && (
            <span
              className={'tree-refresh' + (busyDir === dir ? ' busy' : '')}
              title="刷新此工作区"
              onClick={(e) => {
                e.stopPropagation();
                refreshRoot(dir);
              }}
            >
              {busyDir === dir ? '…' : '⟳'}
            </span>
          )}
        </div>
        {isOpen &&
          (entries || []).map((ent) =>
            ent.isDir ? (
              renderDir(ent.path, depth + 1, false)
            ) : (
              <div
                key={ent.path}
                className={'tree-node file' + (selPath === ent.path ? ' active' : '')}
                style={{ paddingLeft: 8 + (depth + 1) * 14 }}
                title={ent.path}
                onClick={() => {
                  setSelPath(ent.path);
                  onOpenFile?.(ent.path);
                }}
                onContextMenu={(e) => onContextMenu(e, { path: ent.path, isDir: false, isRoot: false })}
              >
                <span className="tree-caret" />
                <span className="tree-ico">📄</span>
                <span className="tree-label">{ent.name}</span>
              </div>
            ),
          )}
      </div>
    );
  };

  return (
    <div className="filetree">
      {roots.map((r) => renderDir(r, 0, true))}
      {roots.length === 0 && <div className="muted" style={{ padding: 12 }}>点击「+ 工作区」添加目录，或在空白处右键「从远程拉取工程」</div>}
    </div>
  );
}
