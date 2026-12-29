type RunLike = {
  conductorId?: string;
  status?: string;
  startedAt?: number;
  endedAt?: number | null;
};

export function conductorStats(runs: RunLike[], c: any) {
  const cid = c.id;
  const cRuns = runs.filter((r) => (r.conductorId || 'conductor') === cid);
  const cRunning = cRuns.filter((r) => r.status === 'running').length;
  const lastRunTs = cRuns.reduce((m, r) => Math.max(m, r.endedAt || r.startedAt || 0), 0);
  const lastActive = Math.max(lastRunTs, c.updatedAt || 0, c.createdAt || 0);
  return { cRuns, cRunning, lastRunTs, lastActive };
}

export const statusDotClass = (s: string) =>
  'dot ' + (s === 'running' ? 'run' : s === 'error' ? 'err' : 'stop');
