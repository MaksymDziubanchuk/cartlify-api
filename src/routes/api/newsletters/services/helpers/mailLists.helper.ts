import type { FastifyBaseLogger } from 'fastify';

import { mailProvider } from '@providers/mail/index.js';

// The owner of the address has proved it (an account with a verified email, signed in or having just
// verified it) and subscribed it: the address is taken off both lists of the newsletter stream at the
// mail provider, the bounces and the complaints. While it is on one the provider drops every mail to
// it, and the new subscription would be stopped or paused by its first campaign. Called after the
// subscription is committed; a removal that fails is only logged by the provider (never the address)
// and the subscription stands: the next step of the person asks the list again (a new subscription
// after a stop, the resume of a pause). The form never calls it: whoever types an address there has
// proved nothing. The two calls go to the provider at once, outside any transaction; neither throws
export async function clearListsForOwner(
  email: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<void> {
  await Promise.all([
    mailProvider.clearBounce(email, log),
    mailProvider.clearComplaint(email, log),
  ]);
}
