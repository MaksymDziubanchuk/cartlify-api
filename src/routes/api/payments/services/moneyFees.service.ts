import type { FastifyBaseLogger } from 'fastify';

import env from '@config/env.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { failureOf } from '@helpers/failureOf.js';
import { getPaymentProvider } from '@providers/payments/index.js';
import { getRedis, isRedisReady } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';

import type { PaymentProviderName } from '@providers/payments/types.js';

type FeeLog = Pick<FastifyBaseLogger, 'warn' | 'error'>;

// the lines whose fee is asked: written more than a minute ago (the provider settles a charge a
// moment after it), at most a month ago (an older one the provider never settled is left alone)
const SETTLE_AFTER_MS = 60_000;
const GIVE_UP_AFTER_MS = 31 * 24 * 60 * 60 * 1000;
const BATCH = 20;
// the lines a run reads at most, a batch after another by their ids, going on after the line the
// last run ended with and round to the oldest again: lines whose fee never comes (the provider has
// no move on the balance for them) never keep the newer ones waiting, however many they are
const PER_RUN = 100;

// The fees of the provider of the payments (decision 9 of the check of the logic): the worker of the
// money asks the provider for the fee of each payment, refund or move of a dispute whose lines have
// none yet and writes it into them (record_money_fee shares it among the lines of the move by their
// sums), in the money of the shop. A fee in
// another currency is kept as it came with its code, logged as an error and counted by the alert
// payment_fees_foreign: never a silent 0 in the reports. Answers how many fees it wrote
export async function followMoneyFees(
  log: FeeLog,
  now = new Date(),
  { perRun = PER_RUN }: { perRun?: number } = {},
): Promise<number> {
  const start = await feeCursor();
  let written = 0;
  let after = start;
  // the lines up to the start, read once the newest are read
  let upTo: number | null = null;
  let last: number | null = null;
  for (let read = 0; read < perRun;) {
    const take = Math.min(BATCH, perRun - read);
    const lines = await feeLinesAfter(after, upTo, take, now);
    read += lines.length;
    if (lines.length) {
      after = lines.at(-1)!.id;
      last = after;
      written += await writeFees(lines, log);
    }
    if (lines.length < take) {
      if (upTo !== null || start === 0) break;
      upTo = start;
      after = 0;
    }
  }
  if (last !== null) await setFeeCursor(last);
  return written;
}

// the line the last run ended with (0 without Redis: the run starts from the oldest)
async function feeCursor(): Promise<number> {
  if (!isRedisReady()) return 0;
  const id = Number(await (await getRedis()).get(redisKeys.moneyFeeCursor));
  return Number.isSafeInteger(id) && id > 0 ? id : 0;
}

async function setFeeCursor(id: number): Promise<void> {
  if (!isRedisReady()) return;
  await (await getRedis()).set(redisKeys.moneyFeeCursor, String(id));
}

// the lines whose fee is due, after the id given (and up to the one given, when it is)
function feeLinesAfter(after: number, upTo: number | null, take: number, now: Date) {
  return tx(async (db) => {
    await setAdminContext(db);
    return db.moneyLog.findMany({
      where: {
        id: upTo === null ? { gt: after } : { gt: after, lte: upTo },
        fee: null,
        provider: { not: null },
        event: {
          in: [
            'money.payment',
            'money.late_payment',
            'money.refund',
            'money.dispute_withdrawn',
            'money.dispute_reinstated',
          ],
        },
        createdAt: {
          lt: new Date(now.getTime() - SETTLE_AFTER_MS),
          gt: new Date(now.getTime() - GIVE_UP_AFTER_MS),
        },
        // a refund counts once it is sent (a refund on its way has no move on the balance yet), a
        // move of a dispute by the id of its move on the balance
        AND: [
          { OR: [{ event: { not: 'money.refund' } }, { state: 'sent' }] },
          {
            OR: [
              { event: { notIn: ['money.dispute_withdrawn', 'money.dispute_reinstated'] } },
              { balanceTxId: { not: null } },
            ],
          },
        ],
      },
      orderBy: { id: 'asc' },
      take,
      select: {
        id: true,
        event: true,
        provider: true,
        paymentId: true,
        refundId: true,
        balanceTxId: true,
      },
    });
  });
}

type FeeLine = Awaited<ReturnType<typeof feeLinesAfter>>[number];

// the move on the balance of the provider a line is of: a payment (the goods and the delivery are
// two lines of it), a refund of the provider (the parts of a transfer), a move of a dispute. One fee
// is of the move, record_money_fee shares it among its lines (db/05)
const moveOf = (line: FeeLine): string => {
  const key =
    line.event === 'money.payment' || line.event === 'money.late_payment'
      ? line.paymentId
      : line.event === 'money.refund'
        ? line.refundId
        : line.balanceTxId;
  return key ? `${line.event}:${key}` : `line:${line.id}`;
};

// the fee of each move, written when the provider settled it, once a run whatever the number of its
// lines; how many were written
async function writeFees(lines: FeeLine[], log: FeeLog): Promise<number> {
  let written = 0;
  const asked = new Set<string>();
  for (const line of lines) {
    const move = moveOf(line);
    if (asked.has(move)) continue;
    asked.add(move);
    try {
      const fee = await getPaymentProvider(line.provider as PaymentProviderName).feeOf(line);
      if (!fee) continue;
      const foreign = fee.currency.toLowerCase() !== env.SHOP_CURRENCY.toLowerCase();
      const recorded = await tx(async (db) => {
        await setAdminContext(db);
        const [row] = await db.$queryRaw<{ recorded: boolean }[]>`
          select cartlify.record_money_fee(
            ${line.id}::int, ${fee.fee}::numeric, ${foreign ? fee.currency : null}::text
          ) as recorded
        `;
        return row?.recorded === true;
      });
      if (!recorded) continue;
      written += 1;
      if (foreign) {
        log.error(
          { moneyLogId: line.id, currency: fee.currency },
          'a fee of the provider came in another currency than the money of the shop',
        );
      }
    } catch (err) {
      // the provider out of reach: the next run asks again
      log.warn({ ...failureOf(err), moneyLogId: line.id }, 'the fee of a line was not written');
    }
  }
  return written;
}
