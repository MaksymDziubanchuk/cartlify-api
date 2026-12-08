import { currentAutomation, writeSystemFailure, type SystemLine } from '@db/systemLog.helper.js';
import type { SystemSource } from '@config/journalEvents.js';
import { failureOf } from '@helpers/failureOf.js';
import {
  forgetMailRetry,
  holdMailRetry,
  queueMailRetry,
  releaseMailHold,
  type MailRetry,
} from '@redis/mailRetries.js';

// The mails the shop owes a person by law, or about their money: the confirmation that a statement
// of withdrawal was received (Directive 2011/83/EU, art. 11(3)), the mail of a statement the system
// made, the mails about money given back. One that did not go is queued for another try by the
// worker of the money, for about a week (src/redis/mailRetries.ts). When it cannot be queued (Redis
// is not there) or its tries ended, nothing would send it any more: a line mail.failed of the system
// log says so, and the alert automation_failed counts it, so a person tells the buyer another way.
// The line is the worker's whose tries they are, whoever started the mail

type Log = { error: (obj: unknown, msg?: string) => void };

// what the mail is about: the order or nothing the log has a kind for, and the statement of return
// when it is one's (the line names it among its changes)
export type DutyMailAbout = {
  entityType: SystemLine['entityType'];
  entityId: number | null;
  returnId?: number;
};

const CODES = { given_up: 'MAIL_GIVEN_UP', no_redis: 'MAIL_RETRY_NOT_QUEUED' } as const;

// the source of a line mail.failed: the automation that runs, else the worker of the money
export const mailFailedSource = (): SystemSource => currentAutomation() ?? 'worker.money_refund';

// the line mail.failed about a mail of a kind
export const mailFailedLine = (kind: string, about: DutyMailAbout): SystemLine => ({
  entityType: about.entityType,
  entityId: about.entityId,
  action: 'OTHER',
  event: 'mail.failed',
  changes: [
    { field: 'mail', old: null, new: kind },
    ...(about.returnId !== undefined
      ? [{ field: 'returnId', old: null, new: about.returnId }]
      : []),
  ],
});

// a line mail.failed about a mail nothing sends any more; whether it was written
async function writeMailFailed(
  kind: string,
  about: DutyMailAbout,
  code: (typeof CODES)[keyof typeof CODES],
  log: Log,
): Promise<boolean> {
  try {
    await writeSystemFailure(mailFailedLine(kind, about), code, mailFailedSource());
    return true;
  } catch (err) {
    log.error({ ...failureOf(err), kind }, 'a mail given up was not written to the system log');
    return false;
  }
}

// sends a mail owed while it stands in the queue of the mails tried again: from before its first try
// to its end, so a process that stops between the commit of what it tells and the send loses nothing
// (the worker sends it after a while). The sender queues it again itself when the try fails; a
// sender that throws leaves the hold for the worker. Redis that is not there holds nothing: a failed
// try is then a line mail.failed (queueDutyMail)
export async function whileOwed(retry: MailRetry, send: () => Promise<void>): Promise<void> {
  const held = await holdMailRetry(retry).catch(() => null);
  await send();
  if (held !== null) await releaseMailHold(retry, held).catch(() => undefined);
}

export async function queueDutyMail(
  retry: MailRetry,
  about: DutyMailAbout,
  log: Log,
): Promise<void> {
  const outcome = await queueMailRetry(retry).catch(() => 'no_redis' as const);
  if (outcome === 'queued') return;
  // the line first: a mail given up leaves the queue only once the line says so (one not written
  // stays, the next run writes it)
  const written = await writeMailFailed(retry.kind, about, CODES[outcome], log);
  if (written && outcome === 'given_up') await forgetMailRetry(retry).catch(() => undefined);
}
