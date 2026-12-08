import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { accessCookie } from '../../../helpers/actors.js';
import { writeAlertNumbers } from '../../../helpers/alerts.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { closeSessions, createUser, type TestUser } from '../../../helpers/factories.js';

// The groups of the alerts (decision of the user, 07.12.2026): the page of the alerts is the
// dashboard, and GET /api/admin/alerts?group=money is the list of the decisions about money that wait
// for root or an admin with the right of the money. An admin without the right sees of the group what
// the right of the money lets them: the kinds of every admin, counts and no sums

let app: FastifyInstance;
let root: TestUser;
let manager: TestUser;
let clerk: TestUser;

const MONEY_GROUP = [
  'shipped_without_cost',
  'late_refunds_failed',
  'return_refunds_failed',
  'hand_refunds_failed',
  'compensation_refunds_failed',
  'dispute_refunds_failed',
  'disputes_to_answer',
  'bank_money_to_decide',
  'returns_money_short',
  'returns_money_to_send',
  'hand_refunds_to_explain',
  'hand_refunds_to_decide',
  'fraud_warnings',
  'payment_reviews',
  'receipts_refused',
];

beforeAll(async () => {
  app = await startApp();
  root = await createUser({ role: 'ROOT' });
  manager = await createUser({ role: 'ADMIN' });
  clerk = await createUser({ role: 'ADMIN', money: false });
  for (const user of [root, manager, clerk]) await writeAlertNumbers(user);
});

afterAll(async () => {
  try {
    await closeSessions([root.id, manager.id, clerk.id]);
  } finally {
    await stopApp();
  }
});

type Alert = { kind: string; group: string; count: number | null };

const alertsOf = (actor: TestUser, query: string) =>
  app.inject({
    method: 'GET',
    url: `/api/admin/alerts${query}`,
    headers: { cookie: accessCookie(actor) },
  });

const kindsOf = async (actor: TestUser, query: string) => {
  const res = await alertsOf(actor, query);
  expect(res.statusCode).toBe(200);
  return (res.json().alerts as Alert[]).map((alert) => [alert.kind, alert.group]);
};

describe('GET /api/admin/alerts?group=', () => {
  it('gives root and an admin with the right of the money every kind of the group money', async () => {
    for (const actor of [root, manager]) {
      const kinds = await kindsOf(actor, '?group=money');

      expect(kinds.map(([kind]) => kind).sort()).toEqual([...MONEY_GROUP].sort());
      expect(new Set(kinds.map(([, group]) => group))).toEqual(new Set(['money']));
    }
  });

  // the right of the money: the kinds of the money are not theirs, the kind of every admin in the
  // group is a count, which tells no sum
  it('gives an admin without the right of the money only the kinds of every admin in it', async () => {
    const res = await alertsOf(clerk, '?group=money');

    expect(res.statusCode).toBe(200);
    expect(res.json().alerts).toEqual([
      expect.objectContaining({ kind: 'shipped_without_cost', group: 'money' }),
    ]);
  });

  it('takes several groups through commas, with the kinds named too', async () => {
    const both = await kindsOf(root, '?group=money,stock');
    const named = await kindsOf(root, '?group=money,stock&kinds=out_of_stock,admin_actions');

    expect(new Set(both.map(([, group]) => group))).toEqual(new Set(['money', 'stock']));
    expect(both.map(([kind]) => kind)).toEqual(
      expect.arrayContaining(['out_of_stock', 'disputes_to_answer']),
    );
    expect(named).toEqual([['out_of_stock', 'stock']]);
  });

  it('names the group of every kind without the filter', async () => {
    const res = await alertsOf(root, '');

    expect(res.statusCode).toBe(200);
    for (const alert of res.json().alerts as Alert[]) expect(typeof alert.group).toBe('string');
  });

  it('refuses a group it does not know', async () => {
    const res = await alertsOf(root, '?group=money,gold');

    expect(res.statusCode).toBe(400);
  });
});
