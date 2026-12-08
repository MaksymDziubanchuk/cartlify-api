import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { asAutomation, writeAutomationSignal, writeSystemFailure } from '@db/systemLog.helper.js';
import { getRedis } from '@redis/client.js';
import {
  markWorkerBeat,
  markWorkerStarted,
  markWorkerStopped,
  workerBeatKey,
} from '@redis/workerBeats.js';

import { alertsOf, writeAlertNumbers } from '../../../helpers/alerts.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import { closeSessions, createUser, type TestUser } from '../../../helpers/factories.js';

// The alerts of the automation (the whole shop: Redis keeps their marks for every server):
// worker_stalled names a worker of any kind that went silent longer than the seconds written (each
// worker marks its run in Redis, so a worker of another server is seen too), automation_failed counts
// the failures of the tasks, the workers and the webhooks of the hours written (what the journal of
// the system writes as task.failed, worker.failed, webhook.failed)

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;

const api = alertsOf({ app: () => app, csrf: () => csrf });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN' });
  await writeAlertNumbers(admin, {
    worker_stalled: { value: 60 },
    automation_failed: { value: 1 },
  });
});

afterAll(async () => {
  try {
    await (await getRedis()).del(workerBeatKey('money_refund'));
    await closeSessions([admin.id]);
  } finally {
    await stopApp();
  }
});

describe('worker_stalled', () => {
  it('names the worker of the money silent longer than the seconds written, and none once it runs', async () => {
    const redis = await getRedis();
    await redis.set(workerBeatKey('money_refund'), String(Date.now() - 10 * 60_000));

    const silent = await api.alertOf(admin, 'worker_stalled');
    await markWorkerBeat('money_refund');
    const running = await api.alertOf(admin, 'worker_stalled');

    expect(silent).toMatchObject({ count: 1 });
    expect(running).toMatchObject({ count: 0 });
  });

  // a worker dead for more than a week is as dead as on its first day: its mark never goes away by
  // itself
  it('keeps the mark of a worker for as long as it is silent', async () => {
    const redis = await getRedis();
    await markWorkerBeat('money_refund');

    expect(await redis.ttl(workerBeatKey('money_refund'))).toBe(-1);
  });

  // Redis lost its data, or the worker never ended a run since the server started: nothing marks
  // it, and it is as stalled as one whose mark is old
  it('names a worker the server started that has no mark for longer than the seconds written', async () => {
    const redis = await getRedis();
    await markWorkerBeat('money_refund');
    await redis.del(workerBeatKey('parcel_void'));
    const before = (await api.alertOf(admin, 'worker_stalled')).count;

    markWorkerStarted('parcel_void', Date.now() - 10 * 60_000);
    const silent = (await api.alertOf(admin, 'worker_stalled')).count;
    markWorkerStopped('parcel_void');
    markWorkerStarted('parcel_void', Date.now());
    const young = (await api.alertOf(admin, 'worker_stalled')).count;
    markWorkerStopped('parcel_void');

    expect(silent).toBe(before + 1);
    expect(young).toBe(before);
  });
});

describe('automation_failed', () => {
  it('counts a failure of the automation of the hours written', async () => {
    const before = (await api.alertOf(admin, 'automation_failed')).count;

    await writeSystemFailure(
      {
        entityType: 'task',
        entityId: null,
        action: 'TASK_RUN',
        event: 'worker.failed',
        changes: [{ field: 'run', old: null, new: 'money_refund' }],
      },
      'TEST_FAILURE',
      'worker.money_refund',
    );

    expect((await api.alertOf(admin, 'automation_failed')).count).toBe(before + 1);
  });
});

// a thing the automation meets that a person has to look at stays while its cause does (a key of the
// provider revoked, a dispute in a state the app does not know): the worker meets it each run, a
// minute apart, and the journal of the system tells it once an hour, so the other failures are seen
describe('a signal of the automation', () => {
  it('told again within the hour is one line, and counted once', async () => {
    const orderId = 900_000 + Math.floor(Math.random() * 90_000);
    const line = {
      entityType: 'order' as const,
      entityId: orderId,
      action: 'PAYMENT_CHANGE' as const,
      changes: [{ field: 'provider', old: null, new: 'stripe' }],
    };
    const before = (await api.alertOf(admin, 'automation_failed')).count;

    await asAutomation('worker.money_refund', async () => {
      await writeAutomationSignal(line, 'PAYMENT_KEY_REFUSED');
      await writeAutomationSignal(line, 'PAYMENT_KEY_REFUSED');
    });

    const lines = await asAdmin((tx) =>
      tx.systemLog.count({
        where: { errorCode: 'PAYMENT_KEY_REFUSED', entityType: 'order', entityId: orderId },
      }),
    );
    expect(lines).toBe(1);
    expect((await api.alertOf(admin, 'automation_failed')).count).toBe(before + 1);
  });
});

// the fourth check: a signal whose line could not be written leaves no mark of the hour, so the
// next one is written
describe('a signal of the automation that was not written', () => {
  it('is tried again the next time it comes', async () => {
    const line = {
      entityType: 'no such thing' as never,
      entityId: 1,
      action: 'PAYMENT_CHANGE' as const,
      changes: [{ field: 'currency', old: 'eur', new: `x${Date.now()}` }],
    };
    const signal = () =>
      asAutomation('payment.webhook', () =>
        writeAutomationSignal(line, 'PAYMENT_CURRENCY_FOREIGN'),
      );

    await expect(signal()).rejects.toThrow();
    await expect(signal()).rejects.toThrow();
  });
});
