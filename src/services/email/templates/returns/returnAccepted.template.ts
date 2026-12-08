import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { greetingOf } from '@services/email/greeting.js';
import { renderTemplate } from '@services/email/renderTemplate.js';
import { sellerLineOf } from '@services/email/seller.js';
import { mailZoneOf } from '../mailTime.js';

export type ReturnAcceptedItem = { name: string; quantity: number };

export type ReturnAcceptedTemplateArgs = {
  orderId: number;
  items: ReturnAcceptedItem[];
  // the moment the statement states
  statedAt: Date;
  // the goods came back to the shelf at once (the order was not sent): nothing to send, the money
  // follows
  beforeShipment: boolean;
  // the goods were sent: where to send them back, the last day for it (counted from the acceptance)
  // and who pays the carrier
  returnAddress?: string | null;
  sendBy?: Date | null;
  shippingPaidBy?: 'buyer' | 'shop' | null;
  // where the buyer writes with a question, and with the carrier and the number of the parcel
  supportEmail: string;
  // the code of the statement the mail is about (W42-2), told in the subject and the text
  code?: string;
  // the time zone of the shop the dates are told in (named in the mail), UTC when none
  timeZone?: string;
  // the name the form gave
  userName?: string;
  appName?: string;
  logoUrl?: string | null;
  // the language of the mail (mailLocaleOf, src/helpers/locale.ts)
  locale: string;
};

// the mail itself is returnAccepted.html and returnAccepted.txt next to this file. It goes when an
// admin accepted a statement of the form without the code as the buyer's: the units and what comes
// next, with no link (the account of the order may be gone, and the form has no page of the parcel:
// the buyer writes the carrier and the number to the shop)
export function buildReturnAcceptedTemplate(args: ReturnAcceptedTemplateArgs): {
  subject: string;
  text: string;
  html: string;
} {
  const appName = args.appName?.trim() || shopSettings().shopName;
  const locale = args.locale;
  const dateLocale = locale === 'en' ? 'en-GB' : locale;
  const sendBack = !args.beforeShipment;

  if (!args.items?.length) throw new Error('ORDER_ITEMS_REQUIRED');

  const zone = mailZoneOf(args.timeZone);
  const day = (date: Date) =>
    new Intl.DateTimeFormat(dateLocale, { dateStyle: 'long', timeZone: zone }).format(date);
  // the time in the time zone of the shop, which the mail names
  const statedAt = `${new Intl.DateTimeFormat(dateLocale, {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: zone,
  }).format(args.statedAt)} (${zone})`.replace(',', '');

  const orderId = String(args.orderId);
  const code = args.code?.trim() || '';

  const values = {
    lang: locale,
    appName,
    orderId,
    code,
    items: args.items.map((item) => ({ name: item.name.trim(), quantity: String(item.quantity) })),
    outcomeLine: sendBack
      ? t('returnReceived.sendBackOutcome', locale)
      : t('returnReceived.beforeShipmentOutcome', locale),
    addressLine: !sendBack
      ? ''
      : args.returnAddress?.trim()
        ? t('returnReceived.addressLine', locale, { address: args.returnAddress.trim() })
        : t('returnReceived.noAddressLine', locale),
    sendByLine:
      sendBack && args.sendBy
        ? t('returnReceived.sendByLine', locale, { date: day(args.sendBy) })
        : '',
    payerLine: !sendBack
      ? ''
      : args.shippingPaidBy === 'buyer'
        ? t('returnReceived.payerBuyer', locale)
        : args.shippingPaidBy === 'shop'
          ? t('returnReceived.payerShop', locale)
          : '',
    proofLine: sendBack ? t('returnAccepted.proofLine', locale) : '',
    supportEmail: args.supportEmail.trim(),
    userName: args.userName?.trim() || '',
    logoUrl: args.logoUrl?.trim() || '',
    year: String(new Date().getFullYear()),
    title: t('returnAccepted.subject', locale, { appName, orderId }),
    preview: t('returnAccepted.preview', locale, { orderId }),
    heading: t('returnAccepted.heading', locale),
    body: t('returnAccepted.body', locale, { orderId, statedAt }),
    greeting: greetingOf(args.userName, locale),
    seller: sellerLineOf(locale),
    statementLine: code ? t('common.statementLine', locale, { code }) : '',
    itemHeader: t('common.itemHeader', locale),
    qtyHeader: t('common.qtyHeader', locale),
    questionsIntro: t('common.questionsIntro', locale),
    orTo: t('common.orTo', locale),
  };

  return {
    subject: `${values.title}${code ? ` (${code})` : ''}`,
    text: renderTemplate('returns/returnAccepted.txt', values),
    html: renderTemplate('returns/returnAccepted.html', values),
  };
}
