import type { UsageInfo } from '../usage';

export interface Run {
  id: string;
  title: string;
  project: string;
  tool: string;
  status: string;
  sessionId: string | null;
  pid: number | null;
  startedAt: number;
  endedAt: number | null;
  result: string;
  error: string;
  source?: any;
  parentId?: string | null;
  rootId?: string;
  conductorId?: string;
  depth?: number;
  callbackTargets?: string[];
  callbacks?: { id: string; from: string; target?: string; kind?: string; text: string; ts?: number; woken?: boolean; wakeRunId?: string | null; notifyOnly?: boolean; error?: string }[];
  notifyCallbacks?: { id: string; from: string; target?: string; kind?: string; text: string; ts?: number; note?: string }[];
  prompt?: string;
  usage?: UsageInfo | null;
}

export function conductorStats(runs: Run[], c: any) {
  const cid = c.id;
  const cRuns = runs.filter((r) => (r.conductorId || 'conductor') === cid);
  const cRunning = cRuns.filter((r) => r.status === 'running').length;
  const lastRunTs = cRuns.reduce((m, r) => Math.max(m, r.endedAt || r.startedAt || 0), 0);
  const lastActive = Math.max(lastRunTs, c.updatedAt || 0, c.createdAt || 0);
  return { cRuns, cRunning, lastRunTs, lastActive };
}

export const statusDotClass = (s: string) =>
  'dot ' + (s === 'running' ? 'run' : s === 'error' ? 'err' : 'stop');
