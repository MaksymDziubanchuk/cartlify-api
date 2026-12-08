import { t } from '@config/i18n.js';
import { shopSettings } from '@config/shopSettings.js';
import { moneyFormat } from '@helpers/money.js';
import { greetingOf } from '@services/email/greeting.js';
import { renderTemplate } from '@services/email/renderTemplate.js';
import { sellerLineOf } from '@services/email/seller.js';
import { mailZoneOf } from '../mailTime.js';

export type ReturnByShopItem = { name: string; quantity: number };

// the reasons whose goods are not with the buyer: nothing to send back, the money follows
const MONEY_FOLLOWS = ['not_delivered', 'refused', 'shop_cancel'];

// the reasons a return.js understands (src/locales, returnReasons.*); none for other
const REASON_KEYS = ['defect', 'wrong_item', 'damaged', 'goodwill', 'shop_cancel', 'refused'];

export type ReturnByShopTemplateArgs = {
  orderId: number;
  // the order page of the frontend
  orderUrl: string;
  items: ReturnByShopItem[];
  // the reason an admin gave, none or other says nothing (not_delivered is not told either: the
  // buyer learns what the shop does, not why)
  reason?: string | null;
  // what the units of the statement cost the buyer, the money that goes back for them
  amount: number | string;
  // the currency checkout charges in, for example "eur"
  currency: string;
  // where the goods go back, the address of the contract in force; none: the buyer asks
  returnAddress?: string | null;
  // who pays the carrier for sending the goods back (the contract of the order)
  shippingPaidBy?: 'buyer' | 'shop' | null;
  // the words of the admin
  description?: string | null;
  // the goods came back to the shelf at once (the order was not sent): nothing to send back, the
  // money follows
  beforeShipment?: boolean;
  // the moment the statement states
  statedAt: Date;
  // where the buyer writes with a question: the address the shop answers from
  supportEmail: string;
  // the statement extends an earlier one of the buyer
  extended?: boolean;
  // the code of the statement the mail is about (W42-2), told in the subject and the text
  code?: string;
  // the time zone of the shop the dates are told in (named in the mail), UTC when none
  timeZone?: string;
  userName?: string;
  appName?: string;
  logoUrl?: string | null;
  // the language of the mail (mailLocaleOf, src/helpers/locale.ts)
  locale: string;
};

// the mail itself is returnByShop.html and returnByShop.txt next to this file
export function buildReturnByShopTemplate(args: ReturnByShopTemplateArgs): {
  subject: string;
  text: string;
  html: string;
} {
  const appName = args.appName?.trim() || shopSettings().shopName;
  const orderUrl = args.orderUrl?.trim() || '';
  const locale = args.locale;

  if (!orderUrl) throw new Error('ORDER_URL_REQUIRED');
  if (!args.items?.length) throw new Error('ORDER_ITEMS_REQUIRED');

  // the time in the time zone of the shop, which the mail names
  const zone = mailZoneOf(args.timeZone);
  const dateLocale = locale === 'en' ? 'en-GB' : locale;
  const statedAt = `${new Intl.DateTimeFormat(dateLocale, {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: zone,
  }).format(args.statedAt)} (${zone})`.replace(',', '');

  const reasonWords =
    args.reason && REASON_KEYS.includes(args.reason)
      ? t(`returnReasons.${args.reason}`, locale)
      : '';
  const orderId = String(args.orderId);
  const code = args.code?.trim() || '';

  // what comes next: the money for goods the buyer does not have, or the goods first
  const amount = moneyFormat(locale, args.currency).format(Number(args.amount));
  const moneyFollows = args.beforeShipment === true || MONEY_FOLLOWS.includes(args.reason ?? '');
  const address = args.returnAddress?.trim() || '';

  const values = {
    lang: locale,
    appName,
    orderId,
    code,
    orderUrl,
    items: args.items.map((item) => ({ name: item.name.trim(), quantity: String(item.quantity) })),
    reasonLine: reasonWords ? t('returnByShop.reasonLine', locale, { reasonWords }) : '',
    note: args.description?.trim() || '',
    moneyLine: moneyFollows
      ? t('returnByShop.moneyBack', locale, { amount })
      : t('returnByShop.moneyAfterGoods', locale, { amount }),
    sendBack: moneyFollows ? '' : 'yes',
    sendBackLine: t('returnReceived.sendBackOutcome', locale),
    addressLine: address
      ? t('returnReceived.addressLine', locale, { address })
      : t('returnReceived.noAddressLine', locale),
    payerLine:
      args.shippingPaidBy === 'buyer'
        ? t('returnReceived.payerBuyer', locale)
        : args.shippingPaidBy === 'shop'
          ? t('returnReceived.payerShop', locale)
          : '',
    proofLine: t('returnReceived.proofLineAccountNoProof', locale),
    statedAt,
    extendedLine: args.extended ? t('returnByShop.extendedLine', locale) : '',
    supportEmail: args.supportEmail.trim(),
    userName: args.userName?.trim() || '',
    logoUrl: args.logoUrl?.trim() || '',
    year: String(new Date().getFullYear()),
    title: t('returnByShop.subject', locale, { appName, orderId }),
    preview: t('returnByShop.preview', locale, { orderId }),
    leadTxt: t('returnByShop.leadTxt', locale, { appName, orderId }),
    heading: t('returnByShop.heading', locale),
    body: t('returnByShop.body', locale, { orderId }),
    registeredOn: t('returnByShop.registeredOn', locale, { statedAt }),
    greeting: greetingOf(args.userName, locale),
    seller: sellerLineOf(locale),
    statementLine: code ? t('common.statementLine', locale, { code }) : '',
    itemHeader: t('common.itemHeader', locale),
    qtyHeader: t('common.qtyHeader', locale),
    noteLabel: t('common.noteLabel', locale),
    viewOrderButton: t('common.viewOrderButton', locale),
    seeOrderTxt: t('common.seeOrderTxt', locale),
    openLinkFallback: t('common.openLinkFallback', locale),
    questionsIntro: t('common.questionsIntro', locale),
    orTo: t('common.orTo', locale),
  };

  return {
    subject: `${values.title}${code ? ` (${code})` : ''}`,
    text: renderTemplate('returns/returnByShop.txt', values),
    html: renderTemplate('returns/returnByShop.html', values),
  };
}
