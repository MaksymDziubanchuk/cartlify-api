import env from '@config/env.js';
import { normalizeEmail } from '@helpers/newsletterTokens.js';
import { SENDGRID_TIMEOUT_MS } from './sendGridClient.js';

import type { FastifyBaseLogger } from 'fastify';

const SUPPRESSION_URL = 'https://api.sendgrid.com/v3/suppression';

// The two lists of the newsletter account of SendGrid the app takes an address off, with the words
// its warning names each by. While an address is on one SendGrid drops every mail to it (a mail that
// goes past the list aside, sendGrid.provider.ts)
const LISTS = {
  // the addresses that reported a mail as spam
  spam_reports: 'spam report',
  // the addresses that did not exist when SendGrid mailed them
  bounces: 'bounce',
} as const;

type SuppressionList = keyof typeof LISTS;

// Takes an address off a list of the newsletter account (DELETE /v3/suppression/<list>/<email>),
// with the key of the newsletters, the account that holds the lists. True when the address is clear
// (removed, or it was not on the list); false when it could not be done. It never throws: a failed
// removal must not undo what the person did (a resume, a subscription), and the warning tells the
// maintainer. The warning holds the reason and the status only, never the key, the address or the
// request, which names the address.
async function clearSuppression(
  list: SuppressionList,
  email: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<boolean> {
  const failed = (reason: string, extra: Record<string, unknown> = {}): false => {
    log.warn({ reason, ...extra }, `${LISTS[list]} of the newsletter account was not cleared`);
    return false;
  };

  const key = env.SENDGRID_NEWSLETTER_API_KEY;
  if (!key) return failed('NO_KEY');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SENDGRID_TIMEOUT_MS);

  try {
    // no redirect: the request holds the key, it goes to SendGrid and nowhere else
    const res = await fetch(
      `${SUPPRESSION_URL}/${list}/${encodeURIComponent(normalizeEmail(email))}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
        redirect: 'error',
      },
    );

    // 404: the address is not on the list, which is what was asked for
    if (res.ok || res.status === 404) return true;

    return failed('REFUSED', { status: res.status });
  } catch {
    // the error of fetch may quote the address it called, and the logger must not see it
    return failed(controller.signal.aborted ? 'TIMEOUT' : 'REQUEST_FAILED');
  } finally {
    clearTimeout(timeout);
  }
}

// the list of spam reports: the person restored a subscription a complaint paused, or the owner of
// the address subscribed it
export function clearSpamReport(
  email: string,
  log: Pick<FastifyBaseLogger, 'warn'>,
): Promise<boolean> {
  return clearSuppression('spam_reports', email, log);
}

// the list of bounces: the owner of the address subscribed it
export function clearBounce(email: string, log: Pick<FastifyBaseLogger, 'warn'>): Promise<boolean> {
  return clearSuppression('bounces', email, log);
}
