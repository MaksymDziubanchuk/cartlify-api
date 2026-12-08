import { describe, expect, it, jest } from '@jest/globals';

// The alert automation_failed counts the failures of the automation in Redis. A failure that comes
// while Redis is not there (a mail the law asks for that could not be queued for another try, the
// very case Redis down makes) is counted once Redis is back: the alert does not stay silent about it

let ready = false;
const kept: { score: number; value: string }[] = [];
const redis = {
  zAdd: jest.fn(async (_key: string, entry: { score: number; value: string }) => {
    kept.push(entry);
    return 1;
  }),
  zRemRangeByScore: jest.fn(async () => 0),
  zCount: jest.fn(async (_key: string, min: number) => kept.filter((e) => e.score >= min).length),
};
// the setup of the unit tests loads the journal of the system, and with it this module and the real
// client of Redis, before this file: it is loaded again here with the mock
jest.resetModules();
jest.unstable_mockModule('@redis/client.js', () => ({
  isRedisReady: () => ready,
  getRedis: async () => redis,
}));

const { automationFailuresWithin, recordAutomationFailure } =
  await import('../../../src/redis/automationFailures.js');

describe('the count of the failures of the automation', () => {
  // the fourth check: Redis that goes again while the failures that waited are written keeps the
  // rest of them waiting
  it('keeps waiting the failures Redis did not take when it went again', async () => {
    kept.length = 0;
    ready = false;
    await recordAutomationFailure('mail.failed');
    await recordAutomationFailure('worker.failed');
    ready = true;
    redis.zAdd.mockRejectedValueOnce(new Error('socket closed'));
    await recordAutomationFailure('task.failed');

    expect(await automationFailuresWithin(1)).toBe(3);
  });

  it('keeps a failure that came while Redis was not there, and counts it once Redis is back', async () => {
    kept.length = 0;
    ready = false;
    await recordAutomationFailure('mail.failed');
    expect(await automationFailuresWithin(1)).toBe(0);

    ready = true;
    expect(await automationFailuresWithin(1)).toBe(1);
    // counted once, not again with the next failure
    await recordAutomationFailure('worker.failed');
    expect(await automationFailuresWithin(1)).toBe(2);
  });
});
