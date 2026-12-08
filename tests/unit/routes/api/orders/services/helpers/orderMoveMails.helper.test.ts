import { afterEach, describe, expect, it, jest } from '@jest/globals';

// The worker of the money sends the mails of the moves of the orders no request sent, a few orders a
// run: a run goes on after the order the run before ended with (runCursor.ts), so an order whose
// mails cannot be taken keeps no other from its turn

type Raw = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

const queries: { sql: string; values: unknown[] }[] = [];
let owed: number[] = [];
const failing = new Set<number>();

const queryRaw = jest.fn<Raw>(async (strings, ...values) => {
  const sql = strings.join('?');
  queries.push({ sql, values });
  if (sql.includes('limit')) return owed.map((id) => ({ id }));
  const orderId = values[0] as number;
  if (failing.has(orderId)) throw new Error('could not serialize access');
  return [{ mails: ['shipped'] }];
});

jest.unstable_mockModule('@db/client.js', () => ({
  tx: async <T>(work: (db: unknown) => Promise<T>) => work({ $queryRaw: queryRaw }),
}));
jest.unstable_mockModule('@db/dbContext.service.js', () => ({
  setAdminContext: async () => undefined,
}));

let cursor = 0;
const written: number[] = [];
jest.unstable_mockModule('@redis/runCursor.js', () => ({
  readRunCursor: async () => cursor,
  writeRunCursor: async (_key: string, id: number) => {
    written.push(id);
  },
}));

const statusMail = jest.fn<(orderId: number, status: string) => Promise<void>>(async () => {});
jest.unstable_mockModule(
  '../../../../../../../src/routes/api/orders/services/helpers/sendOrderStatusEmail.helper.js',
  () => ({ sendOrderStatusEmail: statusMail }),
);
jest.unstable_mockModule(
  '../../../../../../../src/routes/api/orders/services/helpers/sendOrderNoticeEmail.helper.js',
  () => ({ sendOrderNoticeEmail: jest.fn(async () => {}) }),
);

const { sendOwedMoveMails } =
  await import('../../../../../../../src/routes/api/orders/services/helpers/orderMoveMails.helper.js');

const log = () => ({
  warn: jest.fn<(obj: unknown, msg?: string) => void>(),
  error: jest.fn<(obj: unknown, msg?: string) => void>(),
});

describe('the mails of the moves of the orders the worker sends', () => {
  afterEach(() => {
    queries.length = 0;
    written.length = 0;
    failing.clear();
    statusMail.mockClear();
  });

  it('goes on after the order the run before ended with, and keeps where it ended', async () => {
    cursor = 7;
    owed = [8, 9, 3];

    await sendOwedMoveMails(log());

    const select = queries.find((query) => query.sql.includes('limit'))!;
    expect(select.sql).toContain('order by id <= ?::int, id');
    expect(select.values[0]).toBe(7);
    expect(written).toEqual([3]);
  });

  it('sends the mails of the other orders when the mails of one cannot be taken', async () => {
    cursor = 0;
    owed = [4, 5];
    failing.add(4);
    const logger = log();

    expect(await sendOwedMoveMails(logger)).toBe(1);
    expect(statusMail).toHaveBeenCalledTimes(1);
    expect(statusMail.mock.calls[0]![0]).toBe(5);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(written).toEqual([5]);
  });
});
