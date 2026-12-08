import { afterEach, describe, expect, it, jest } from '@jest/globals';

// a mail the law asks for that did not go (decision 1 of the second check): it is queued for
// another try; when it cannot be (Redis is not there) or its tries ended, a line mail.failed of the
// system log says so, which the alert automation_failed counts
const queue = jest.fn<(retry: unknown) => Promise<'queued' | 'given_up' | 'no_redis'>>();
const forget = jest.fn<(retry: unknown) => Promise<void>>(() => Promise.resolve());
jest.unstable_mockModule('@redis/mailRetries.js', () => ({
  queueMailRetry: queue,
  forgetMailRetry: forget,
  holdMailRetry: async () => null,
  releaseMailHold: async () => undefined,
}));
const failure = jest.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
jest.unstable_mockModule('@db/systemLog.helper.js', () => ({
  writeSystemFailure: failure,
  currentAutomation: () => null,
}));

const { queueDutyMail } = await import('../../../src/services/email/mailDuty.js');

const log = () => ({ error: jest.fn(), warn: jest.fn() });
const retry = { kind: 'return.received', args: [7] };
const about = { entityType: 'other' as const, entityId: null, returnId: 7 };

describe('queueDutyMail', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('queues the mail and writes nothing while it can be tried again', async () => {
    queue.mockResolvedValueOnce('queued');

    await queueDutyMail(retry, about, log());

    expect(queue).toHaveBeenCalledWith(retry);
    expect(failure).not.toHaveBeenCalled();
  });

  it.each([
    ['its tries ended', 'given_up', 'MAIL_GIVEN_UP'],
    ['Redis is not there', 'no_redis', 'MAIL_RETRY_NOT_QUEUED'],
  ] as const)('writes the line mail.failed when %s', async (_case, outcome, code) => {
    queue.mockResolvedValueOnce(outcome);

    await queueDutyMail(retry, about, log());

    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'mail.failed',
        changes: expect.arrayContaining([{ field: 'mail', old: null, new: 'return.received' }]),
      }),
      code,
      'worker.money_refund',
    );
  });

  // the fourth check: the line first, then the mail leaves the queue; a line that could not be
  // written keeps the mail there, the next run writes it
  it('takes a mail given up off the queue only once its line is written', async () => {
    queue.mockResolvedValueOnce('given_up');
    await queueDutyMail(retry, about, log());
    expect(forget).toHaveBeenCalledWith(retry);

    forget.mockClear();
    queue.mockResolvedValueOnce('given_up');
    failure.mockRejectedValueOnce(new Error('the database is not there'));
    await queueDutyMail(retry, about, log());
    expect(forget).not.toHaveBeenCalled();
  });

  it('writes the line when the queue itself fails', async () => {
    queue.mockRejectedValueOnce(new Error('socket closed'));

    await queueDutyMail(retry, about, log());

    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'mail.failed' }),
      'MAIL_RETRY_NOT_QUEUED',
      'worker.money_refund',
    );
  });
});
