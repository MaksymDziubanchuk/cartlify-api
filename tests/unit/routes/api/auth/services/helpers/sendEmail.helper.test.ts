import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { rejectedBy } from '../../../../../../helpers/errors.js';
import { jsonResponse, stubFetch, textResponse } from '../../../../../../helpers/fetchStub.js';
import { importWithEnv } from '../../../../../../helpers/freshImport.js';

type Mailer = typeof import('@routes/api/auth/services/helpers/sendEmail.helper.js');
type SendEmailInput =
  import('@routes/api/auth/services/helpers/sendEmail.helper.js').SendEmailInput;

const SPECIFIER = '@routes/api/auth/services/helpers/sendEmail.helper.js';

// synthetic mail settings, the module reads them at import
const CONFIG = {
  SENDGRID_API_KEY: 'SG.test-sendgrid-key',
  EMAIL_FROM: 'shop@cartlify.test',
};

// the data of the shop, read at request time, not at import (@config/shopSettings.js)
const SETTINGS = { emailFromName: '', emailReplyTo: 'help@cartlify.test', shopName: 'Cartlify' };

const message: SendEmailInput = {
  mail: 'verifyEmail',
  to: '  buyer@cartlify.test ',
  subject: ' Your order ',
  text: ' Thank you! ',
};

let mailer: Mailer;

beforeAll(async () => {
  mailer = await importWithEnv<Mailer>(SPECIFIER, CONFIG, { shopSettings: SETTINGS });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const sentPayload = (body: string) => JSON.parse(body) as Record<string, any>;

describe('sendEmail', () => {
  it.each([
    ['SENDGRID_API_KEY', { reason: 'MAIL_PROVIDER_NOT_CONFIGURED', stream: 'orders' }],
    ['EMAIL_FROM', { reason: 'EMAIL_FROM_REQUIRED' }],
  ])('refuses to send without %s and calls nobody', async (key, details) => {
    const unconfigured = await importWithEnv<Mailer>(
      SPECIFIER,
      { ...CONFIG, [key]: '' },
      { shopSettings: SETTINGS },
    );
    const calls = stubFetch(() => textResponse('', 202));

    expect(await rejectedBy(() => unconfigured.sendEmail(message))).toMatchObject({
      statusCode: 500,
      details,
    });
    expect(calls).toHaveLength(0);
  });

  // emailReplyTo comes from the data of the shop now, not an env variable
  it('refuses to send without a reply-to address, and calls nobody', async () => {
    const unconfigured = await importWithEnv<Mailer>(SPECIFIER, CONFIG, {
      shopSettings: { ...SETTINGS, emailReplyTo: '' },
    });
    const calls = stubFetch(() => textResponse('', 202));

    expect(await rejectedBy(() => unconfigured.sendEmail(message))).toMatchObject({
      statusCode: 500,
      details: { reason: 'EMAIL_REPLY_TO_REQUIRED' },
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['address', { to: '  ' }, 'EMAIL_TO_REQUIRED'],
    ['subject', { subject: '' }, 'EMAIL_SUBJECT_REQUIRED'],
    ['text', { text: ' \n ' }, 'EMAIL_TEXT_REQUIRED'],
  ])('refuses a mail without an %s as a server error', async (_case, patch, reason) => {
    const calls = stubFetch(() => textResponse('', 202));

    // the address comes from the database, subject and text from a template: our bug
    expect(await rejectedBy(() => mailer.sendEmail({ ...message, ...patch }))).toMatchObject({
      statusCode: 500,
      details: { reason },
    });
    expect(calls).toHaveLength(0);
  });

  it('posts the mail to sendgrid with the key of the orders', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    expect(await mailer.sendEmail(message)).toEqual({});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'https://api.sendgrid.com/v3/mail/send',
      method: 'POST',
      headers: {
        authorization: `Bearer ${CONFIG.SENDGRID_API_KEY}`,
        'content-type': 'application/json',
      },
    });
  });

  it('sends trimmed fields from our address, with replies going to support', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await mailer.sendEmail(message);

    expect(sentPayload(calls[0]!.body)).toMatchObject({
      personalizations: [{ to: [{ email: 'buyer@cartlify.test' }] }],
      from: { email: CONFIG.EMAIL_FROM, name: 'Cartlify' },
      reply_to: { email: SETTINGS.emailReplyTo, name: 'Cartlify' },
      subject: 'Your order',
      content: [
        { type: 'text/plain', value: 'Thank you!' },
        { type: 'text/html', value: '<p>Thank you!</p>' },
      ],
    });
  });

  // links in transactional mail carry one-time tokens, tracking would rewrite them
  it('turns every kind of tracking off', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await mailer.sendEmail(message);

    expect(sentPayload(calls[0]!.body).tracking_settings).toEqual({
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
      subscription_tracking: { enable: false },
      ganalytics: { enable: false },
    });
  });

  // the kind of the mail comes back with its events (decision 8 of the final check); a mail whose
  // bounce is watched names its order or statement, never an address
  it('tags a mail with its kind, and a mail whose bounce is watched with its order or statement', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await mailer.sendEmail(message);
    await mailer.sendEmail({ ...message, mail: 'orderPaid', about: { orderId: 12 } });
    await mailer.sendEmail({ ...message, mail: 'returnClosed', about: { returnId: 7 } });

    expect(calls.map((call) => sentPayload(call.body).custom_args)).toEqual([
      { mail: 'verifyEmail', environment: 'test' },
      { mail: 'orderPaid', orderId: '12', environment: 'test' },
      { mail: 'returnClosed', returnId: '7', environment: 'test' },
    ]);
  });

  it('escapes the text when it builds the html part itself', async () => {
    const calls = stubFetch(() => textResponse('', 202));

    await mailer.sendEmail({ ...message, text: '<b>Tom & Jerry</b>' });

    expect(sentPayload(calls[0]!.body).content[1].value).toBe(
      '<p>&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;</p>',
    );
  });

  it('keeps html it was given and the attachments, and leaves out an empty attachment list', async () => {
    const calls = stubFetch(() => textResponse('', 202));
    const terms = { content: 'aGk=', type: 'text/plain', filename: 'terms.txt' };

    await mailer.sendEmail({ ...message, html: '<h1>Hi</h1>', attachments: [terms] });
    await mailer.sendEmail({ ...message, attachments: [] });

    expect(sentPayload(calls[0]!.body)).toMatchObject({
      content: [{}, { value: '<h1>Hi</h1>' }],
      attachments: [{ ...terms, disposition: 'attachment' }],
    });
    expect(sentPayload(calls[1]!.body)).not.toHaveProperty('attachments');
  });

  it('reports a refusal from sendgrid with its status and answer', async () => {
    const answer = { errors: [{ message: 'The from address does not match a verified Sender' }] };
    stubFetch(() => jsonResponse(answer, 403));

    expect(await rejectedBy(() => mailer.sendEmail(message))).toMatchObject({
      statusCode: 500,
      details: { reason: 'MAIL_PROVIDER_REFUSED' },
      cause: { status: 403, body: answer },
    });
  });

  it('keeps a plain text refusal too', async () => {
    stubFetch(() => textResponse('Service Unavailable', 503));

    expect(await rejectedBy(() => mailer.sendEmail(message))).toMatchObject({
      cause: { status: 503, body: 'Service Unavailable' },
    });
  });

  it('keeps an empty refusal as an empty text', async () => {
    stubFetch(
      () => new Response('', { status: 401, headers: { 'content-type': 'application/json' } }),
    );

    expect(await rejectedBy(() => mailer.sendEmail(message))).toMatchObject({
      cause: { status: 401, body: '' },
    });
  });

  // the raw text is what tells why the provider refused
  it('keeps the raw text of a refusal that says json but is not', async () => {
    stubFetch(
      () =>
        new Response('{"errors": [', {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );

    expect(await rejectedBy(() => mailer.sendEmail(message))).toMatchObject({
      cause: { status: 400, body: '{"errors": [' },
    });
  });

  it('reports a network failure', async () => {
    const failure = new TypeError('fetch failed');
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(failure);

    expect(await rejectedBy(() => mailer.sendEmail(message))).toMatchObject({
      statusCode: 500,
      details: { reason: 'MAIL_PROVIDER_UNREACHABLE' },
      cause: failure,
    });
  });

  it('gives up after 7 seconds without an answer', async () => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })),
          );
        }),
    );

    let settled = false;
    const sending = mailer.sendEmail(message).finally(() => {
      settled = true;
    });
    sending.catch(() => undefined);

    await jest.advanceTimersByTimeAsync(6999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    expect(await rejectedBy(() => sending)).toMatchObject({
      details: { reason: 'MAIL_PROVIDER_UNREACHABLE' },
    });
  });

  it('leaves no timer behind after an answer', async () => {
    jest.useFakeTimers();
    stubFetch(() => textResponse('', 202));

    await mailer.sendEmail(message);

    expect(jest.getTimerCount()).toBe(0);
  });
});
