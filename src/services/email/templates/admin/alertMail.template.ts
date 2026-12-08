import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { greetingOf } from '@services/email/greeting.js';
import { renderTemplate } from '@services/email/renderTemplate.js';

export type AlertMailTemplateArgs = {
  // now: the kinds mailed as soon as new cases came; digest: the digest of the person
  mode: 'now' | 'digest';
  // the kinds with new cases, each with how many cases wait now; a mail at once tells too how many
  // came since the last mail of the kind (fresh)
  kinds: { kind: string; count: number; fresh?: number }[];
  alertsUrl: string;
  userName?: string;
  appName?: string;
  logoUrl?: string | null;
  // the language of the mail (mailLocaleOf, src/helpers/locale.ts)
  locale: string;
};

// the mail of the alerts of an admin or root (decision 20 of the check of the logic): the kinds with
// new cases, grouped by kind, and the page of the alerts. The kinds are named by their codes, the
// page of the alerts names them for people
export function buildAlertMailTemplate(args: AlertMailTemplateArgs): {
  subject: string;
  text: string;
  html: string;
} {
  const appName = args.appName?.trim() || shopSettings().shopName;
  const locale = args.locale;
  const now = args.mode === 'now';

  const values = {
    lang: locale,
    appName,
    userName: args.userName?.trim() || '',
    logoUrl: args.logoUrl?.trim() || '',
    year: String(new Date().getFullYear()),
    title: t('alertMail.title', locale, { appName }),
    preview: t('alertMail.preview', locale, { appName }),
    heading: t(now ? 'alertMail.headingNow' : 'alertMail.headingDigest', locale),
    greeting: greetingOf(args.userName, locale),
    body: t('alertMail.body', locale),
    lines: args.kinds.map(({ kind, count, fresh }) => ({
      line:
        fresh === undefined
          ? t('alertMail.line', locale, { kind, count: String(count) })
          : t('alertMail.lineNew', locale, { kind, count: String(count), fresh: String(fresh) }),
    })),
    button: t('alertMail.open', locale),
    alertsUrl: args.alertsUrl,
    settings: t('alertMail.settings', locale),
  };

  return {
    subject: t(now ? 'alertMail.subjectNow' : 'alertMail.subjectDigest', locale, { appName }),
    text: renderTemplate('admin/alertMail.txt', values),
    html: renderTemplate('admin/alertMail.html', values),
  };
}
