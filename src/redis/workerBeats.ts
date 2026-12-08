import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';

// The workers of the process of the server, each marking in Redis when its run last ended: the
// alert worker_stalled reads the marks of every server, not the memory of the one that answers. A
// mark stays until the next run replaces it: a worker dead for a month is as stalled as on its first
// day. A worker the server no longer runs (the receipts, once no provider makes them) has its mark
// taken away at the start (clearWorkerBeat)
export const WORKER_NAMES = [
  'order_timeout',
  'money_refund',
  'parcel_void',
  'receipts',
  'chat_auto_close',
] as const;
export type WorkerName = (typeof WORKER_NAMES)[number];

export const workerBeatKey = (name: WorkerName) => `${redisKeys.workerBeatPrefix}${name}`;

// the workers this process started, and when: one of them with no mark at all (it never ended a
// run, or Redis lost its data) is stalled once it has been silent since its start for as long
const started = new Map<WorkerName, number>();

export function markWorkerStarted(name: WorkerName, at = Date.now()): void {
  if (!started.has(name)) started.set(name, at);
}

export function markWorkerStopped(name: WorkerName): void {
  started.delete(name);
}

// a run of the worker ended: its mark is now. Redis down marks nothing, the run is not stopped by it
export async function markWorkerBeat(name: WorkerName): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await (await getRedis()).set(workerBeatKey(name), String(Date.now()));
  } catch {
    // the alert sees an old mark, or none: the worker is named stalled until a run marks again
  }
}

// the server does not run the worker: its old mark would name it stalled for ever
export async function clearWorkerBeat(name: WorkerName): Promise<void> {
  if (!isRedisReady()) return;
  try {
    await (await getRedis()).del(workerBeatKey(name));
  } catch {
    // the mark stays until the next start
  }
}

// the workers silent for longer than the seconds given: the mark of the last run is older, or there
// is no mark and this server started the worker longer ago. A worker with no mark that this server
// did not start tells nothing (another server may run it, or none does)
export async function stalledWorkers(seconds: number, now = Date.now()): Promise<WorkerName[]> {
  if (!isRedisReady()) return [];
  const redis = await getRedis();
  const stalled: WorkerName[] = [];
  for (const name of WORKER_NAMES) {
    const at = Number(await redis.get(workerBeatKey(name)));
    const since = Number.isFinite(at) && at > 0 ? at : started.get(name);
    if (since !== undefined && now - since > seconds * 1000) stalled.push(name);
  }
  return stalled;
}
