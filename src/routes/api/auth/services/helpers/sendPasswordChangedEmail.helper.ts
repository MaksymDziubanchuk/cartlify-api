import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import { buildPasswordChangedTemplate } from '@services/email/templates/auth/passwordChanged.template.js';

import { sendEmail } from './sendEmail.helper.js';

export type SendPasswordChangedEmailArgs = {
  // the account, for the line of the system log when the mail is given up
  userId?: number;
  to: string;
  changedAt: Date;
  userName?: string;
  locale?: string;
};

type Log = { error: (obj: unknown, msg?: string) => void };

// tells the owner the password changed: a person who did not change it learns of it and resets it.
// The password is changed either way: a mail that fails is logged without the address and tried
// again by the worker of the money (services/email/mailDuty.ts)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendPasswordChangedEmail(
  args: SendPasswordChangedEmailArgs,
  log: Log,
): Promise<void> {
  await whileOwed({ kind: 'user.password_changed', args: [args] }, () =>
    sendPasswordChangedEmailOnce(args, log),
  );
}

async function sendPasswordChangedEmailOnce(
  args: SendPasswordChangedEmailArgs,
  log: Log,
): Promise<void> {
  try {
    const { subject, text, html } = buildPasswordChangedTemplate({
      loginUrl: webPageUrl(env.WEB_PAGE_LOGIN),
      // the time comes back as a text of json from the queue of the mails tried again
      changedAt: new Date(args.changedAt),
      userName: args.userName || '',
      appName: shopSettings().shopName,
      logoUrl: shopSettings().logoUrl,
      locale: mailLocaleOf(args.locale),
    });

    await sendEmail({
      mail: 'passwordChanged',
      to: args.to,
      subject,
      text,
      html,
    });
  } catch (err) {
    await queueDutyMail(
      { kind: 'user.password_changed', args: [args] },
      { entityType: 'user', entityId: args.userId ?? null },
      log,
    );
    log.error({ err, userId: args.userId }, 'password changed mail was not sent');
  }
}
