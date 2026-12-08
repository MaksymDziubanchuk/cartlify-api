import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { greetingOf } from '@services/email/greeting.js';
import { renderTemplate } from '@services/email/renderTemplate.js';
import { sellerLineOf } from '@services/email/seller.js';

// the reasons of the list root blocks an account for (decision 17 of the check of the logic)
export const BLOCK_REASONS = [
  'payment_fraud',
  'dispute_abuse',
  'return_abuse',
  'chat_abuse',
  'terms_breach',
] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

export type AccountBlockedTemplateArgs = {
  reason: BlockReason;
  // the words of root, as written
  note: string | null;
  userName?: string;
  appName?: string;
  logoUrl?: string | null;
  // the language of the mail (mailLocaleOf, src/helpers/locale.ts)
  locale: string;
};

// the mail itself is accountBlocked.html and accountBlocked.txt next to this file: why the account is
// blocked, and that what is open (orders, statements, money) goes on to its end
export function buildAccountBlockedTemplate(args: AccountBlockedTemplateArgs): {
  subject: string;
  text: string;
  html: string;
} {
  const appName = args.appName?.trim() || shopSettings().shopName;
  const locale = args.locale;

  const values = {
    lang: locale,
    appName,
    userName: args.userName?.trim() || '',
    logoUrl: args.logoUrl?.trim() || '',
    year: String(new Date().getFullYear()),
    title: t('accountBlocked.title', locale, { appName }),
    preview: t('accountBlocked.preview', locale, { appName }),
    heading: t('accountBlocked.heading', locale),
    body: t('accountBlocked.body', locale, { appName }),
    reason: t('accountBlocked.reasonLine', locale, {
      reason: t(`accountBlocked.reasons.${args.reason}`, locale),
    }),
    note: args.note?.trim() || '',
    rest: t('accountBlocked.rest', locale),
    greeting: greetingOf(args.userName, locale),
    seller: sellerLineOf(locale),
    questionsIntro: t('common.questionsIntro', locale),
    orTo: t('common.orTo', locale),
  };

  return {
    subject: t('accountBlocked.subject', locale, { appName }),
    text: renderTemplate('users/accountBlocked.txt', values),
    html: renderTemplate('users/accountBlocked.html', values),
  };
}
