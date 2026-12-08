import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { greetingOf } from '@services/email/greeting.js';
import { renderTemplate } from '@services/email/renderTemplate.js';
import { sellerLineOf } from '@services/email/seller.js';

// the two mails of a change of the email (decision 16 of the check of the logic): to the new address,
// the link that confirms it; to the address before it, that the email changed, with the link "this
// is not me" that brings it back
export type EmailChangeKind = 'confirm' | 'changed';

export type EmailChangeTemplateArgs = {
  kind: EmailChangeKind;
  linkUrl: string;
  // the new address, named in the mail to the old one
  newEmail: string;
  userName?: string;
  appName?: string;
  logoUrl?: string | null;
  // the language of the mail (mailLocaleOf, src/helpers/locale.ts)
  locale: string;
};

// the mail itself is emailChange.html and emailChange.txt next to this file
export function buildEmailChangeTemplate(args: EmailChangeTemplateArgs): {
  subject: string;
  text: string;
  html: string;
} {
  const appName = args.appName?.trim() || shopSettings().shopName;
  const linkUrl = args.linkUrl?.trim() || '';
  const locale = args.locale;
  if (!linkUrl) throw new Error('EMAIL_CHANGE_URL_REQUIRED');

  const key = (name: string) => `emailChange.${args.kind}.${name}`;
  const vars = { appName, newEmail: args.newEmail };

  const values = {
    lang: locale,
    appName,
    linkUrl,
    userName: args.userName?.trim() || '',
    logoUrl: args.logoUrl?.trim() || '',
    year: String(new Date().getFullYear()),
    title: t(key('title'), locale, vars),
    preview: t(key('preview'), locale, vars),
    heading: t(key('heading'), locale),
    body: t(key('body'), locale, vars),
    button: t(key('button'), locale),
    leadTxt: t(key('leadTxt'), locale, vars),
    greeting: greetingOf(args.userName, locale),
    seller: sellerLineOf(locale),
    openLinkFallback: t('common.openLinkFallback', locale),
    questionsIntro: t('common.questionsIntro', locale),
    orTo: t('common.orTo', locale),
  };

  return {
    subject: t(key('subject'), locale, vars),
    text: renderTemplate('auth/emailChange.txt', values),
    html: renderTemplate('auth/emailChange.html', values),
  };
}
