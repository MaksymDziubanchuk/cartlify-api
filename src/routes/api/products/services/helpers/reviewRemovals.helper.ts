import { shopSettings } from '@config/shopSettings.js';
import type { Prisma } from '@prisma/client';

import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { buildReviewRemovedTemplate } from '@services/email/templates/users/reviewRemoved.template.js';

// a review an admin or root deletes is a removal of the author: the database counts it with the
// delete itself (users.reviewRemovals, reviews_after_delete in db/05); an author who deletes an own
// review counts none. The journal of the admins keeps a line of it too, but the journal goes after
// its term and is no count

export type ReviewRemovalLogger = { warn: (obj: unknown, msg?: string) => void };

export async function countReviewRemovals(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<number> {
  const row = await tx.user.findUnique({ where: { id: userId }, select: { reviewRemovals: true } });

  return row?.reviewRemovals ?? 0;
}

// tells the author which removal this is; the review is gone already, so a mail that fails is only
// logged, with the id of the account and never its address
export async function sendReviewRemovedEmail(
  args: {
    userId: number;
    to: string;
    userName: string | null;
    locale: string;
    productName: string;
    removals: number;
    limit: number;
  },
  log: ReviewRemovalLogger,
): Promise<void> {
  try {
    const { subject, text, html } = buildReviewRemovedTemplate({
      // the name of the shop the mail is from
      appName: shopSettings().shopName,
      productName: args.productName,
      removals: args.removals,
      limit: args.limit,
      userName: args.userName,
      locale: args.locale,
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'reviewRemoved',
      to: args.to,
      subject,
      text,
      html,
    });
  } catch (err) {
    log.warn({ err, userId: args.userId }, 'review removed mail was not sent');
  }
}
