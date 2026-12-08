import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';

import { ORDER_NOTICE_LABELS } from '@routes/api/orders/services/helpers/orderNotices.helper.js';
import { MAIL_DELIVERY } from '@services/email/mailKinds.js';

// The one list of how the shop sends each mail (decision 8 of the final check): one try, a retry
// until it went (the queue of the mails owed), or a retry and the watch of a bounce (the provider took
// it and the mailbox gave it back: the order or the statement keeps it, the admins are alerted). A
// mail without a place in the list does not pass: every template, every notice of an order

const TEMPLATES = 'src/services/email/templates';

function filesOf(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesOf(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

// the kinds of mails the templates make: the name of each template, a notice of an order each kind
const templateKinds = filesOf(TEMPLATES)
  .filter((file) => file.endsWith('.template.ts'))
  .map((file) => file.replace(/\\/g, '/').split('/').at(-1)!.replace('.template.ts', ''))
  .flatMap((name) =>
    name === 'orderNotice'
      ? Object.keys(ORDER_NOTICE_LABELS).map((kind) => `orderNotice.${kind}`)
      : [name],
  );

// the sources of the app that send a mail of the stream of the orders, without their spaces, as the
// formatter may break a call: a kind is named in the one that sends it (mail: '<kind>', or the kind
// given to the helper of a file that sends several)
const sources = filesOf('src')
  .map((file) => readFileSync(file, 'utf8').replace(/\s+/g, ''))
  .filter((text) => text.includes('awaitsendEmail('));

// the mails of the stream of the newsletters (sendNewsletterEmail): the campaigns have their own
// table of recipients, whose bounces stop the subscription; the confirmations of the form go once
const NEWSLETTER_STREAM = ['campaign', 'subscriptionConfirm', 'subscriptionAlready'];

const kindsOf = (delivery: string) =>
  Object.entries(MAIL_DELIVERY)
    .filter(([, how]) => how === delivery)
    .map(([kind]) => kind);

describe('the list of how each mail is sent', () => {
  it('gives every mail of the templates a place, and no place to a mail that is none', () => {
    expect(Object.keys(MAIL_DELIVERY).sort()).toEqual([...templateKinds].sort());
  });

  it('sends the mails of the decision as it says', () => {
    expect(kindsOf('tracked').sort()).toEqual(
      [
        'orderPaid',
        'orderReceipt',
        'orderPaymentRefunded',
        'orderPaymentRefundFailed',
        'orderPaymentRefundOutside',
        'orderCompensationSent',
        'orderCancelledRefunded',
        'orderCancelledByBank',
        'returnReceived',
        'returnAccepted',
        'returnByShop',
        'returnChanged',
        'returnSplit',
        'returnSentBack',
        'returnRefunded',
        'returnRefundFailed',
        'returnReimbursed',
        'returnClosed',
        'orderNotice.pickup_ready',
        'orderNotice.pickup_reminder',
      ].sort(),
    );
    expect(kindsOf('retried').sort()).toEqual(
      [
        'accountBlocked',
        'accountDeleted',
        'passwordChanged',
        'emailChange',
        'twoFactorNotice',
      ].sort(),
    );
    expect(MAIL_DELIVERY.campaign).toBe('newsletter');
    for (const kind of NEWSLETTER_STREAM.slice(1))
      expect([kind, MAIL_DELIVERY[kind as 'campaign']]).toEqual([kind, 'once']);
  });

  // a mail of the stream of the orders names its kind where it is sent (the type of sendEmail asks
  // for it, and for the order or the statement of a mail whose bounce is watched)
  it.each(
    Object.keys(MAIL_DELIVERY).filter(
      (kind) => !kind.startsWith('orderNotice.') && !NEWSLETTER_STREAM.includes(kind),
    ),
  )('%s: is sent somewhere under its name', (kind) => {
    expect(sources.some((text) => text.includes(`'${kind}'`))).toBe(true);
  });

  // a mail tried again until it went stands in the queue of the mails owed where it is sent (the
  // mail of the payment has a mark of its own on the order, paidMailAt, that the worker follows)
  it.each(
    [...kindsOf('retried'), ...kindsOf('tracked')].filter((k) => !k.startsWith('orderNotice.')),
  )('%s: is tried again until it went', (kind) => {
    const senders = sources.filter((text) => text.includes(`'${kind}'`));

    expect(
      senders.some((text) => text.includes('queueDutyMail(') || text.includes('paidMailAt')),
    ).toBe(true);
  });

  // the notices of a pickup are tried again, the other notices of an order go once
  it('tries the notices of a pickup again, from the sender of the notices', () => {
    const sender = readFileSync(
      'src/routes/api/orders/services/helpers/sendOrderNoticeEmail.helper.ts',
      'utf8',
    ).replace(/\s+/g, '');

    expect(sender).toContain('queueDutyMail(');
    expect(sender).toContain("kind:'order.notice'");
  });
});
