import { Prisma } from '@prisma/client';

import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import { isDeletedEmail } from '@helpers/deletedEmail.js';
import { failureOf } from '@helpers/failureOf.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { returnCodeOf } from '@helpers/returns.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { buildReturnChangedTemplate } from '@services/email/templates/returns/returnChanged.template.js';

import type { ReturnMailLogger } from './sendReturnByShopEmail.helper.js';

// the statements of the form without the code of an order that gave units up in this transaction:
// create_return of a statement of the account or of the code marks the rows it took over with the
// code stated_again and the moment of the transaction
export async function manualStatementsTakenOf(
  db: Prisma.TransactionClient,
  orderId: number,
): Promise<number[]> {
  const rows = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
    select distinct r.id
    from cartlify.returns as r
    join cartlify.return_items as i on i."returnId" = r.id
    where r."orderId" = ${orderId}::int
      and r.source = 'form_manual'
      and i."refusedCode" = 'stated_again'
      and i."goodsSetAt" = (now() at time zone 'UTC')::timestamp(3)
    order by r.id
  `);
  return rows.map((row) => row.id);
}

// the statement as the mail tells it; read after the commit, as the system
function loadReturn(returnId: number) {
  return tx(async (tx) => {
    await setAdminContext(tx);

    const row = await tx.orderReturn.findUnique({
      where: { id: returnId },
      select: {
        orderId: true,
        number: true,
        basis: true,
        contactName: true,
        contactEmail: true,
        items: { select: { money: true } },
      },
    });
    return row;
  });
}

// mails the person of a statement of the form without the code that its units are handled in another
// statement of the order (one of the buyer took them over): not who made it and not the units, the
// person of the form may not be the buyer. The new statement is kept before this runs; a mail that
// fails is logged and tried again by the worker of the money (services/email/mailDuty.ts)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendReturnChangedEmail(
  returnId: number,
  log: ReturnMailLogger,
): Promise<void> {
  await whileOwed({ kind: 'return.changed', args: [returnId] }, () =>
    sendReturnChangedEmailOnce(returnId, log),
  );
}

async function sendReturnChangedEmailOnce(returnId: number, log: ReturnMailLogger): Promise<void> {
  try {
    const row = await loadReturn(returnId);

    if (!row) {
      log.warn({ returnId }, 'return mail skipped: the statement is gone');
      return;
    }
    // the address of a deleted account leads nowhere: no mail
    if (isDeletedEmail(row.contactEmail)) return;

    const { subject, text, html } = buildReturnChangedTemplate({
      appName: shopSettings().shopName,
      orderId: row.orderId,
      code: returnCodeOf(row.basis, row.orderId, row.number),
      // nothing of it is left to handle: every row is refused
      allTaken: row.items.every((item) => item.money === 'refused'),
      supportEmail: shopSettings().emailReplyTo,
      // the form has no account to read a language from: the mail goes in the shop's language
      locale: mailLocaleOf(null),
      ...(row.contactName ? { userName: row.contactName } : {}),
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'returnChanged',
      about: { returnId },
      to: row.contactEmail,
      subject,
      text,
      html,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'return.changed', args: [returnId] },
      { entityType: 'other', entityId: null, returnId },
      log,
    );
    log.error({ ...failureOf(err), returnId }, 'return changed mail was not sent');
  }
}
