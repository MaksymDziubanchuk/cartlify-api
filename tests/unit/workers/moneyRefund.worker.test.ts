import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// the steps of a run are replaced, the worker itself is real. A step that fails must not stop the
// steps after it (the mails of the alerts are the last one, and they tell that a step fails); each
// failure is a line of the system log that names its step. The steps themselves are checked in the
// integration tests
type Step = jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const step = (value: unknown): Step =>
  jest.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve(value));

const settle = step(0);
const disputes = step(0);
const statements = step(0);
const reviews = step(0);
const paidMails = step(0);
const moneyMails = step(0);
const pickups = step({ reminded: 0, refused: 0 });
const fees = step(0);
const moveMails = step(0);
const alerts = step(0);
const beat = step(undefined);

const at = '../../../src/routes/api';
jest.unstable_mockModule(`${at}/payments/services/settleRefundsInTransit.service.js`, () => ({
  settleRefundsInTransit: settle,
}));
jest.unstable_mockModule(`${at}/payments/services/followDisputes.service.js`, () => ({
  followDisputes: disputes,
}));
jest.unstable_mockModule(
  `${at}/payments/services/helpers/statementsByThemselves.helper.js`,
  () => ({
    sendStatementsNotStarted: statements,
  }),
);
jest.unstable_mockModule('@routes/api/payments/services/paymentChecks.service.js', () => ({
  followPaymentReviews: reviews,
}));
jest.unstable_mockModule(
  '@routes/api/payments/services/helpers/sendOrderPaidEmail.helper.js',
  () => ({ resendOrderPaidMails: paidMails }),
);
jest.unstable_mockModule(
  '@routes/api/payments/services/helpers/moneyMailRetries.helper.js',
  () => ({ retryMoneyMails: moneyMails }),
);
jest.unstable_mockModule('@routes/api/orders/services/pickups.service.js', () => ({
  followPickups: pickups,
}));
jest.unstable_mockModule('@routes/api/payments/services/moneyFees.service.js', () => ({
  followMoneyFees: fees,
}));
jest.unstable_mockModule('@routes/api/orders/services/helpers/orderMoveMails.helper.js', () => ({
  sendOwedMoveMails: moveMails,
}));
jest.unstable_mockModule('@routes/api/admin/services/alertMails.service.js', () => ({
  followAlertMails: alerts,
}));
jest.unstable_mockModule('@redis/workerBeats.js', () => ({
  markWorkerBeat: beat,
  markWorkerStarted: jest.fn(),
  markWorkerStopped: jest.fn(),
}));
const failure = jest.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
jest.unstable_mockModule('@db/systemLog.helper.js', () => ({
  asAutomation: <T>(_source: string, work: () => Promise<T>) => work(),
  writeSystemFailure: failure,
}));

const worker = await import('../../../src/workers/moneyRefund.worker.js');

const log = () => ({
  info: jest.fn<(obj: unknown, msg?: string) => void>(),
  warn: jest.fn<(obj: unknown, msg?: string) => void>(),
  error: jest.fn<(obj: unknown, msg?: string) => void>(),
});

const steps = [
  settle,
  disputes,
  statements,
  reviews,
  paidMails,
  moneyMails,
  pickups,
  fees,
  moveMails,
  alerts,
];

describe('the worker of the money', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(async () => {
    await worker.stopMoneyRefundWorker();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('runs every step of a run', async () => {
    worker.startMoneyRefundWorker(log());

    await jest.advanceTimersByTimeAsync(61_000);

    for (const one of steps) expect(one).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
    expect(beat).toHaveBeenCalledWith('money_refund');
  });

  it('goes on with the steps after one that fails, and names the step in the line of the failure', async () => {
    const logger = log();
    disputes.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'ECONNRESET' }));
    worker.startMoneyRefundWorker(logger);

    await jest.advanceTimersByTimeAsync(61_000);

    for (const one of steps) expect(one).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'worker.failed',
        changes: [
          { field: 'run', old: null, new: 'money_refund' },
          { field: 'step', old: null, new: 'disputes' },
        ],
      }),
      'ECONNRESET',
      'worker.money_refund',
    );
    expect(logger.error).toHaveBeenCalledTimes(1);
    // the run ended: the worker lives
    expect(beat).toHaveBeenCalledWith('money_refund');
  });
});
