import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { getRedis } from '@redis/client.js';
import { redisKeys } from '@redis/keys.js';
import {
  MAX_TRIES,
  holdMailRetry,
  queueMailRetry,
  takeDueMailRetries,
} from '@redis/mailRetries.js';
import { whileOwed } from '@services/email/mailDuty.js';
import { sendPasswordChangedEmail } from '@routes/api/auth/services/helpers/sendPasswordChangedEmail.helper.js';
import { sendTwoFactorNoticeEmail } from '@routes/api/auth/services/helpers/sendTwoFactorNoticeEmail.helper.js';
import { sendReceiptEmail } from '@routes/api/orders/services/helpers/receiptMail.helper.js';
import { retryMoneyMails } from '@routes/api/payments/services/helpers/moneyMailRetries.helper.js';
import { sendPaymentRefundedEmail } from '@routes/api/payments/services/helpers/paymentRefundMails.helper.js';

import { sendReturnByShopEmail } from '@routes/api/returns/services/helpers/sendReturnByShopEmail.helper.js';
import { sendReturnReceivedEmail } from '@routes/api/returns/services/helpers/sendReturnReceivedEmail.helper.js';
import { sendAccountDeletedEmail } from '@routes/api/users/services/helpers/accountDeletedEmail.helper.js';

import type { FastifyInstance } from 'fastify';

import { accessCookie, logIn, sessionCookie, signIn } from '../../../helpers/actors.js';
import { startApp, stopApp } from '../../../helpers/app.js';
import { getCsrf, withCsrf, type Csrf } from '../../../helpers/csrf.js';
import { asAdmin } from '../../../helpers/db.js';
import { createProduct, createUser, type TestUser } from '../../../helpers/factories.js';
import {
  acceptMail,
  acceptMailTo,
  mailedToken,
  refuseMail,
  refuseMailTo,
  watchMail,
} from '../../../helpers/mail.js';
import { takeLogs } from '../../../helpers/logs.js';
import { returnFlows } from '../../../helpers/returnFlows.js';

// a mail about money that did not go is tried again by the worker of the money (decision 8 of the
// check of the logic): once it goes it is not sent again; after the last try it is given up. The
// queue is in Redis for the whole shop, so this file runs alone (shopwide)

let app: FastifyInstance;
let csrf: Csrf;
let buyer: TestUser;
let admin: TestUser;
let root: TestUser;
const flows = returnFlows({ app: () => app, csrf: () => csrf, admin: () => admin });

beforeAll(async () => {
  app = await startApp();
  csrf = await getCsrf(app);
  buyer = await createUser({ name: 'Anna' });
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
});

// the lines mail.failed of the system log about the mail of a kind
const failedLinesOf = (kind: string) =>
  asAdmin((tx) =>
    tx.systemLog.findMany({
      where: {
        event: 'mail.failed',
        meta: { array_contains: [{ field: 'mail', old: null, new: kind }] },
      },
      select: { errorCode: true, entityId: true },
    }),
  );

afterAll(async () => {
  await stopApp();
});

const logger = () => {
  const errors: unknown[] = [];
  return { errors, log: { error: (obj: unknown) => errors.push(obj), warn: () => undefined } };
};

const later = (minutes: number) => Date.now() + minutes * 60_000;

const refunded = (orderId: number) =>
  ({
    orderId,
    userId: buyer.id,
    amount: '10.00',
    currency: 'eur',
    reason: 'ORDER_NOT_FOUND',
  }) as const;

describe('a mail about money that did not go', () => {
  it('is sent again by the worker once the mail service takes it, and only once', async () => {
    const mails = watchMail();
    const first = logger();
    refuseMail('orders');
    await sendPaymentRefundedEmail(refunded(900_001) as never, first.log);
    acceptMail('orders');

    // the queue is of the whole shop: what the early run sends is counted by this mail only
    const before = mails.length;
    await retryMoneyMails(logger().log, 20, Date.now());
    const early = mails
      .slice(before)
      .filter((mail) => mail.accepted && mail.to.includes(buyer.email)).length;
    const due = logger();
    const went = await retryMoneyMails(due.log, 20, later(2));
    const again = await retryMoneyMails(logger().log, 20, later(600));

    expect(first.errors).toHaveLength(1);
    expect(early).toBe(0);
    expect(went).toBeGreaterThanOrEqual(1);
    expect(due.errors).toEqual([]);
    expect(again).toBe(0);
    expect(mails.filter((mail) => mail.accepted && mail.to.includes(buyer.email))).toHaveLength(1);
  });

  it('is given up after the last try', async () => {
    const tries = logger();
    refuseMail('orders');
    await sendPaymentRefundedEmail(refunded(900_002) as never, tries.log);
    for (let i = 0; i < MAX_TRIES + 1; i++) {
      await retryMoneyMails(tries.log, 20, later(60 * 24 * (i + 1)));
    }
    acceptMail('orders');

    const left = await (await getRedis()).zRange(redisKeys.mailRetries, 0, -1);
    expect(left.filter((member: string) => member.includes('900002'))).toEqual([]);
    // the first send and its tries again
    expect(tries.errors).toHaveLength(MAX_TRIES + 1);
    // decision 1 of the second check: the tries go on for about a week, and the mail given up is a
    // line of the system log (the alert automation_failed counts it)
    expect(MAX_TRIES).toBeGreaterThanOrEqual(30);
    const lines = (await failedLinesOf('payment.refunded')).filter(
      (line) => line.entityId === 900_002,
    );
    expect(lines).toEqual([expect.objectContaining({ errorCode: 'MAIL_GIVEN_UP' })]);
  });
});

// decision 1 of the second check: the mails the law asks for are tried again too - the confirmation
// that a statement of withdrawal was received (Directive 2011/83/EU, art. 11(3)) and the mail of a
// statement the system made
describe('a mail of a statement that did not go', () => {
  // a statement of an admin for one unit of a sent order of the buyer
  const statement = async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    return (await flows.adminStatement(order.orderId, order.itemId, 1)).id;
  };

  it.each([
    ['the confirmation that it was received', sendReturnReceivedEmail],
    ['the mail of a statement the shop made', sendReturnByShopEmail],
  ])('is sent again by the worker: %s', async (_case, send) => {
    const returnId = await statement();
    const mails = watchMail();
    const first = logger();
    refuseMail('orders');
    await send(returnId, first.log);
    acceptMail('orders');

    const due = logger();
    const went = await retryMoneyMails(due.log, 20, later(2));
    const again = await retryMoneyMails(logger().log, 20, later(600));

    expect(first.errors).toHaveLength(1);
    expect(went).toBeGreaterThanOrEqual(1);
    expect(due.errors).toEqual([]);
    expect(again).toBe(0);
    expect(mails.filter((mail) => mail.accepted && mail.to.includes(buyer.email))).toHaveLength(1);
  });
});

// decision 1 of the third check: the mails the shop owes a person about their order, their
// statement and the safety of their account are tried again the same way (the confirmation of a
// receipt, of a statement accepted, changed, split or of the goods sent back, a blocked or deleted
// account, a changed password, a second step reset or a recovery code used, the address before a
// change of the email); the others are sent once
const ROUTE_MAIL_FAILURES = [
  'return accepted mail was not sent',
  'return changed mail was not sent',
  'return received mail was not sent',
  'return sent back mail was not sent',
  'return split mail was not sent',
];

describe('a mail the shop owes a person that did not go', () => {
  // the mail the step sends is refused, the worker sends it once the service takes mails again:
  // how many reached the address
  const triedAgain = async (
    to: string,
    step: (log: ReturnType<typeof logger>['log']) => Promise<unknown>,
  ) => {
    const first = logger();
    refuseMail('orders');
    await step(first.log);
    acceptMail('orders');
    // the steps of a route log the mails that did not go
    for (const msg of ROUTE_MAIL_FAILURES) takeLogs({ msg });
    const mails = watchMail();
    await retryMoneyMails(logger().log, 20, later(2));
    await retryMoneyMails(logger().log, 20, later(600));
    return mails.filter((mail) => mail.accepted && mail.to.includes(to)).length;
  };

  it.each([
    [
      'the mail of a fiscal receipt',
      async (log: never) => {
        const product = await createProduct({ price: 10, stock: 5 });
        const order = await flows.shippedOrder(buyer, product, 1);
        await sendReceiptEmail(
          {
            orderId: order.orderId,
            kind: 'sale',
            number: 'R-1',
            url: null,
            text: null,
            gross: 10,
            currency: 'eur',
          },
          log,
        );
      },
    ],
    [
      'the mail of a changed password',
      (log: never) =>
        sendPasswordChangedEmail(
          { to: buyer.email, changedAt: new Date(), userName: 'Anna', locale: 'en' },
          log,
        ),
    ],
    [
      'the mail of a second step reset by root',
      (log: never) =>
        sendTwoFactorNoticeEmail({ kind: 'reset', to: buyer.email, at: new Date() }, log),
    ],
    [
      'the mail of a recovery code used',
      (log: never) =>
        sendTwoFactorNoticeEmail(
          { kind: 'recovery', to: buyer.email, at: new Date(), recoveryCodesLeft: 3 },
          log,
        ),
    ],
    [
      'the mail of a deleted account',
      (log: never) =>
        sendAccountDeletedEmail(
          {
            userId: buyer.id,
            to: buyer.email,
            userName: 'Anna',
            locale: 'en',
            deliveries: [],
            cancelled: [],
            newsletterEnded: false,
          },
          log,
        ),
    ],
  ])('is sent again by the worker: %s', async (_case, step) => {
    expect(await triedAgain(buyer.email, (log) => step(log as never))).toBe(1);
  });

  it('is sent once when the second step was only set up', async () => {
    expect(
      await triedAgain(buyer.email, (log) =>
        sendTwoFactorNoticeEmail(
          { kind: 'enabled', to: buyer.email, at: new Date() },
          log as never,
        ),
      ),
    ).toBe(0);
  });

  it('is sent again by the worker: the mail of a blocked account', async () => {
    const person = await createUser();
    const sent = await triedAgain(person.email, async () => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/users/${person.id}/block`,
        headers: withCsrf(csrf, accessCookie(root)),
        payload: { reason: 'terms_breach' },
      });
      expect(res.statusCode).toBe(200);
      expect(takeLogs({ msg: 'the mail of a blocked account was not sent' })).toHaveLength(1);
    });
    expect(sent).toBe(1);
  });

  it('is sent again by the worker: the mail of a statement split', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 3);
    const card = await flows.adminStatement(order.orderId, order.itemId, 3);
    const sent = await triedAgain(buyer.email, async () => {
      const res = await flows.post(`/api/returns/${card.id}/split`, {
        items: [{ itemId: card.items[0]!.id, quantity: 1 }],
      });
      expect(res.statusCode).toBe(201);
    });
    expect(sent).toBe(1);
  });

  it('is sent again by the worker: the mail of the goods sent back', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    const card = await flows.adminStatement(order.orderId, order.itemId, 1);
    await flows.setGoods(card, 1, 'not_accepted', { notAcceptedReason: 'used' });
    const { paidAt } = await asAdmin((tx) =>
      tx.order.findUniqueOrThrow({ where: { id: order.orderId }, select: { paidAt: true } }),
    );
    const sent = await triedAgain(buyer.email, async () => {
      const res = await flows.post(`/api/returns/${card.id}/shipments`, {
        direction: 'to_buyer',
        carrier: 'DHL',
        trackingNumber: 'JD0146000900',
        shippedAt: new Date(paidAt!.getTime() + 1).toISOString(),
        items: [{ itemId: card.items[0]!.id, quantity: 1 }],
        cost: 5,
      });
      expect(res.statusCode).toBe(201);
    });
    expect(sent).toBe(1);
  });

  it('is sent again by the worker: the mail of a statement of the form accepted', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    const person = `form-${order.orderId}@example.com`;
    const returnId = await flows.formStatement(order.orderId, false, person);
    expect(await triedAgain(person, () => flows.acceptStatement(returnId))).toBe(1);
  });

  it('is sent again by the worker: the mail of a statement of the form another one took over', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    const person = `taken-${order.orderId}@example.com`;
    await flows.formStatement(order.orderId, false, person);
    expect(await triedAgain(person, () => flows.withdrawFromAccount(buyer, order.orderId))).toBe(1);
  });

  // the link "this is not me" is kept as a hash only: the mail tried again carries a new link that
  // works, so the owner still can bring the address back
  it('is sent again by the worker: the mail to the address before a change of the email, with a link that works', async () => {
    const person = await createUser({ password: 'pass-of-the-owner-1' });
    const session = await signIn(app, csrf, person);
    const newEmail = `moved-${person.id}@example.com`;
    const mails = watchMail();
    refuseMailTo(person.email);
    const asked = await app.inject({
      method: 'POST',
      url: '/api/users/me/email',
      headers: withCsrf(csrf, sessionCookie(session)),
      payload: { newEmail },
    });
    expect(asked.statusCode).toBe(200);
    const confirmed = await app.inject({
      method: 'POST',
      url: '/api/auth/email/confirm',
      headers: withCsrf(csrf),
      payload: { token: mailedToken(mails, '/account/email/confirm') },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(takeLogs({ msg: 'a mail of the change of the email was not sent' })).toHaveLength(1);
    acceptMailTo(person.email);

    const again = watchMail();
    await retryMoneyMails(logger().log, 20, later(2));
    const told = again.filter((mail) => mail.accepted && mail.to.includes(person.email));
    expect(told).toHaveLength(1);

    const undone = await app.inject({
      method: 'POST',
      url: '/api/auth/email/undo',
      headers: withCsrf(csrf),
      payload: { token: mailedToken(told, '/account/email/undo') },
    });
    expect(undone.statusCode).toBe(200);
    expect(
      (await logIn(app, csrf, { email: person.email, password: 'pass-of-the-owner-1' })).statusCode,
    ).toBe(200);
  });
});

// a mail of two people tried again reaches only the one it did not reach (a statement of the form
// of a third person: the contact got the confirmation, the owner of the account did not)
describe('the confirmation of a statement of the form to two people', () => {
  it('is tried again only for the one who did not get it', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    const person = `third-${order.orderId}@example.com`;
    const returnId = await flows.formStatement(order.orderId, false, person);

    const mails = watchMail();
    refuseMailTo(buyer.email);
    await sendReturnReceivedEmail(returnId, logger().log);
    acceptMailTo(buyer.email);
    await retryMoneyMails(logger().log, 20, later(2));
    await retryMoneyMails(logger().log, 20, later(600));

    const to = (address: string) =>
      mails.filter((mail) => mail.accepted && mail.to.includes(address)).length;
    expect(to(person)).toBe(1);
    expect(to(buyer.email)).toBe(1);
  });
});

// a mail taken off the queue by a server that stopped before it sent it comes back to the queue
// a mail owed stands in the queue from before its first try: a process that stops between the
// commit of what it tells and its send loses nothing (fable-recheck4, 12)
describe('a mail owed on its first try', () => {
  it('stands in the queue while it goes and leaves it once it went', async () => {
    const retry = { kind: 'payment.refunded', args: [refunded(900_008)] };
    const scoreOf = async () =>
      (await getRedis()).zScore(redisKeys.mailRetries, JSON.stringify([retry.kind, retry.args]));
    let during: number | null = null;

    await whileOwed(retry, async () => {
      during = await scoreOf();
    });

    expect(during).not.toBeNull();
    expect(await scoreOf()).toBeNull();
  });

  it('is sent by the worker when the process stopped before its send', async () => {
    // the hold of a send that never came to its end
    const retry = { kind: 'payment.refunded', args: [refunded(900_009)] };
    expect(await holdMailRetry(retry)).not.toBeNull();
    const queued = async () =>
      (await getRedis()).zScore(redisKeys.mailRetries, JSON.stringify([retry.kind, retry.args]));
    const ofOrder = (mails: { accepted: boolean }[]) =>
      mails.filter((mail) => mail.accepted && JSON.stringify(mail).includes('900009'));

    const mails = watchMail();
    await retryMoneyMails(logger().log, 20, later(1));
    const soon = ofOrder(mails).length;
    await retryMoneyMails(logger().log, 20, later(11));

    expect(soon).toBe(0);
    expect(ofOrder(mails)).toHaveLength(1);
    expect(await queued()).toBeNull();
  });
});

describe('a mail tried again by a server that stopped', () => {
  it('is sent by the next run after a while', async () => {
    refuseMail('orders');
    await sendPaymentRefundedEmail(refunded(900_003) as never, logger().log);
    acceptMail('orders');

    // taken for its try, never sent
    const taken = await takeDueMailRetries(20, later(2));
    expect(taken.some((retry) => JSON.stringify(retry.args).includes('900003'))).toBe(true);

    const mails = watchMail();
    const went = await retryMoneyMails(logger().log, 20, later(60));
    expect(went).toBeGreaterThanOrEqual(1);
    expect(mails.filter((mail) => mail.accepted && mail.to.includes(buyer.email))).toHaveLength(1);
  });
});

// the fourth check: a mail taken for its try that its sender did not queue again under the same
// key (it went for one person, the other is queued apart) leaves the queue; a sender that fails
// keeps no other mail of the run waiting
describe('a run of the mails tried again', () => {
  it('sends the confirmation of a statement to each person once, whatever key it was queued under', async () => {
    const product = await createProduct({ price: 10, stock: 5 });
    const order = await flows.shippedOrder(buyer, product, 1);
    const person = `both-${order.orderId}@example.com`;
    const returnId = await flows.formStatement(order.orderId, false, person);
    await queueMailRetry({ kind: 'return.received', args: [returnId] });

    const mails = watchMail();
    refuseMailTo(buyer.email);
    await retryMoneyMails(logger().log, 20, later(2));
    acceptMailTo(buyer.email);
    await retryMoneyMails(logger().log, 20, later(30));
    await retryMoneyMails(logger().log, 20, later(600));

    const to = (address: string) =>
      mails.filter((mail) => mail.accepted && mail.to.includes(address)).length;
    expect(to(person)).toBe(1);
    expect(to(buyer.email)).toBe(1);
  });

  // a sender that throws (a read of the database before its own try) failed the try: the mail is
  // queued again with one try more, the others of the run go on, and the last try is a line
  // mail.failed of the system log - never a mail forgotten without a trace
  it('goes on past a sender that fails, and tries the mail of that sender again until it is given up', async () => {
    await queueMailRetry({ kind: 'user.email_changed', args: ['no account 900007'] });
    refuseMail('orders');
    await sendPaymentRefundedEmail(refunded(900_006) as never, logger().log);
    acceptMail('orders');
    const before = (await failedLinesOf('user.email_changed')).length;
    const queued = async () =>
      (await (await getRedis()).zRange(redisKeys.mailRetries, 0, -1)).filter((member: string) =>
        member.includes('no account 900007'),
      );

    const mails = watchMail();
    const run = logger();
    await retryMoneyMails(run.log, 20, later(2));

    expect(mails.filter((mail) => mail.accepted && mail.to.includes(buyer.email))).toHaveLength(1);
    expect(run.errors.length).toBeGreaterThanOrEqual(1);
    expect(await queued()).toHaveLength(1);
    expect((await failedLinesOf('user.email_changed')).length).toBe(before);

    for (let i = 0; i < MAX_TRIES + 1; i++) {
      await retryMoneyMails(logger().log, 20, later(60 * 24 * (i + 1)));
    }

    expect(await queued()).toEqual([]);
    const lines = await failedLinesOf('user.email_changed');
    expect(lines).toHaveLength(before + 1);
    expect(lines.at(-1)).toMatchObject({ errorCode: 'MAIL_GIVEN_UP' });
  });
});

// decision 3 of the fourth check: the address and the name of a mail that did not go stay with its
// tries (about a week) and no longer; a deleted account takes its mails off the queue, all but the
// mail that tells it is deleted
describe('the address of a mail tried again', () => {
  it('leaves the queue with the account that is deleted, but in the mail of the deletion', async () => {
    const person = await createUser({ password: 'pass-of-the-gone-1' });
    const session = await signIn(app, csrf, person);
    refuseMail('orders');
    await sendPasswordChangedEmail(
      { userId: person.id, to: person.email, changedAt: new Date(), locale: 'en' },
      logger().log,
    );
    const redis = await getRedis();
    // the count of the tries of a mail is a key of its own, named by a hash of the mail
    const triesKeysOfPerson = (await redis.zRange(redisKeys.mailRetries, 0, -1))
      .filter((member: string) => member.includes(person.email))
      .map(
        (member: string) =>
          redisKeys.mailRetryTriesPrefix + createHash('sha256').update(member).digest('hex'),
      );
    expect(triesKeysOfPerson).toHaveLength(1);
    expect(await redis.exists(triesKeysOfPerson)).toBe(1);
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/users/me',
      headers: withCsrf(csrf, sessionCookie({ accessToken: session.accessToken })),
      payload: { password: 'pass-of-the-gone-1' },
    });
    acceptMail('orders');
    expect(deleted.statusCode).toBe(204);
    takeLogs({ msg: 'account deleted mail was not sent' });

    const queued = (await redis.zRange(redisKeys.mailRetries, 0, -1)).filter((member: string) =>
      member.includes(person.email),
    );
    expect(queued.map((member: string) => JSON.parse(member)[0])).toEqual(['user.deleted']);
    // the count of the tries of a mail that left goes with it
    expect(await redis.exists(triesKeysOfPerson)).toBe(0);
  });

  // a mail that was on its way when the account was deleted stands in the queue after it was
  // emptied: the mails of the safety of an account read the account again and never go to a deleted
  // one
  it('is not sent to an account deleted after it was queued', async () => {
    const person = await createUser({ password: 'pass-of-the-gone-2' });
    const session = await signIn(app, csrf, person);
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/users/me',
      headers: withCsrf(csrf, sessionCookie({ accessToken: session.accessToken })),
      payload: { password: 'pass-of-the-gone-2' },
    });
    expect(deleted.statusCode).toBe(204);
    await queueMailRetry({
      kind: 'user.password_changed',
      args: [{ userId: person.id, to: person.email, changedAt: new Date(), locale: 'en' }],
    });
    await queueMailRetry({
      kind: 'user.two_factor',
      args: [{ userId: person.id, to: person.email, kind: 'reset', at: new Date(), locale: 'en' }],
    });

    const mails = watchMail();
    await retryMoneyMails(logger().log, 20, later(2));

    expect(mails.filter((mail) => mail.to.includes(person.email))).toEqual([]);
    expect(
      (await (await getRedis()).zRange(redisKeys.mailRetries, 0, -1)).filter((member: string) =>
        member.includes(person.email),
      ),
    ).toEqual([]);
  });
});
