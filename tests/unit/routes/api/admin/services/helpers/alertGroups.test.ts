import { describe, expect, it } from '@jest/globals';

import {
  ALERT_GROUPS,
  ALERT_GROUP_OF,
  alertKindsOf,
  thresholdOf,
} from '@routes/api/admin/services/helpers/alertKinds.helper.js';

// The groups of the kinds of alerts (decision of the user, 07.12.2026): the page of the alerts is the
// dashboard, and an admin with the right of the money filters it to the decisions about money
// (GET /api/admin/alerts?group=money). Every kind has a group: a kind without one does not pass

const ALL = { newsletters: true, money: true };

// the kinds that wait for an action or a decision of root or of an admin with the right of the money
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

describe('the groups of the alerts', () => {
  it('gives every kind of every role a group, and no group to a kind that is none', () => {
    const kinds = alertKindsOf('ROOT', ALL);

    expect(Object.keys(ALERT_GROUP_OF).sort()).toEqual([...kinds].sort());
    for (const kind of kinds) expect(ALERT_GROUPS).toContain(ALERT_GROUP_OF[kind]);
  });

  it('puts in the group money the kinds that wait for a person with the right of the money', () => {
    const money = alertKindsOf('ROOT', ALL).filter((kind) => ALERT_GROUP_OF[kind] === 'money');

    expect([...money].sort()).toEqual([...MONEY_GROUP].sort());
  });

  // a kind that waits for a person with the right appears as soon as there is a case
  it('gives no kind of the group money a threshold', () => {
    for (const kind of MONEY_GROUP) {
      expect([kind, thresholdOf(kind as never, null)]).toEqual([kind, null]);
    }
  });
});
