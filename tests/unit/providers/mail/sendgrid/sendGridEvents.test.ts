import { describe, expect, it } from '@jest/globals';

import { readSendGridEvents } from '@providers/mail/sendgrid/sendGridEvents.js';
import { readBuyerMailEvents } from '@services/email/buyerMails.js';

// What the Event Webhook of SendGrid tells of a mail of a buyer (decision 8 of the final check): a
// bounce or a drop (the mail did not arrive, for good: SendGrid reports a deferral apart and tries
// again itself), a delivery (the next mail of a kind reached the buyer), each with its time, and the
// text of the provider about why, without the address a mailbox often writes in it

const at = 1_788_000_000;

describe('readSendGridEvents: what a mail of a buyer needs', () => {
  it('keeps a delivery, with the time of the event', () => {
    const reading = readSendGridEvents([{ event: 'delivered', timestamp: at, mail: 'orderPaid' }])!;

    expect(reading.events).toEqual([
      expect.objectContaining({ kind: 'delivered', at: new Date(at * 1000) }),
    ]);
  });

  it('gives the text of a bounce without the address in it, and of a drop its reason', () => {
    const reading = readSendGridEvents([
      {
        event: 'bounce',
        timestamp: at,
        email: 'olena@example.com',
        reason:
          '550 5.1.1 <olena@example.com>: Recipient address rejected; mailbox Olena.K@mail.example.org',
      },
      { event: 'dropped', timestamp: at, reason: 'Bounced Address' },
      { event: 'deferred', timestamp: at, reason: '421 try later' },
    ])!;

    expect(reading.events.map((event) => [event.kind, event.reason])).toEqual([
      ['bounced', '550 5.1.1 <address>: Recipient address rejected; mailbox address'],
      ['dropped', 'Bounced Address'],
    ]);
    expect(reading.ignored).toBe(1);
  });

  it('cuts a long text, and has none for an event that gives none', () => {
    const reading = readSendGridEvents([
      { event: 'bounce', timestamp: at, reason: 'x'.repeat(2000) },
      { event: 'bounce' },
    ])!;

    expect(reading.events[0]!.reason).toHaveLength(300);
    expect(reading.events[1]).toMatchObject({ reason: null, at: null });
  });
});

describe('readBuyerMailEvents', () => {
  const read = (items: unknown[]) => readBuyerMailEvents(readSendGridEvents(items)!, 'test');
  const tags = { mail: 'orderPaid', orderId: '12', environment: 'test' };

  // an event without its time cannot be ordered with the others (a batch sent again): skipped, never
  // taken as now (the review of the last round of the logic)
  it('skips an event of a watched mail without its time', () => {
    const reading = read([
      { event: 'bounce', reason: 'gone', ...tags },
      { event: 'delivered', ...tags },
    ]);

    expect(reading).toEqual({ toApply: [], skipped: 2 });
  });

  it('takes the bounces, the drops and the deliveries of a mail whose bounce is watched', () => {
    expect(
      read([
        { event: 'bounce', timestamp: at, reason: 'gone', ...tags },
        {
          event: 'dropped',
          timestamp: at,
          reason: 'Bounced Address',
          mail: 'returnByShop',
          returnId: '7',
          environment: 'test',
        },
        { event: 'delivered', timestamp: at, ...tags },
      ]).toApply,
    ).toEqual([
      {
        orderId: 12,
        returnId: null,
        mail: 'orderPaid',
        event: 'bounced',
        reason: 'gone',
        at: new Date(at * 1000),
      },
      {
        orderId: null,
        returnId: 7,
        mail: 'returnByShop',
        event: 'bounced',
        reason: 'Bounced Address',
        at: new Date(at * 1000),
      },
      {
        orderId: 12,
        returnId: null,
        mail: 'orderPaid',
        event: 'delivered',
        reason: null,
        at: new Date(at * 1000),
      },
    ]);
  });

  it('leaves a complaint, a mail sent once, another environment, a newsletter and a mail of nothing alone', () => {
    const reading = read([
      { event: 'spamreport', timestamp: at, ...tags },
      { event: 'bounce', timestamp: at, mail: 'orderShipped', orderId: '12', environment: 'test' },
      { event: 'bounce', timestamp: at, ...tags, environment: 'prod' },
      { event: 'bounce', timestamp: at, campaignId: '1', recipientId: '2', environment: 'test' },
      { event: 'bounce', timestamp: at, mail: 'orderPaid', environment: 'test' },
      { event: 'bounce', timestamp: at, mail: 'orderPaid', orderId: '0', environment: 'test' },
    ]);

    expect(reading.toApply).toEqual([]);
    expect(reading.skipped).toBe(6);
  });
});
