import type { FastifyBaseLogger } from 'fastify';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { queueDutyMail, whileOwed } from '@services/email/mailDuty.js';
import {
  buildTwoFactorNoticeTemplate,
  type TwoFactorNoticeKind,
} from '@services/email/templates/auth/twoFactorNotice.template.js';

import { sendEmail } from './sendEmail.helper.js';

export type SendTwoFactorNoticeEmailArgs = {
  kind: TwoFactorNoticeKind;
  // the account, for the line of the system log when the mail is given up
  userId?: number;
  to: string;
  at: Date;
  recoveryCodesLeft?: number;
  userName?: string | null;
  locale?: string | null;
};

// the notices a person who did not do the step must not miss: the second step reset by root, a
// recovery code that let a login in (decision 1 of the third check); the others are sent once
const TRIED_AGAIN: readonly TwoFactorNoticeKind[] = ['reset', 'recovery'];

// tells the owner that the second step of the login was set up, moved to a new app or reset, or
// that a recovery code let a login in: a person who did not do it learns of it. The mail goes after
// the commit; a failure of the mail is logged, the step stands, and a reset or a recovery code is
// tried again by the worker of the money (services/email/mailDuty.ts)
// a mail owed: it stands in the queue of the mails tried again while it goes (whileOwed)
export async function sendTwoFactorNoticeEmail(
  args: SendTwoFactorNoticeEmailArgs,
  log: Pick<FastifyBaseLogger, 'error'>,
): Promise<void> {
  // only the notices tried again are owed; the others go once
  if (!TRIED_AGAIN.includes(args.kind)) return sendTwoFactorNoticeEmailOnce(args, log);
  await whileOwed({ kind: 'user.two_factor', args: [args] }, () =>
    sendTwoFactorNoticeEmailOnce(args, log),
  );
}

async function sendTwoFactorNoticeEmailOnce(
  args: SendTwoFactorNoticeEmailArgs,
  log: Pick<FastifyBaseLogger, 'error'>,
): Promise<void> {
  try {
    const { subject, text, html } = buildTwoFactorNoticeTemplate({
      kind: args.kind,
      loginUrl: webPageUrl(env.WEB_PAGE_LOGIN),
      // the time comes back as a text of json from the queue of the mails tried again
      at: new Date(args.at),
      ...(args.recoveryCodesLeft !== undefined
        ? { recoveryCodesLeft: args.recoveryCodesLeft }
        : {}),
      userName: args.userName || '',
      appName: shopSettings().shopName,
      logoUrl: shopSettings().logoUrl,
      locale: mailLocaleOf(args.locale),
    });

    await sendEmail({
      mail: 'twoFactorNotice',
      to: args.to,
      subject,
      text,
      html,
    });
  } catch (err) {
    if (TRIED_AGAIN.includes(args.kind)) {
      await queueDutyMail(
        { kind: 'user.two_factor', args: [args] },
        { entityType: 'user', entityId: args.userId ?? null },
        log,
      );
    }
    log.error({ err, kind: args.kind }, 'two factor notice mail failed');
  }
}
