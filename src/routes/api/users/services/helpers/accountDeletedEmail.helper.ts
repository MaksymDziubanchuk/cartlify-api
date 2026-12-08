import { shopSettings } from '@config/shopSettings.js';
import {
  buildAccountDeletedTemplate,
  type AccountDeletedCancelled,
  type AccountDeletedDelivery,
} from '@services/email/templates/users/accountDeleted.template.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { shopCurrency } from '@providers/payments/index.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';

export type AccountDeletionLogger = {
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

export type AccountDeletedEmailArgs = {
  userId: number;
  // the address the account had before it was emptied: it lives until this mail is sent, or as
  // long as its tries when it fails (about a week, in the queue of the mails tried again)
  to: string;
  userName: string | null;
  locale: string;
  deliveries: AccountDeletedDelivery[];
  cancelled: AccountDeletedCancelled[];
  // the deletion ended a subscription to the newsletter: the mail says so
  newsletterEnded: boolean;
};

// mails the person that the account is gone, with the orders still on their way and the orders
// the deletion cancelled. The account is deleted before this runs: a mail that fails is logged with
// the user id, never the address, and tried again by the worker of the money for about a week with
// the address it was given (services/email/mailDuty.ts)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendAccountDeletedEmail(
  args: AccountDeletedEmailArgs,
  log: AccountDeletionLogger,
): Promise<void> {
  await whileOwed({ kind: 'user.deleted', args: [args] }, () =>
    sendAccountDeletedEmailOnce(args, log),
  );
}

async function sendAccountDeletedEmailOnce(
  args: AccountDeletedEmailArgs,
  log: AccountDeletionLogger,
): Promise<void> {
  try {
    const { subject, text, html } = buildAccountDeletedTemplate({
      // the name of the shop the mail is from
      appName: shopSettings().shopName,
      deliveries: args.deliveries,
      cancelled: args.cancelled,
      newsletterEnded: args.newsletterEnded,
      // the orders of the mail are paid or waited for in the money of the shop
      currency: shopCurrency(),
      userName: args.userName,
      locale: args.locale,
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'accountDeleted',
      to: args.to,
      subject,
      text,
      html,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'user.deleted', args: [args] },
      { entityType: 'user', entityId: args.userId },
      log,
    );
    log.error({ err, userId: args.userId }, 'account deleted mail was not sent');
  }
}
