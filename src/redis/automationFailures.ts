import { randomUUID } from 'node:crypto';

import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';

// The failures of the automation (a run of a task or a worker, a webhook) by their time, for the
// alert automation_failed: the journal of the system keeps the lines, the alert counts them here (a
// journal is no state). A month of them is kept, the longest window of the alert
const KEPT_MS = 31 * 24 * 60 * 60 * 1000;

// the failures of this server that came while Redis was not there (a mail the law asks for that
// could not be queued for another try is one of them): counted as soon as Redis is back, at their
// own time. At most so many, the newest
const WAITING_MAX = 10_000;
let waiting: { at: number; event: string }[] = [];

const entryOf = (at: number, event: string) => ({
  score: at,
  value: `${at}:${event}:${randomUUID()}`,
});

// the failures that waited for Redis, written now that it is there
async function writeWaiting(): Promise<void> {
  if (!waiting.length || !isRedisReady()) return;
  const redis = await getRedis();
  const now = Date.now();
  const taken = waiting;
  waiting = [];
  for (const [index, one] of taken.entries()) {
    if (one.at <= now - KEPT_MS) continue;
    try {
      await redis.zAdd(redisKeys.automationFailures, entryOf(one.at, one.event));
    } catch (err) {
      // Redis went again: what it did not take waits again
      waiting = [...taken.slice(index), ...waiting].slice(-WAITING_MAX);
      throw err;
    }
  }
}

// the failures that wait for Redis on this server written now, for a run of a task that ends (its
// process goes with what waits): whether nothing waits any more
export async function flushAutomationFailures(): Promise<boolean> {
  await writeWaiting().catch(() => undefined);
  return waiting.length === 0;
}

// a failure now; while Redis is down it waits on this server, the line of the journal stays
export async function recordAutomationFailure(event: string): Promise<void> {
  const now = Date.now();
  if (!isRedisReady()) {
    waiting.push({ at: now, event });
    if (waiting.length > WAITING_MAX) waiting = waiting.slice(-WAITING_MAX);
    return;
  }
  try {
    await writeWaiting();
    await (await getRedis()).zAdd(redisKeys.automationFailures, entryOf(now, event));
  } catch {
    // Redis went again: this failure waits with the others, the line of the journal tells it
    waiting.push({ at: now, event });
    if (waiting.length > WAITING_MAX) waiting = waiting.slice(-WAITING_MAX);
    return;
  }
  await (
    await getRedis()
  )
    .zRemRangeByScore(redisKeys.automationFailures, 0, now - KEPT_MS)
    .catch(() => undefined);
}

// how many failures came in the last hours given (the ones that waited for Redis on this server
// written first)
export async function automationFailuresWithin(hours: number, now = Date.now()): Promise<number> {
  if (!isRedisReady()) return 0;
  await writeWaiting().catch(() => undefined);
  return (await getRedis()).zCount(redisKeys.automationFailures, now - hours * 3_600_000, '+inf');
}
