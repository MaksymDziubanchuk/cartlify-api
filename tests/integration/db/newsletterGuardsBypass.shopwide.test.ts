import { afterAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import type { Outcome } from '../../helpers/db.js';
import {
  blockRow,
  eventRow,
  hex64,
  insertRow,
  insertSubscription,
  type SubscriptionStatus,
} from '../../helpers/newsletterDb.js';
import { inOwnerTx, type OwnerSession } from '../../helpers/ownerDb.js';

// The guards of the journal of a subscription and of the blocklist of the form (db/05) are the second
// wall: the owner is held by the policies because they are forced (db/03), and these checks take the
// force away to show the guard alone refuses. ALTER TABLE ... NO FORCE ROW LEVEL SECURITY holds the
// lock of the whole table until the transaction rolls back: every request of another file on the
// table waits for it, so the checks run alone (*.shopwide). The other checks of the guards are in
// newsletterGuards.test.ts

afterAll(async () => {
  await prisma.$disconnect();
});

// what a statement came to: the row it touched, nothing to touch, or the code it was refused with
const resultOf = (outcome: Outcome): string =>
  outcome.ok ? (outcome.rows.length ? 'row' : 'none') : (outcome.code ?? 'refused');

// a subscription an admin erased: ended, with the placeholder of its id in the place of the address
async function erasedIn(db: OwnerSession, status: SubscriptionStatus = 'ended') {
  const id = await insertSubscription(db, { status });
  await db.rows(
    `update cartlify.newsletter_subscriptions set email = 'deleted+' || id || '@deleted.invalid',
       "emailHmac" = null, "manageSalt" = $2, "manageHash" = $3, "unsubscribeHash" = $4
     where id = $1`,
    id,
    hex64() + hex64(),
    hex64(),
    hex64(),
  );
  const line = await insertRow(db, 'newsletter_subscription_events', eventRow(id));
  return { id, line };
}

const EMPTY = `update cartlify.newsletter_subscription_events set ip = null, "userAgent" = null
                where id = $1 returning id`;

describe('the guard of the journal of a subscription, without the policies', () => {
  it('empties the address and the browser of a line of an erased subscription only', async () => {
    const results = await inOwnerTx(async (db) => {
      await db.rows(
        'alter table cartlify.newsletter_subscription_events no force row level security',
      );
      const erased = await erasedIn(db);
      const live = await insertSubscription(db, { status: 'active' });
      const liveLine = await insertRow(db, 'newsletter_subscription_events', eventRow(live));
      // an ended subscription that nobody erased: its address is its own
      const ended = await insertSubscription(db, { status: 'ended' });
      const endedLine = await insertRow(db, 'newsletter_subscription_events', eventRow(ended));

      return {
        erasedLine: resultOf(await db.attempt(EMPTY, erased.line)),
        liveLine: await db.attempt(EMPTY, liveLine),
        endedLine: await db.attempt(EMPTY, endedLine),
        place: await db.attempt(
          `update cartlify.newsletter_subscription_events set ip = null, place = 'system'
           where id = $1 returning id`,
          erased.line,
        ),
      };
    });

    expect(results.erasedLine).toBe('row');
    for (const refused of [results.liveLine, results.endedLine, results.place]) {
      expect(refused).toMatchObject({
        ok: false,
        code: '42501',
        message: expect.stringContaining('NEWSLETTER_EVENTS_APPEND_ONLY'),
      });
    }
  });

  it('changes no line, and removes none while the subscription lives', async () => {
    const results = await inOwnerTx(async (db) => {
      await db.rows(
        'alter table cartlify.newsletter_subscription_events no force row level security',
      );
      const id = await insertSubscription(db);
      const line = await insertRow(db, 'newsletter_subscription_events', eventRow(id));
      const change = await db.attempt(
        `update cartlify.newsletter_subscription_events set place = 'system' where id = $1 returning id`,
        line,
      );
      const remove = await db.attempt(
        'delete from cartlify.newsletter_subscription_events where id = $1 returning id',
        line,
      );
      return { change, remove };
    });

    for (const refused of [results.change, results.remove]) {
      expect(refused).toMatchObject({
        ok: false,
        code: '42501',
        message: expect.stringContaining('NEWSLETTER_EVENTS_APPEND_ONLY'),
      });
    }
  });
});

describe('the guard of the blocklist, without the policies', () => {
  it('changes no entry', async () => {
    const outcome = await inOwnerTx(async (db) => {
      await db.rows('alter table cartlify.newsletter_form_blocklist no force row level security');
      const id = await insertRow(db, 'newsletter_form_blocklist', blockRow());
      return db.attempt(
        `update cartlify.newsletter_form_blocklist set reason = 'spam' where id = $1 returning id`,
        id,
      );
    });

    expect(outcome).toMatchObject({
      ok: false,
      code: '42501',
      message: expect.stringContaining('NEWSLETTER_FORM_BLOCK_UPDATE_FORBIDDEN'),
    });
  });
});
