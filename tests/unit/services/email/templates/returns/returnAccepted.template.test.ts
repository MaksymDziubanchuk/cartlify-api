import { describe, expect, it } from '@jest/globals';

import {
  buildReturnAcceptedTemplate,
  type ReturnAcceptedTemplateArgs,
} from '@services/email/templates/returns/returnAccepted.template.js';

// the mail to the person of a statement of the form without the code that an admin accepted: the
// units, what comes next, the last day to send the goods counted from the acceptance, no link

const accepted = (
  overrides: Partial<ReturnAcceptedTemplateArgs> = {},
): ReturnAcceptedTemplateArgs => ({
  locale: 'en',
  orderId: 42,
  code: 'W42-1',
  items: [{ name: 'Desk lamp', quantity: 2 }],
  statedAt: new Date('2026-11-02T10:05:00Z'),
  beforeShipment: false,
  returnAddress: 'Calle de la Paz 1, 46003 Valencia',
  sendBy: new Date('2026-11-20T09:00:00Z'),
  shippingPaidBy: 'buyer',
  supportEmail: 'support@shop.example.com',
  timeZone: 'Europe/Madrid',
  userName: 'Anna Koval',
  ...overrides,
});

describe('buildReturnAcceptedTemplate', () => {
  it('names the order and the statement in the subject and says the statement is accepted', () => {
    const { subject, text, html } = buildReturnAcceptedTemplate(accepted());

    expect(subject).toBe('Cartlify — Withdrawal from order #42 accepted (W42-1)');
    expect(text).toContain('Statement W42-1.');
    expect(text).toContain('Hi Anna Koval,');
    expect(text).toContain('and accepted it.');
    expect(text).toContain('(Europe/Madrid)');
    expect(text).toContain('- Desk lamp x 2');
    expect(html).toContain('Desk lamp');
  });

  it('tells where to send the goods, by when, who pays, and to write the carrier and the number', () => {
    const { text } = buildReturnAcceptedTemplate(accepted());

    expect(text).toContain('Please send the goods back to us.');
    expect(text).toContain('Send them to: Calle de la Paz 1, 46003 Valencia');
    expect(text).toContain('Send them back by 20 November 2026.');
    expect(text).toContain('You pay the carrier for sending them back.');
    expect(text).toContain('write to us with the carrier and the number of the parcel');
  });

  it('asks for nothing to be sent when the goods stayed with the shop', () => {
    const { text } = buildReturnAcceptedTemplate(accepted({ beforeShipment: true }));

    expect(text).toContain('Your order had not been sent, so the goods stay with us.');
    expect(text).not.toContain('Send them');
    expect(text).not.toContain('the carrier and the number');
  });

  it('links no order and no page: the account of the order may be gone', () => {
    const { text, html } = buildReturnAcceptedTemplate(accepted());

    expect(text).not.toContain('/orders/42');
    expect(html).not.toContain('/orders/42');
  });

  it('is written in the language asked', () => {
    expect(buildReturnAcceptedTemplate(accepted({ locale: 'es' })).subject).toBe(
      'Cartlify — Desistimiento del pedido #42 aceptado (W42-1)',
    );
  });

  it('needs the units', () => {
    expect(() => buildReturnAcceptedTemplate(accepted({ items: [] }))).toThrow(
      'ORDER_ITEMS_REQUIRED',
    );
  });
});
