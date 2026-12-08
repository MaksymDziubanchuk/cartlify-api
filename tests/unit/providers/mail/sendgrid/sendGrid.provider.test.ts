import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { stubFetch, textResponse } from '../../../../helpers/fetchStub.js';
import { importWithEnv } from '../../../../helpers/freshImport.js';

import type { OutgoingMail } from '@providers/mail/index.js';

type Module = typeof import('@providers/mail/sendgrid/sendGrid.provider.js');

const SPECIFIER = '@providers/mail/sendgrid/sendGrid.provider.js';

const CONFIG = {
  SENDGRID_API_KEY: 'SG.key-of-the-orders',
  SENDGRID_NEWSLETTER_API_KEY: 'SG.key-of-the-newsletters',
};

let provider: Module['sendGridProvider'];

beforeAll(async () => {
  provider = (await importWithEnv<Module>(SPECIFIER, CONFIG)).sendGridProvider;
});

afterEach(() => {
  jest.restoreAllMocks();
});

const mailTo = (over: Partial<OutgoingMail> = {}): OutgoingMail => ({
  to: 'anna@cartlify.test',
  from: { email: 'news@mail.cartlify.test', name: 'Cartlify News' },
  subject: 'Confirm',
  text: 'Confirm the subscription.',
  html: '<p>Confirm the subscription.</p>',
  ...over,
});

const payloadOf = (body: string) => JSON.parse(body) as Record<string, unknown>;

// The lists of the account SendGrid drops a mail by (bounces, spam reports, unsubscribes): a mail
// goes past none of them, but for the one that asks to reach an address that bounced
describe('the request of a mail to SendGrid and the lists of the account', () => {
  it('goes past the list of bounces only, for a mail that asks to reach a bounced address', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await provider.send('newsletter', mailTo({ reachBounced: true }));

    // not bypass_spam_management, not bypass_list_management: the complaints still hold
    expect(payloadOf(calls[0]!.body).mail_settings).toEqual({
      bypass_bounce_management: { enable: true },
    });
  });

  it('goes past no list for any other mail, of either stream', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await provider.send('newsletter', mailTo());
    await provider.send('newsletter', mailTo({ reachBounced: false }));
    await provider.send(
      'orders',
      mailTo({ from: { email: 'orders@cartlify.test', name: 'Shop' } }),
    );

    expect(calls).toHaveLength(3);
    for (const call of calls) expect(payloadOf(call.body)).not.toHaveProperty('mail_settings');
  });
});
