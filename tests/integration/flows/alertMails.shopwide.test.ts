import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { followAlertMails } from '@routes/api/admin/services/alertMails.service.js';

import { accessCookie } from '../../helpers/actors.js';
import { startApp, stopApp } from '../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../helpers/csrf.js';
import {
  closeSessions,
  createProduct,
  createUser,
  type TestUser,
} from '../../helpers/factories.js';
import { watchMail, type SentMail } from '../../helpers/mail.js';

// decision 20 of the check of the logic, as its people go it: an admin chooses a mail at once for a
// kind of their alerts, root the digest every two hours; the worker looks every minute (the run is
// called here with its time). A mail tells the kinds with new cases and how many wait, and opens the
// page of the alerts; nothing new, no mail; a kind at once mails at most once an hour (with how many
// new cases came), the digest at most once in the hours of the person.
// Shop-wide: the cases of a kind are the cases of the whole shop

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let app: FastifyInstance;
let csrf: Csrf;
let admin: TestUser;
let root: TestUser;
const errors: unknown[] = [];
const log = { error: (obj: unknown) => errors.push(obj) };

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  admin = await createUser({ role: 'ADMIN', name: 'Ada' });
  root = await createUser({ role: 'ROOT' });
});

afterAll(async () => {
  try {
    await closeSessions([admin.id, root.id]);
  } finally {
    await stopApp();
  }
});

const put = (actor: TestUser, url: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url, headers: withCsrf(csrf, accessCookie(actor)), payload });

// how many variants are out of stock, as the admin sees it
const outOfStock = async (): Promise<number> => {
  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/alerts?kinds=out_of_stock',
    headers: { cookie: accessCookie(admin) },
  });
  return res.json().alerts[0].count as number;
};

const mailsTo = (mails: SentMail[], person: TestUser) =>
  mails.filter((mail) => mail.to.includes(person.email));

describe('the mails of the alerts', () => {
  it('mails the admin at once and root in the digest, only what is new', async () => {
    await createProduct({ price: 10, stock: 0 });
    const start = Date.now();

    expect(
      (await put(admin, '/api/admin/alerts/subscriptions/out_of_stock/mail', { mail: 'now' }))
        .statusCode,
    ).toBe(200);
    expect(
      (await put(root, '/api/admin/alerts/subscriptions/out_of_stock/mail', { mail: 'digest' }))
        .statusCode,
    ).toBe(200);
    expect((await put(root, '/api/admin/alerts/digest', { hours: 2 })).statusCode).toBe(200);

    // what waits already is told by the first run: the admin at once, root in the first digest
    const waiting = await outOfStock();
    let mails = watchMail();
    await followAlertMails(log, new Date(start));
    const [toAdmin] = mailsTo(mails, admin);
    expect(mailsTo(mails, admin)).toHaveLength(1);
    expect(toAdmin!.text).toContain(`out_of_stock: ${waiting}`);
    expect(toAdmin!.text).toContain('/admin/alerts');
    expect(toAdmin!.text).toContain('Ada');
    expect(mailsTo(mails, root)).toHaveLength(1);
    expect(mailsTo(mails, root)[0]!.text).toContain(`out_of_stock: ${waiting}`);

    // nothing new: no mail
    mails = watchMail();
    await followAlertMails(log, new Date(start + MINUTE));
    expect([...mailsTo(mails, admin), ...mailsTo(mails, root)]).toEqual([]);

    // a variant runs out: the next mail of the kind at once waits for the hour after the first
    // one, the digest of root waits for its hours
    await createProduct({ price: 10, stock: 0 });
    mails = watchMail();
    await followAlertMails(log, new Date(start + 2 * MINUTE));
    expect([...mailsTo(mails, admin), ...mailsTo(mails, root)]).toEqual([]);

    // an hour after the first one, the admin is told of the new case
    mails = watchMail();
    await followAlertMails(log, new Date(start + 61 * MINUTE));
    expect(mailsTo(mails, admin)).toHaveLength(1);
    expect(mailsTo(mails, admin)[0]!.text).toContain(`out_of_stock: ${waiting + 1}, 1 new`);
    expect(mailsTo(mails, root)).toEqual([]);

    // two hours after the first digest, root gets the next one
    mails = watchMail();
    await followAlertMails(log, new Date(start + 2 * HOUR + MINUTE));
    expect(mailsTo(mails, admin)).toEqual([]);
    expect(mailsTo(mails, root)).toHaveLength(1);
    expect(mailsTo(mails, root)[0]!.text).toContain(`out_of_stock: ${waiting + 1}`);

    // the admin turns the mails off: nothing more
    expect(
      (await put(admin, '/api/admin/alerts/subscriptions/out_of_stock/mail', { mail: 'none' }))
        .statusCode,
    ).toBe(200);
    await createProduct({ price: 10, stock: 0 });
    mails = watchMail();
    await followAlertMails(log, new Date(start + 3 * HOUR));
    expect(mailsTo(mails, admin)).toEqual([]);
    expect(errors).toEqual([]);
  });
});
