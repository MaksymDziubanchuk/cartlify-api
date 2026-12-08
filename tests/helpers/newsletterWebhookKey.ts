import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';

// The key pairs of the Event Webhooks of the two accounts of SendGrid, the newsletters and the
// orders (SendGrid signs its events with ECDSA over P-256; the app holds the public halves in
// SENDGRID_NEWSLETTER_WEBHOOK_KEY and SENDGRID_WEBHOOK_KEY, base64 of the DER SPKI). The tests make a pair of their own when a test file starts: tests/setup/isolateEnv.ts puts
// the public half in the env, and this file signs events with the private half the way SendGrid
// signs them. The private half exists in the memory of the test file only: it is no file of the
// repository, no env variable, and the app never sees it.
type Pair = { publicKey: string; privateKey: KeyObject };

// on the global of the test file and not in a variable of the module: jest.resetModules() gives a
// fresh copy of this file, which must find the pair the env already holds the public half of
const SLOTS = {
  newsletter: Symbol.for('cartlify.tests.newsletterWebhookKey'),
  orders: Symbol.for('cartlify.tests.ordersWebhookKey'),
} as const;
type Account = keyof typeof SLOTS;
const holder = globalThis as unknown as Record<symbol, Pair | undefined>;

function pair(account: Account = 'newsletter'): Pair {
  const slot = SLOTS[account];
  if (!holder[slot]) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    holder[slot] = {
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      privateKey,
    };
  }

  return holder[slot];
}

// the value of SENDGRID_NEWSLETTER_WEBHOOK_KEY in the tests
export const newsletterWebhookPublicKey = (): string => pair().publicKey;

// the value of SENDGRID_WEBHOOK_KEY in the tests: the Event Webhook of the account of the orders
export const ordersWebhookPublicKey = (): string => pair('orders').publicKey;

// The signature SendGrid sends in X-Twilio-Email-Event-Webhook-Signature: ECDSA with SHA-256 over
// the timestamp (X-Twilio-Email-Event-Webhook-Timestamp) followed by the raw body, the DER
// signature in base64
export function signNewsletterWebhook(timestamp: string, rawBody: string | Buffer): string {
  const signer = createSign('SHA256');
  signer.update(timestamp);
  signer.update(rawBody);

  return signer.sign(pair().privateKey).toString('base64');
}

// the same signature by the account of the orders
export function signOrdersWebhook(timestamp: string, rawBody: string | Buffer): string {
  const signer = createSign('SHA256');
  signer.update(timestamp);
  signer.update(rawBody);

  return signer.sign(pair('orders').privateKey).toString('base64');
}
