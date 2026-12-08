import { getRedis, isRedisReady } from '@redis/client.js';

// Where a run of a worker that takes a few rows a time ended: the next run goes on after it and
// round to the first rows after the last, so the rows a run could do nothing with (their step fails
// each time, they were done today already) never keep the others from their turn. The queries order
// by `id <= cursor, id`. Without Redis the cursor is 0: the run starts from the oldest

export async function readRunCursor(key: string): Promise<number> {
  if (!isRedisReady()) return 0;
  const id = Number(await (await getRedis()).get(key));
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

export async function writeRunCursor(key: string, id: number): Promise<void> {
  if (!isRedisReady()) return;
  await (await getRedis()).set(key, String(id));
}
