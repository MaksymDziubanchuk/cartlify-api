import { createHmac } from 'node:crypto';

import env from '@config/env.js';
import { blocklistAddressOf } from '@helpers/newsletterTokens.js';
import { InternalError } from '@utils/errors.js';

// The address of a blocked account, deleted or not, as its row keeps it (users.blockedEmailHash):
// HMAC-SHA256, as hex, of the mailbox (blocklistAddressOf: the +tag cut, the dots of Gmail too, so
// the same mailbox written another way is the same address) with the secret of the blocklist of the
// newsletters under a purpose of its own, so the two lists never share a value. Without the secret a
// copy of the database tells nothing about whose address is kept; the row itself has no address any
// more. A registration and a change of an email ask the database with it (cartlify.email_held)
export function blockedEmailHashOf(email: string): string {
  if (!env.NEWSLETTER_BLOCK_SECRET) {
    throw new InternalError({ reason: 'NEWSLETTER_BLOCK_SECRET_REQUIRED' });
  }
  return createHmac('sha256', Buffer.from(env.NEWSLETTER_BLOCK_SECRET, 'base64'))
    .update(`account-block:${blocklistAddressOf(email)}`)
    .digest('hex');
}
