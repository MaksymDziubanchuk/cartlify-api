import { ENVIRONMENT_NAME } from '@config/environment.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { writeSystemLog } from '@db/systemLog.helper.js';
import { MAX_ID } from '@schemas/idPathParam.js';
import type { MailEventsReading } from '@providers/mail/index.js';

import { isTrackedMail, type MailAbout, type MailKind } from './mailKinds.js';

// The mails of a buyer whose bounce is watched (decision 8 of the final check, mailKinds.ts): what a
// mail of the stream of the orders carries for its events (its kind, its order or statement, the
// environment that sent it; never an address), and what the Event Webhook of the provider brings
// back of it. The webhooks of dev and prod hear every event of their accounts (the newsletters, the
// mails of the other environment): an event counts only when it carries the tags of a watched mail
// of this environment. The order or the statement keeps a bounce (orders.bouncedMails,
// returns.bouncedMails, db/05 apply_buyer_mail_event): the kind, when, the text of the provider; a
// delivery of the same kind afterwards forgets it

const MAIL = 'mail';
const ORDER = 'orderId';
const RETURN = 'returnId';
const ENVIRONMENT = 'environment';

// the tags of a mail of the stream of the orders, as text: its kind and the environment, and for a
// mail whose bounce is watched its order or statement
export const buyerMailTagsOf = (mail: MailKind, about?: MailAbout): Record<string, string> => ({
  [MAIL]: mail,
  ...(about && isTrackedMail(mail)
    ? 'orderId' in about
      ? { [ORDER]: String(about.orderId) }
      : { [RETURN]: String(about.returnId) }
    : {}),
  [ENVIRONMENT]: ENVIRONMENT_NAME,
});

// what the database applies: a mail that did not arrive (bounced: a bounce or a drop of the
// provider), or one of its kind that did (delivered)
export type BuyerMailEvent = {
  orderId: number | null;
  returnId: number | null;
  mail: string;
  event: 'bounced' | 'delivered';
  reason: string | null;
  at: Date;
};

export type ReadBuyerMailEvents = { toApply: BuyerMailEvent[]; skipped: number };

const idOf = (value: unknown): number | null => {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= MAX_ID ? id : null;
};

// the events of the batch that are of a watched mail of a buyer of this environment; a complaint
// (the mail arrived) is none of them
export function readBuyerMailEvents(
  reading: MailEventsReading,
  environment: string = ENVIRONMENT_NAME,
): ReadBuyerMailEvents {
  const read: ReadBuyerMailEvents = { toApply: [], skipped: 0 };

  for (const { kind, tags, reason, at } of reading.events) {
    const mail = tags[MAIL];
    const orderId = idOf(tags[ORDER]);
    const returnId = idOf(tags[RETURN]);
    const watched =
      typeof mail === 'string' &&
      isTrackedMail(mail) &&
      tags[ENVIRONMENT] === environment &&
      (orderId === null) !== (returnId === null) &&
      kind !== 'complained';
    // an event without its time cannot be ordered with the others (a batch sent again, item 9 of
    // the last round of the logic): it is skipped, never taken as now
    if (!watched || at === null) {
      read.skipped += 1;
      continue;
    }
    read.toApply.push({
      orderId,
      returnId,
      mail,
      event: kind === 'delivered' ? 'delivered' : 'bounced',
      reason: kind === 'delivered' ? null : reason,
      at,
    });
  }

  return read;
}

// one event, in a transaction of its own as the system: the order or the statement keeps the
// bounce, or forgets the bounces of the kind a delivery came after; a line of the system log for
// what changed. The answer: whether it changed something, unknown when there is no such order or
// statement
export async function applyBuyerMailEvent(
  event: BuyerMailEvent,
): Promise<'applied' | 'unchanged' | 'unknown'> {
  return tx(async (db) => {
    await setAdminContext(db);
    const at = event.at.toISOString().slice(0, 23);
    const [row] = await db.$queryRaw<{ result: 'applied' | 'unchanged' | 'unknown' }[]>`
      select cartlify.apply_buyer_mail_event(
        ${event.orderId}::int, ${event.returnId}::int, ${event.mail}::text, ${event.event}::text,
        ${event.reason}::text, ${at}::timestamp
      ) as result`;
    const result = row!.result;
    if (result !== 'applied') return result;

    // the line is about the order, the statement named among its changes
    const orderId =
      event.orderId ??
      (
        await db.orderReturn.findUniqueOrThrow({
          where: { id: event.returnId! },
          select: { orderId: true },
        })
      ).orderId;
    await writeSystemLog(db, {
      entityType: 'order',
      entityId: orderId,
      action: 'OTHER',
      event: event.event === 'bounced' ? 'mail.bounced' : 'mail.bounce_cleared',
      changes: [
        { field: 'mail', old: null, new: event.mail },
        ...(event.returnId !== null ? [{ field: 'returnId', old: null, new: event.returnId }] : []),
        ...(event.reason !== null ? [{ field: 'reason', old: null, new: event.reason }] : []),
      ],
    });
    return result;
  });
}
