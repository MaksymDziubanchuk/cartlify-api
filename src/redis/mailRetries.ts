import { createHash } from 'node:crypto';

import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';

// The mails about money that did not go (decision 8 of the check of the logic): a mail that fails is
// queued here with what it needs to be built again (its kind and its arguments), and the worker of
// the money tries it again later, the wait growing with each try. The same mail queued twice is one
// entry; after MAX_TRIES the mail is given up: the caller says so in the system log and only then
// takes it off the queue (services/email/mailDuty.ts). The state of the money itself is in the
// database: the mail only tells it. The mails of the statements the law asks for go the same way.
// A mail may carry the address and the name of a person: they stay as long as its tries (about a
// week, the count of the tries keeps the term too) and go with the account that is deleted
// (forgetMailsOfAccount)

// about a week of tries: nine while the wait doubles (eight and a half hours), then one every six
// hours
export const MAX_TRIES = 36;

// the wait before a try: a minute, then doubled each try, at most six hours
export const retryDelayMs = (tries: number): number =>
  Math.min(60_000 * 2 ** Math.max(0, tries - 1), 6 * 60 * 60 * 1000);

export type MailRetry = { kind: string; args: unknown[] };

const memberOf = (retry: MailRetry): string => JSON.stringify([retry.kind, retry.args]);

// the key of the count of the tries of a mail: a hash of it, so the key names no person
const triesKeyOf = (member: string): string =>
  redisKeys.mailRetryTriesPrefix + createHash('sha256').update(member).digest('hex');

// the count lives a day longer than the tries take
const TRIES_KEPT_MS = 8 * 24 * 60 * 60 * 1000;

export type MailQueued = 'queued' | 'given_up' | 'no_redis';

// a mail that did not go: queued for another try, given up (too many tries: it waits for the next
// run until forgotten, so a line of the system log not written is written then), or not queued
// because Redis is not there
export async function queueMailRetry(retry: MailRetry, now = Date.now()): Promise<MailQueued> {
  if (!isRedisReady()) return 'no_redis';
  const redis = await getRedis();
  const member = memberOf(retry);
  const key = triesKeyOf(member);
  const tries = await redis.incr(key);
  await redis.pExpire(key, TRIES_KEPT_MS);
  await redis.zAdd(redisKeys.mailRetries, {
    score: now + retryDelayMs(Math.min(tries, MAX_TRIES)),
    value: member,
  });
  return tries > MAX_TRIES ? 'given_up' : 'queued';
}

// how long a mail taken for its try stays away from the others: a server that stopped before it
// sent it leaves it to the run after this time
export const TAKEN_FOR_MS = 10 * 60_000;

// takes a mail whose time came: its time moves on by TAKEN_FOR_MS, only when it still is due (the
// script makes the check and the move one step, so two servers never take one)
const TAKE_LUA = `
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if score and tonumber(score) <= tonumber(ARGV[2]) then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[1])
  return 1
end
return 0`;

// a mail taken for its try, with the time it waits until
export type TakenMailRetry = MailRetry & { takenUntil: number };

// the mails whose time to try again came. A mail stays on the queue until it went (forgetMailRetry)
// or its sender queued it again with one try more: taken, it only waits TAKEN_FOR_MS, so a server
// that stops between taking it and sending it loses nothing
export async function takeDueMailRetries(
  limit: number,
  now = Date.now(),
): Promise<TakenMailRetry[]> {
  if (!isRedisReady()) return [];
  const redis = await getRedis();
  const due = await redis.zRangeByScore(redisKeys.mailRetries, 0, now, {
    LIMIT: { offset: 0, count: limit },
  });
  const taken: TakenMailRetry[] = [];
  for (const member of due) {
    const took = await redis.sendCommand([
      'EVAL',
      TAKE_LUA,
      '1',
      redisKeys.mailRetries,
      member,
      String(now),
      String(now + TAKEN_FOR_MS),
    ]);
    if (Number(took) !== 1) continue;
    const [kind, args] = JSON.parse(member) as [string, unknown[]];
    taken.push({ kind, args, takenUntil: now + TAKEN_FOR_MS });
  }
  return taken;
}

// a mail owed held in the queue while it goes, from before its first try (fable-recheck4, 12): a
// process that stops between the commit of what the mail tells and its send leaves it here, and the
// worker sends it after TAKEN_FOR_MS. Its tries do not count. The score it holds at, or null when it
// stands in the queue already (the worker took it for its try) or Redis is not there
export async function holdMailRetry(retry: MailRetry, now = Date.now()): Promise<number | null> {
  if (!isRedisReady()) return null;
  const score = now + TAKEN_FOR_MS;
  const added = await (
    await getRedis()
  ).zAdd(redisKeys.mailRetries, { score, value: memberOf(retry) }, { condition: 'NX' });
  return Number(added) === 1 ? score : null;
}

// the hold of a mail ends: it leaves the queue, unless its sender queued it again meanwhile (a
// failed try, its time moved)
export async function releaseMailHold(retry: MailRetry, score: number): Promise<void> {
  if (!isRedisReady()) return;
  const now = await (await getRedis()).zScore(redisKeys.mailRetries, memberOf(retry));
  if (now === score) await forgetMailRetry(retry);
}

// whether the sender of a mail taken queued it again (its time is not the one it was taken until)
export async function queuedAgain(retry: TakenMailRetry): Promise<boolean> {
  if (!isRedisReady()) return false;
  const score = await (await getRedis()).zScore(redisKeys.mailRetries, memberOf(retry));
  return score !== null && score !== retry.takenUntil;
}

// the mail went (or no sender knows it, or it is given up and told): it leaves the queue and its
// tries are forgotten
export async function forgetMailRetry(retry: MailRetry): Promise<void> {
  if (!isRedisReady()) return;
  const redis = await getRedis();
  const member = memberOf(retry);
  await redis.zRem(redisKeys.mailRetries, member);
  await redis.del(triesKeyOf(member));
}

// the kinds of mails to a person by the account (the account in the arguments): they go with the
// account that is deleted, all but the mail that tells the person it is deleted. The mails of a
// statement go on to its contact, the receipt of an order is not sent to a deleted account
const OF_ACCOUNT: Record<string, (args: unknown[]) => number | null> = {
  'user.blocked': (args) => Number(args[0]),
  'user.email_changed': (args) => Number(args[0]),
  'user.password_changed': (args) => Number((args[0] as { userId?: unknown })?.userId),
  'user.two_factor': (args) => Number((args[0] as { userId?: unknown })?.userId),
  'payment.refunded': (args) => Number((args[0] as { userId?: unknown })?.userId),
  'payment.refund_failed': (args) => Number((args[0] as { userId?: unknown })?.userId),
  'payment.compensation': (args) => Number((args[0] as { userId?: unknown })?.userId),
  'payment.refund_outside': (args) => Number((args[0] as { userId?: unknown })?.userId),
};

// the queued mails of an account that is deleted leave the queue (decision 3 of the fourth check)
export async function forgetMailsOfAccount(userId: number): Promise<void> {
  if (!isRedisReady()) return;
  const redis = await getRedis();
  for (const member of await redis.zRange(redisKeys.mailRetries, 0, -1)) {
    const [kind, args] = JSON.parse(member) as [string, unknown[]];
    if (OF_ACCOUNT[kind]?.(args) === userId) await forgetMailRetry({ kind, args });
  }
}
