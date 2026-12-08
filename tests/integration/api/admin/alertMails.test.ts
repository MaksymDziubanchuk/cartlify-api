import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { setUserContext } from '@db/dbContext.service.js';
import { followAlertMails } from '@routes/api/admin/services/alertMails.service.js';

import { accessCookie } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { testTx } from '../../../helpers/db.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../../helpers/factories.js';
import { watchMail, type SentMail } from '../../../helpers/mail.js';

// The mails of a kind an admin gets at once (mail now; decision 5 of the final check): the first
// one goes at once, the next ones of the same kind at most once an hour, each telling how many new
// cases came since the last. The worker runs every minute; the run is called here with its time.
// Other files make products at the same time: the count of the kind is the shop's, so the test
// counts on its own variant out of stock and on the mark of what the last mail told

const MINUTE = 60_000;

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
const errors: unknown[] = [];
const log = { error: (obj: unknown) => errors.push(obj) };

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN', name: 'Ada' });
});

afterAll(async () => {
  try {
    await closeSessions([admin.id]);
  } finally {
    await stopApp();
  }
});

const mailsTo = (mails: SentMail[]) => mails.filter((mail) => mail.to.includes(admin.email));

// what the last mail of the kind told is forgotten: every case that waits is new again
const forgetTold = () =>
  testTx(async (tx) => {
    await setUserContext(tx, { userId: admin.id, role: 'ADMIN' });
    await tx.$executeRaw`
      update cartlify.admin_alert_settings set "mailedCount" = 0
      where "userId" = ${admin.id} and kind = 'out_of_stock'`;
  });

describe('the mails of a kind at once', () => {
  it('mails the first at once and the next of the kind at most once an hour, with the new cases', async () => {
    await createProduct({ price: 10, stock: 0 });
    const followed = await app.inject({
      method: 'PUT',
      url: '/api/admin/alerts/subscriptions/out_of_stock/mail',
      headers: withCsrf(csrf, accessCookie(admin)),
      payload: { mail: 'now' },
    });
    expect(followed.statusCode).toBe(200);
    const start = Date.now();

    let mails = watchMail();
    await followAlertMails(log, new Date(start));
    const first = mailsTo(mails);

    // new cases a minute later wait for the hour of the kind
    await forgetTold();
    mails = watchMail();
    await followAlertMails(log, new Date(start + MINUTE));
    const soon = mailsTo(mails);

    mails = watchMail();
    await followAlertMails(log, new Date(start + 61 * MINUTE));
    const later = mailsTo(mails);

    expect(first).toHaveLength(1);
    expect(first[0]!.text).toMatch(/out_of_stock: \d+, \d+ new/);
    expect(soon).toEqual([]);
    expect(later).toHaveLength(1);
    expect(later[0]!.text).toMatch(/out_of_stock: (\d+), \1 new/);
    expect(errors).toEqual([]);
  });
});
