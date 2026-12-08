import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// the sweep of the reservations the timers of redis missed: it reads them from the database and
// releases each with cartlify.expire_order_reservation. The database is replaced here: the
// integration tests share one database, and a sweep there would release the reservations other
// files keep over on purpose (a late payment, an expired page)
const findMany =
  jest.fn<(args: unknown) => Promise<Array<{ id: number; reservationExpiresAt?: Date }>>>();
const queryRaw =
  jest.fn<(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>>();
const setAdminContext = jest.fn<(db: unknown) => Promise<void>>();
const db = { order: { findMany }, $queryRaw: queryRaw };

jest.unstable_mockModule('@db/client.js', () => ({
  prisma: { $transaction: (fn: (tx: typeof db) => Promise<unknown>) => fn(db) },
  // the helper runs its transaction through tx(), which retries a transient error
  tx: (fn: (tx: typeof db) => Promise<unknown>) => fn(db),
}));
jest.unstable_mockModule('@db/dbContext.service.js', () => ({ setAdminContext }));
jest.unstable_mockModule('@redis/client.js', () => ({
  getRedis: jest.fn(),
  isRedisReady: () => false,
}));
const closePaymentPage = jest.fn<(pageId: string) => Promise<unknown>>();
jest.unstable_mockModule('@providers/payments/index.js', () => ({
  getPaymentProvider: () => ({ closePaymentPage }),
}));
// the lines of the journal of the system the sweep writes (asAutomation gives them their source)
const writeSystemLog = jest.fn<(...args: unknown[]) => Promise<void>>();
const writeSystemFailure = jest.fn<(...args: unknown[]) => Promise<void>>();
jest.unstable_mockModule('@db/systemLog.helper.js', () => ({
  writeSystemLog,
  writeSystemFailure,
}));
// the link of the page the order keeps: the sweep closes a page first (none here: the page itself
// is the integration tests', worker/orderTimeout.test.ts)
const getOrderPaymentPageLink = jest.fn<(orderId: number) => Promise<unknown>>();
jest.unstable_mockModule('@routes/api/orders/services/helpers/orderTimeoutQueue.helper.js', () => ({
  attemptsKeyOf: (key: string) => `${key}:attempts`,
  deleteOrderPaymentPageLink: jest.fn(),
  getOrderPaymentPageLink,
}));
// the step of a paid page the timer shares with the payment webhook: none of this sweep
jest.unstable_mockModule('@routes/api/payments/services/helpers/settlePaidPage.helper.js', () => ({
  settlePaidPage: jest.fn(),
}));

const { processMissedOrderReservationExpiries } =
  await import('@routes/api/orders/services/helpers/orderTimeoutJobs.helper.js');

const NOW = new Date('2026-10-24T12:00:00.000Z');

const workerLog = () => ({
  info: jest.fn<(obj: unknown, msg?: string) => void>(),
  warn: jest.fn<(obj: unknown, msg?: string) => void>(),
  error: jest.fn<(obj: unknown, msg?: string) => void>(),
});

// the order a call of the database function released, and its answer
const releasing = (answers: Record<number, boolean | Error>) =>
  queryRaw.mockImplementation(async (_strings, orderId) => {
    const answer = answers[orderId as number];
    if (answer instanceof Error) throw answer;
    return [{ expired: answer }];
  });

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  findMany.mockReset();
  queryRaw.mockReset();
  setAdminContext.mockReset().mockResolvedValue(undefined);
  getOrderPaymentPageLink.mockReset().mockResolvedValue(null);
  closePaymentPage.mockReset();
  writeSystemLog.mockReset().mockResolvedValue(undefined);
  writeSystemFailure.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('processMissedOrderReservationExpiries', () => {
  it('reads the confirmed waiting orders whose reservation ended over 5 minutes ago, the oldest first', async () => {
    findMany.mockResolvedValue([]);

    await processMissedOrderReservationExpiries(workerLog(), 25);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        confirmed: true,
        status: 'waiting',
        reservationExpiresAt: { lt: new Date(NOW.getTime() - 300_000) },
      },
      select: { id: true, reservationExpiresAt: true },
      orderBy: { reservationExpiresAt: 'asc' },
      take: 25,
    });
  });

  it('releases each and counts the ones the database released', async () => {
    findMany.mockResolvedValue([{ id: 11 }, { id: 12 }, { id: 13 }]);
    // 12 changed meanwhile: paid, or released by its timer
    releasing({ 11: true, 12: false, 13: true });
    const log = workerLog();

    expect(await processMissedOrderReservationExpiries(log, 100)).toBe(2);

    expect(queryRaw.mock.calls.map((call) => call[1])).toEqual([11, 12, 13]);
    expect(log.error).not.toHaveBeenCalled();
  });

  // the database functions of the reservations take the system only
  it('reads and releases as the system', async () => {
    findMany.mockResolvedValue([{ id: 21 }, { id: 22 }]);
    releasing({ 21: true, 22: true });

    await processMissedOrderReservationExpiries(workerLog(), 100);

    expect(setAdminContext).toHaveBeenCalledTimes(3);
  });

  it('goes on after an order that fails, with an error of its own in the log', async () => {
    findMany.mockResolvedValue([{ id: 31 }, { id: 32 }, { id: 33 }]);
    releasing({
      31: true,
      32: Object.assign(new Error('lock timeout'), { code: 'P2010' }),
      33: true,
    });
    const log = workerLog();

    expect(await processMissedOrderReservationExpiries(log, 100)).toBe(2);

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 32 }),
      'missed order reservation expiry failed',
    );
  });

  // the log gets the kind and the code of a failure, not its text: an error of a connection quotes
  // the address of the database
  it('writes no text of the failure to the log', async () => {
    findMany.mockResolvedValue([{ id: 41 }]);
    releasing({ 41: new Error('connect ECONNREFUSED 10.0.0.5:5432') });
    const log = workerLog();

    await processMissedOrderReservationExpiries(log, 100);

    expect(JSON.stringify(log.error.mock.calls)).not.toContain('10.0.0.5');
  });

  it('looks for the page of each order before it releases it', async () => {
    findMany.mockResolvedValue([{ id: 51 }, { id: 52 }]);
    releasing({ 51: true, 52: true });

    await processMissedOrderReservationExpiries(workerLog(), 100);

    expect(getOrderPaymentPageLink.mock.calls.map((call) => call[0])).toEqual([51, 52]);
  });

  // the provider cannot close the page (it answers with an error each time): a reservation that
  // ended long ago is released the way its timer releases it, so the units do not stay held for
  // ever, and the journal of the system says the page was not closed (the alert automation_failed);
  // a payment that still comes is one the order can no longer take (pay_order)
  it('releases a reservation over for half an hour whose page cannot be closed, and writes the failure', async () => {
    const expiredAt = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
    findMany.mockResolvedValue([
      { id: 61, reservationExpiresAt: expiredAt(31) },
      { id: 62, reservationExpiresAt: expiredAt(10) },
    ]);
    getOrderPaymentPageLink.mockResolvedValue({ provider: 'stripe', pageId: 'cs_test_kept' });
    closePaymentPage.mockRejectedValue(
      Object.assign(new Error('provider unavailable'), {
        errorCode: 'PAYMENT_PROVIDER_UNAVAILABLE',
      }),
    );
    releasing({ 61: true, 62: true });
    const log = workerLog();

    expect(await processMissedOrderReservationExpiries(log, 100)).toBe(1);

    // the younger one waits for the provider, its page is tried again on the next run
    expect(queryRaw.mock.calls.map((call) => call[1])).toEqual([61]);
    expect(writeSystemFailure).toHaveBeenCalledTimes(1);
    expect(writeSystemFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'order',
        entityId: 61,
        event: 'worker.failed',
        changes: [{ field: 'job', old: null, new: 'payment page close' }],
      }),
      expect.any(String),
    );
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: 62 }),
      'missed order reservation expiry failed',
    );
  });

  it('releases nothing when nothing is overdue', async () => {
    findMany.mockResolvedValue([]);

    expect(await processMissedOrderReservationExpiries(workerLog(), 100)).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
