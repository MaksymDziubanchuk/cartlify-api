import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';
import { cleanJournals } from '../../../src/jobs/journalsCleanup.job.js';
import { runJournalsCleanup } from '../../../src/jobs/journalsCleanup.js';
import { closeRedis, connectRedis } from '@redis/client.js';
import { automationFailuresWithin, flushAutomationFailures } from '@redis/automationFailures.js';

import { asAdmin } from '../../helpers/db.js';
import { closeSessions, createUser, type TestUser } from '../../helpers/factories.js';
import { inOwnerTx } from '../../helpers/ownerDb.js';

// npm run journals:cleanup: each journal with a term loses its lines older than it, one by one;
// a journal without a term keeps everything; the run is one line of the system log with the counts.
// The lines of the test are dated long before any other line of the shop, so the term of ten years
// takes nothing of the other files (the file runs alone: it changes the journals of the whole shop)

const TERM = 3650;
const silent = { info: () => undefined, error: () => undefined };

let user: TestUser;
let admin: TestUser;

beforeAll(async () => {
  user = await createUser();
  admin = await createUser({ role: 'ADMIN' });
});

afterAll(async () => {
  try {
    await closeSessions([user.id, admin.id]);
  } finally {
    await prisma.$disconnect();
  }
});

// a line of the account log and one of the admin log, some days ago, the way the owner writes them
async function linesAgo(days: number, event: string) {
  await inOwnerTx(
    async (db) => {
      await db.rows(
        `insert into cartlify.account_log ("userId", email, role, event, "createdAt")
         values ($1, $2, 'USER', $3, (now() at time zone 'UTC') - make_interval(days => $4))`,
        user.id,
        user.email,
        event,
        days,
      );
      await db.as({ role: 'ADMIN', userId: admin.id });
      await db.rows(
        `insert into cartlify.admin_audit_log ("actorId", "actorRole", "entityType", "entityId", action, event, "createdAt")
         values ($1, 'ADMIN', 'user', $2, 'OTHER', 'user.avatar_remove', (now() at time zone 'UTC') - make_interval(days => $3))`,
        admin.id,
        user.id,
        days,
      );
    },
    { commit: true },
  );
}

const eventsOf = () =>
  asAdmin((tx) =>
    tx.accountLog.findMany({
      where: { userId: user.id, event: { in: ['auth.logout', 'session.close'] } },
      orderBy: { id: 'asc' },
      select: { event: true },
    }),
  );

// the run is a process of its own: a failure of it reaches redis while the run lives, so the alert
// automation_failed counts it (what waited in the memory of the process would go with it)
describe('a run of the terms of the journals', () => {
  it('counts a failure of the run for the alert automation_failed', async () => {
    await connectRedis(silent);
    const before = await automationFailuresWithin(1);
    await closeRedis();
    const errors: unknown[] = [];

    const code = await runJournalsCleanup(
      { admin: 0, account: null, system: null, return: null, access: null, price: null },
      { info: () => undefined, error: (obj: unknown) => errors.push(obj) },
    );

    expect(code).toBe(1);
    // nothing waits in the memory of the run: it was written to redis while the run lived
    expect(await flushAutomationFailures()).toBe(true);
    await connectRedis(silent);
    try {
      expect(await automationFailuresWithin(1)).toBe(before + 1);
    } finally {
      await closeRedis();
    }
    expect(errors).toEqual([expect.objectContaining({ journal: 'admin' })]);
  });
});

describe('the terms of the journals', () => {
  it('removes the lines older than the term of each journal, keeps the newer ones and the journals without one', async () => {
    await linesAgo(TERM + 2, 'auth.logout');
    await linesAgo(TERM - 2, 'session.close');

    const summary = await cleanJournals(
      { admin: null, account: TERM, system: TERM, return: TERM, access: TERM, price: null },
      silent,
    );

    expect(summary.failed).toEqual([]);
    expect(summary.removed.account).toBeGreaterThanOrEqual(1);
    expect(summary.removed.return).toEqual(expect.any(Number));
    expect(summary.removed).not.toHaveProperty('admin');
    expect(await eventsOf()).toEqual([{ event: 'session.close' }]);
    // the admin log has no term here: its old line stays
    const adminLines = await asAdmin((tx) =>
      tx.adminAuditLog.count({ where: { entityType: 'user', entityId: user.id } }),
    );
    expect(adminLines).toBe(2);

    const [run] = await asAdmin((tx) =>
      tx.systemLog.findMany({
        where: { source: 'job.journals_cleanup', event: 'task.run' },
        orderBy: { id: 'desc' },
        take: 1,
        select: { outcome: true, meta: true },
      }),
    );
    expect(run).toMatchObject({ outcome: 'done' });
    expect(run!.meta).toEqual(
      expect.arrayContaining([{ field: 'account', old: null, new: summary.removed.account }]),
    );
  });
});
