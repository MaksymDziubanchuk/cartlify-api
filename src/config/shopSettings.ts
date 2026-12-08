import { Prisma } from '@prisma/client';

import { tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog, type AuditChange } from '@db/adminAudit.helper.js';
import { writeSystemLog } from '@db/systemLog.helper.js';
import { BadRequestError } from '@utils/errors.js';
import type { AuditEvent, WrittenEvent } from './journalEvents.js';

import env from './env.js';
import type { DeliveryMethodName } from './deliveryMethods.js';
import type { DeliverySender, DeliveryZone } from './deliveryZones.js';

import type { UserId } from 'types/ids.js';

import { readShopCountries, setShopCountries, type ShopCountriesState } from './shopCountries.js';

export const INVOICE_MODES = ['every_order', 'on_request'] as const;
export type InvoiceModeName = (typeof INVOICE_MODES)[number];

export const RECEIPT_MOMENTS = ['payment', 'shipment'] as const;
export type ReceiptMomentName = (typeof RECEIPT_MOMENTS)[number];

// the countries a shop cannot be of with this app (docs/taxes.md): the United States (a tax of every
// state and city), Portugal (its invoices come from certified software only) and Poland (a credit
// note lowers the tax only once the buyer confirms it, and the invoices of KSeF)
export const UNSUPPORTED_SELLER_COUNTRIES = ['US', 'PT', 'PL'] as const;

// The data of the shop (delivery, brand, reservation, moderation, withdrawal, languages, the
// seller, the logo), one setting a row in cartlify.shop_settings: a key and the value it took.
// Root adds a row for each setting they change, nobody changes or removes one, the current value
// of a setting is the latest row of its key (docs/shop-settings.md). The server keeps the current
// values (the defaults below filling a setting with no row) in memory and reads them from here
// everywhere a route used to read env; they are read at startup and inside every write
// (loadShopSettings, writeShopSettings).

export type ShopSettingsValues = {
  deliveryMethods: DeliveryMethodName[];
  // the countries the shop delivers to, in zones with the price of the manual delivery and the sum
  // from which a delivery is free (@config/deliveryZones.js)
  deliveryZones: DeliveryZone[];
  // where the parcels of the delivery provider go from; needed by the method carrier
  deliverySender: DeliverySender | null;
  pickupAddress: string;
  pickupHours: string;

  shopName: string;
  emailFromName: string;
  emailReplyTo: string;
  logoUrl: string | null;
  // the currency of the shop (SHOP_CURRENCY): the server writes it at the start, root does not; the
  // database rounds money to its digits (cartlify.money_digits, db/05)
  shopCurrency: string | null;
  logoPublicId: string | null;

  reservationMinutes: number;
  paymentPageMinutes: number;
  chatAutoCloseMinutes: number;

  reviewCheckEnabled: boolean;
  avatarRemovalsLimit: number;
  reviewRemovalsLimit: number;

  withdrawalGraceDays: number;
  // the days a pickup ready at the shop waits before the buyer is reminded, and as many after the
  // reminder before the system registers the refusal (pickups.service.ts)
  pickupKeepDays: number;

  // at most newsletterLimitCount campaigns in any window of newsletterLimitDays days
  newsletterLimitCount: number;
  newsletterLimitDays: number;
  // the name the newsletters are sent under; empty means emailFromName, then shopName
  newsletterFromName: string;
  // hosts (lower case) a text of a newsletter may link to besides the shop's own
  newsletterTrustedDomains: string[];

  shopLocale: string | null;
  enabledLocales: string[];

  sellerLegalName: string | null;
  sellerAddress: string | null;
  sellerTaxId: string | null;
  sellerEmail: string | null;
  sellerPhone: string | null;

  // the country the seller is registered in (two capital letters); null: not set
  sellerCountry: string | null;
  // the shop takes the tax in its own country; null: not set, no tax is taken (docs/taxes.md)
  vatPayer: boolean | null;
  // a change of vatPayer that waits for the orders that wait for their payment (their tax was fixed
  // at the confirmation by the rule before it): the value it takes once none waits (the worker,
  // applyWaitingVatPayer), null when nothing waits. Meanwhile no order is confirmed
  // (SHOP_VAT_CHANGE_PENDING, db/05 confirm_order). The server writes it, not root
  vatPayerNext: boolean | null;
  // the words the documents print before sellerTaxId (NIF-IVA, USt-IdNr., VAT), of several
  // languages (docs/languages.md)
  sellerTaxIdLabel: Record<string, string> | null;
  // the largest total of an order the shop takes (with the delivery); null: any
  maxOrderTotal: number | null;
  // the invoices: of every paid order, or of the orders the buyer asked one for; null: not set,
  // none are made
  invoiceMode: InvoiceModeName | null;
  // the series of the invoices and of the credit notes (capital letters, digits, _ . / -), and a
  // new series every year with the year in it
  invoicePrefix: string | null;
  creditNotePrefix: string | null;
  invoiceYearly: boolean | null;
  // when the fiscal receipt of a sale is made, for a receipts provider that makes them; null: not set
  receiptMoment: ReceiptMomentName | null;
  // the language of the invoices, the credit notes and the receipts: the shop's, or the buyer's
  // (cartlify.document_locale, db/05); none until root chooses, and then no document is made
  documentLocale: 'shop' | 'buyer' | null;
  // the text at the foot of every document (the registration of the firm, the bank, a note), of
  // several languages
  documentFooter: Record<string, string> | null;
  // the country of the place a pickup order is collected at: its record taxes a pickup
  pickupCountry: string | null;
};

export type ShopSettingKey = keyof ShopSettingsValues;

// every key a row may have, the same list the database checks (db/05, shop_setting_value_valid)
export const SHOP_SETTING_KEYS = [
  'shopCurrency',
  'deliveryMethods',
  'deliveryZones',
  'deliverySender',
  'pickupAddress',
  'pickupHours',
  'shopName',
  'emailFromName',
  'emailReplyTo',
  'logoUrl',
  'logoPublicId',
  'reservationMinutes',
  'paymentPageMinutes',
  'chatAutoCloseMinutes',
  'reviewCheckEnabled',
  'avatarRemovalsLimit',
  'reviewRemovalsLimit',
  'withdrawalGraceDays',
  'pickupKeepDays',
  'newsletterLimitCount',
  'newsletterLimitDays',
  'newsletterFromName',
  'newsletterTrustedDomains',
  'shopLocale',
  'enabledLocales',
  'sellerLegalName',
  'sellerAddress',
  'sellerTaxId',
  'sellerEmail',
  'sellerPhone',
  'sellerCountry',
  'vatPayer',
  'vatPayerNext',
  'sellerTaxIdLabel',
  'maxOrderTotal',
  'invoiceMode',
  'invoicePrefix',
  'creditNotePrefix',
  'invoiceYearly',
  'receiptMoment',
  'documentLocale',
  'documentFooter',
  'pickupCountry',
] as const satisfies readonly ShopSettingKey[];

// settings a buyer or a guest is shown (GET /api/shop-settings); delivery is its own route
// (GET /api/delivery/methods) and stays out of this list. The policy of the table opens the rows of
// the same keys to everybody (db/03, shop_settings_select): the two lists change together
export const PUBLIC_SHOP_SETTINGS_FIELDS = [
  'shopCurrency',
  'shopName',
  'logoUrl',
  'shopLocale',
  'enabledLocales',
  'sellerLegalName',
  'sellerAddress',
  'sellerTaxId',
  'sellerEmail',
  'sellerPhone',
  'sellerCountry',
  'sellerTaxIdLabel',
  'maxOrderTotal',
  'invoiceMode',
  'documentLocale',
] as const satisfies readonly ShopSettingKey[];

export type PublicShopSettings = Pick<
  ShopSettingsValues,
  (typeof PUBLIC_SHOP_SETTINGS_FIELDS)[number]
>;

// settings root sets with PUT /api/root/shop-settings and PUT /api/root/shop-settings/:key: every
// one but the logo, which its own routes write (src/routes/api/shopSettings/services/)
export const WRITABLE_SHOP_SETTINGS_FIELDS = [
  'deliveryMethods',
  'deliveryZones',
  'deliverySender',
  'pickupAddress',
  'pickupHours',
  'shopName',
  'emailFromName',
  'emailReplyTo',
  'reservationMinutes',
  'paymentPageMinutes',
  'chatAutoCloseMinutes',
  'reviewCheckEnabled',
  'avatarRemovalsLimit',
  'reviewRemovalsLimit',
  'withdrawalGraceDays',
  'pickupKeepDays',
  'newsletterLimitCount',
  'newsletterLimitDays',
  'newsletterFromName',
  'newsletterTrustedDomains',
  'shopLocale',
  'enabledLocales',
  'sellerLegalName',
  'sellerAddress',
  'sellerTaxId',
  'sellerEmail',
  'sellerPhone',
  'sellerCountry',
  'vatPayer',
  'sellerTaxIdLabel',
  'maxOrderTotal',
  'invoiceMode',
  'invoicePrefix',
  'creditNotePrefix',
  'invoiceYearly',
  'receiptMoment',
  'documentLocale',
  'documentFooter',
  'pickupCountry',
] as const satisfies readonly ShopSettingKey[];

export type WritableShopSettingKey = (typeof WRITABLE_SHOP_SETTINGS_FIELDS)[number];

export type WritableShopSettings = Pick<ShopSettingsValues, WritableShopSettingKey>;

// the default of a setting the server gives until root sets it, written as a row of the system at
// the start of the server (loadShopSettings); a setting not here has none (NO_DEFAULT_VALUES)
const DEFAULTS: Partial<ShopSettingsValues> = {
  deliveryMethods: ['manual'],
  pickupAddress: '',
  pickupHours: '',
  shopName: 'Cartlify',
  emailFromName: '',
  emailReplyTo: '',
  reservationMinutes: 15,
  paymentPageMinutes: 30,
  chatAutoCloseMinutes: 15,
  reviewCheckEnabled: true,
  avatarRemovalsLimit: 5,
  reviewRemovalsLimit: 5,
  withdrawalGraceDays: 4,
  pickupKeepDays: 7,
  newsletterLimitCount: 2,
  newsletterLimitDays: 7,
  newsletterFromName: '',
  newsletterTrustedDomains: [],
};

// what a setting with no default reads as while root has not set it: no row is written for it.
// Without zones the shop delivers nowhere (a delivery to an address is refused), without the
// sender the method carrier cannot be switched on, without the country of the seller and the
// choice of the tax no tax is taken, without the mode of the invoices none is made; the seller only
// keeps the shop from naming itself on its public pages and mails (missingShopSettingsFields); the
// rest is optional or needed by another setting (checkSettings)
const NO_DEFAULT_VALUES = {
  // written by the server at each start from SHOP_CURRENCY (loadShopSettings), never by root
  shopCurrency: null,
  // no language of the shop and none it answers in until root names them (docs/languages.md): the
  // mails go in English (src/helpers/locale.ts) and nothing with a text of the catalog is written
  shopLocale: null,
  enabledLocales: [],
  deliveryZones: [],
  deliverySender: null,
  logoUrl: null,
  logoPublicId: null,
  sellerLegalName: null,
  sellerAddress: null,
  sellerTaxId: null,
  sellerEmail: null,
  sellerPhone: null,
  sellerCountry: null,
  vatPayer: null,
  vatPayerNext: null,
  sellerTaxIdLabel: null,
  maxOrderTotal: null,
  invoiceMode: null,
  invoicePrefix: null,
  creditNotePrefix: null,
  invoiceYearly: null,
  receiptMoment: null,
  documentLocale: null,
  documentFooter: null,
  pickupCountry: null,
} satisfies Partial<ShopSettingsValues>;

// the defaults, for the test that holds the keys of the code and of the database together
// (tests/integration/db/shopSettingKeys.test.ts)
export const SHOP_SETTING_DEFAULTS: Readonly<Partial<ShopSettingsValues>> = DEFAULTS;

const NO_DEFAULT_FIELDS = [
  'shopLocale',
  'enabledLocales',
  'deliveryZones',
  'sellerCountry',
  'vatPayer',
  'invoiceMode',
  'logoUrl',
  'sellerLegalName',
  'sellerAddress',
  'sellerTaxId',
  'sellerEmail',
  'sellerPhone',
] as const satisfies readonly (keyof typeof NO_DEFAULT_VALUES)[];

// settings with an empty default the shop cannot work with: no mail goes out without a reply-to
// (sendEmail.helper.ts refuses one, EMAIL_REPLY_TO_REQUIRED), so it is named with the settings
// that have no default at all
const REQUIRED_TEXT_FIELDS = ['emailReplyTo'] as const satisfies readonly (ShopSettingKey &
  keyof typeof DEFAULTS)[];

type CurrentRows = Map<ShopSettingKey, unknown>;

const isSettingKey = (key: string): key is ShopSettingKey =>
  (SHOP_SETTING_KEYS as readonly string[]).includes(key);

// the latest row of each key, in the transaction given (its context decides what it may read)
async function currentRowsOf(db: Prisma.TransactionClient): Promise<CurrentRows> {
  const rows = await db.$queryRaw<{ key: string; value: unknown }[]>`
    select distinct on (key) key, value
    from cartlify.shop_settings
    order by key, id desc
  `;

  return new Map(
    rows
      .filter((row) => isSettingKey(row.key))
      .map((row) => [row.key as ShopSettingKey, row.value]),
  );
}

// the values of the rows, a setting with no row reading as its default (or as empty, for one
// without a default)
function valuesOf(rows: CurrentRows): ShopSettingsValues {
  const fallback = { ...NO_DEFAULT_VALUES, ...DEFAULTS } as ShopSettingsValues;
  const values = { ...fallback };
  for (const [key, value] of rows) (values as Record<ShopSettingKey, unknown>)[key] = value;
  return values;
}

// a value as the json column takes it: null is the json null, not "no value"
const jsonOf = (value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull =>
  value === null ? Prisma.JsonNull : (value as Prisma.InputJsonValue);

// the same value whatever the order of the keys of its objects: the database keeps a json value
// with its keys in an order of its own (jsonb), a write sends them in the order of the request
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// the languages a write takes away: the ones the rows held that the new set leaves out, each once, in
// the order the rows had them
export function removedLocalesOf(before: readonly string[], after: readonly string[]): string[] {
  return [...new Set(before)].filter((code) => !after.includes(code));
}

let cache: ShopSettingsValues | null = null;

// the current values, the defaults filling what root left empty; throws if nothing loaded them
// yet (loadShopSettings runs once at startup, src/index.ts and tests/helpers/app.ts)
export function shopSettings(): ShopSettingsValues {
  if (!cache) throw new Error('shop settings were not loaded (loadShopSettings)');
  return cache;
}

// sets the cache straight, no database: a unit test gives no startApp (loadShopSettings) to fill
// it, an integration test may still want one setting changed for itself without a real write
// (tests/helpers/shopSettings.ts). Production code never calls this, only writeShopSettings and
// writeShopLogo change the cache for real
export function setShopSettingsForTest(values: Partial<ShopSettingsValues> = {}): void {
  cache = { ...(cache ?? valuesOf(new Map())), ...values };
}

export function publicShopSettings(): PublicShopSettings {
  const values = shopSettings();
  const out = {} as PublicShopSettings;
  for (const key of PUBLIC_SHOP_SETTINGS_FIELDS) out[key] = values[key] as never;
  return out;
}

// the settings that are texts of several languages (the documents print them in their own language)
export const TEXT_SETTINGS = ['sellerTaxIdLabel', 'documentFooter'] as const;

// a text setting a write gives: a plain text is the text of the language of the shop the write
// leaves (it may set the language too), an object names its languages, the one of the shop among
// them; trimmed, a language with a blank text is none
function textSettingOf(value: unknown, shopLocale: string | null): Record<string, string> | null {
  if (value === null || value === undefined) return null;
  if (shopLocale === null) throw new BadRequestError('SHOP_LOCALE_NOT_SET');
  const given =
    typeof value === 'string' ? { [shopLocale]: value } : (value as Record<string, string>);
  const out: Record<string, string> = {};
  for (const [code, text] of Object.entries(given)) if (text.trim()) out[code] = text.trim();
  if (!out[shopLocale])
    throw new BadRequestError('TEXT_SHOP_LOCALE_REQUIRED', { locale: shopLocale });
  return out;
}

// the limit of the newsletters root set (2 campaigns in 7 days until root says otherwise): at most
// `count` campaigns may go out in any window of `days` days (checkSendingLimit)
export function newsletterLimit(): { count: number; days: number } {
  const values = shopSettings();
  return { count: values.newsletterLimitCount, days: values.newsletterLimitDays };
}

// the settings root has not set yet: the ones with no default of the server, a required text still
// empty or blank, and the moment of the receipt when the provider of the receipts of the server
// makes them (the shop_settings_incomplete alert and GET /api/admin/shop-settings/missing read this)
export function missingShopSettingsFields(
  opts: { receipts: boolean } = { receipts: false },
): ShopSettingKey[] {
  const values = shopSettings();
  const noDefault = NO_DEFAULT_FIELDS.filter((key) => {
    const value = values[key];
    return value === null || (Array.isArray(value) && value.length === 0);
  });
  const blankText = REQUIRED_TEXT_FIELDS.filter((key) => !values[key].trim());
  // the address the parcels go from, once a carrier of the delivery provider sends them
  const sender: ShopSettingKey[] =
    values.deliveryMethods.includes('carrier') && values.deliverySender === null
      ? ['deliverySender']
      : [];
  const receipts: ShopSettingKey[] =
    opts.receipts && values.receiptMoment === null ? ['receiptMoment'] : [];
  // a shop that makes invoices names the language they are made in
  const documents: ShopSettingKey[] =
    values.invoiceMode !== null && values.documentLocale === null ? ['documentLocale'] : [];
  return [...noDefault, ...blankText, ...sender, ...receipts, ...documents];
}

// reads the latest row of each key (the system context: this runs at startup, never for a request
// of a buyer) and fills the cache; a setting that has a default and no row yet gets one, written
// as the system (setById null), so the rows say what the shop runs with and a setting added to the
// code later is filled in the same way
export async function loadShopSettings(): Promise<void> {
  cache = await tx(async (db) => {
    await setAdminContext(db);
    const rows = await currentRowsOf(db);

    const missing = (Object.keys(DEFAULTS) as ShopSettingKey[]).filter((key) => !rows.has(key));
    if (missing.length) {
      await db.shopSetting.createMany({
        data: missing.map((key) => ({ key, value: jsonOf(DEFAULTS[key]), setById: null })),
      });
      for (const key of missing) rows.set(key, DEFAULTS[key]);
    }

    // the currency of the shop lives in env; the database learns it from this row, written as the
    // system when it differs from the last one. Once money moved it cannot change: the amounts of the
    // payments stay in the old one, and a refund of them would be counted in the units of the new
    // one, so the server does not start (the message never quotes a value)
    const recorded = rows.get('shopCurrency');
    if (recorded !== env.SHOP_CURRENCY) {
      if (recorded && (await db.moneyLog.findFirst({ select: { id: true } }))) {
        throw new Error(
          'Invalid env variable: SHOP_CURRENCY is not the currency money of the shop has moved in',
        );
      }
      await db.shopSetting.create({
        data: { key: 'shopCurrency', value: env.SHOP_CURRENCY, setById: null },
      });
      rows.set('shopCurrency', env.SHOP_CURRENCY);
    }

    return valuesOf(rows);
  });
}

// the language of the shop as the rows hold it, kept from changing until the transaction ends (the
// lock of a write of a text, cartlify.texts_shop_locale_guard, db/05): what is checked to have a
// text in it still has one when it commits
export async function holdShopLocale(db: Prisma.TransactionClient): Promise<string> {
  await db.$executeRaw`select pg_advisory_xact_lock_shared(hashtext('cartlify.shop_locale'))`;
  const [row] = await db.$queryRaw<{ locale: string | null }[]>`
    select cartlify.shop_setting_now('shopLocale') #>> '{}' as locale
  `;
  if (!row?.locale) throw new BadRequestError('SHOP_LOCALE_NOT_SET');
  return row.locale;
}

// the texts that lack a language the shop is about to take as its own, refused with the first hundred
// of them (the kind and the id of each) and how many there are
const MISSING_TEXTS_SHOWN = 100;

async function assertTextsHaveLocale(db: Prisma.TransactionClient, locale: string): Promise<void> {
  const missing = await db.$queryRaw<{ entity: string; id: string }[]>`
    select entity, id from cartlify.texts_missing_locale(${locale})
  `;
  if (missing.length > 0) {
    throw new BadRequestError('SHOP_LOCALE_TEXTS_MISSING', {
      locale,
      total: missing.length,
      missing: missing.slice(0, MISSING_TEXTS_SHOWN),
    });
  }
}

// a write of root: the settings given over the current values, the rules between settings checked
// on the result (check, a refusal throws and writes nothing), a row added for each setting whose
// value changes, none for one given as it already was. The writes of the data of the shop wait for
// each other (an advisory lock), so a check always sees the values the rows hold, not ones another
// write is about to change.
// A language the write takes out of enabledLocales (the rows held it, the new set does not) is taken
// from the people who had it in the same transaction: the accounts and the subscriptions of the
// newsletters that have it are left with none, and are mailed in the language of the shop. The step
// is a function of the database that reads the rows just written, so it comes after them, and a
// failure of it takes the write back with it (nothing is changed, the memory of the server is not
// either). A language that comes back brings no one back
// The countries the shop sells to (cartlify.shop_countries) are written under the same lock, in the
// transaction of the settings they go with (the route of a country writes the record and its zone
// at once, docs/taxes.md): countries, when given, writes them first, the values may follow from the
// settings before the write, and the check sees the countries as the transaction leaves them. The
// memory of both is set once the transaction committed
// The line of the admin log a write of root keeps, in the same transaction: what it is about, the
// changes the step of the countries gave (a country, a tax group) and every setting it changed
export type SettingsAudit = {
  entityType: 'shop_settings' | 'tax_country' | 'tax_group';
  action: 'SHOP_SETTINGS_CHANGE' | 'TAX_CHANGE';
  event: WrittenEvent<AuditEvent>;
};

// what the step of the countries tells the line of the admin log: the id of the thing (a new tax
// group has it only then) and what changed in it
export type CountriesChange = { entityId?: number | null; changes: AuditChange[] };

const SETTINGS_AUDIT: SettingsAudit = {
  entityType: 'shop_settings',
  action: 'SHOP_SETTINGS_CHANGE',
  event: 'shop_settings.update',
};

// the shop takes the tax in its own country (null is not set: no tax is taken)
const payerOf = (value: boolean | null) => value === true;

// the orders confirmed that wait for their payment while their reservation holds (at the time given,
// now by the clock of the database when none): their tax was fixed at the confirmation
async function ordersWaitingPayment(db: Prisma.TransactionClient, at?: Date): Promise<number> {
  const [row] = await db.$queryRaw<{ waiting: number }[]>`
    select count(*)::int as waiting
    from cartlify.orders as o
    where o.confirmed and o.status = 'waiting'::cartlify."OrderStatus"
      and o."reservationExpiresAt" > coalesce(
        (${at?.toISOString() ?? null}::timestamptz at time zone 'UTC'),
        (now() at time zone 'UTC')
      )
  `;
  return row?.waiting ?? 0;
}

// what a write of vatPayer leaves (decision 4 of the final check of the logic): a value that does not
// change whether the shop takes the tax at home, or one no order waits for, is the value at once; else
// the value stays and the asked one waits (vatPayerNext) for the orders that wait for their payment,
// and no order is confirmed meanwhile. A value asked back to the one in force drops the one waiting
async function vatPayerOf(
  db: Prisma.TransactionClient,
  previous: ShopSettingsValues,
  asked: boolean | null,
): Promise<Pick<ShopSettingsValues, 'vatPayer' | 'vatPayerNext'>> {
  if (payerOf(asked) === payerOf(previous.vatPayer) || (await ordersWaitingPayment(db)) === 0) {
    return { vatPayer: asked, vatPayerNext: null };
  }
  return { vatPayer: previous.vatPayer, vatPayerNext: payerOf(asked) };
}

// whether a change of vatPayer waits, as the rows hold it now: read as the system (a buyer may read
// the rows of the public settings only), in a transaction of its own; a caller that holds the shared
// lock of the writes of the data of the shop reads what the last write committed
export async function vatPayerChangeWaits(): Promise<boolean> {
  const [row] = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ waits: boolean }[]>`
      select coalesce(cartlify.shop_setting_now('vatPayerNext'), 'null'::jsonb) <> 'null'::jsonb as waits
    `;
  });
  return row?.waits === true;
}

// The change of vatPayer that waited takes effect once no order waits for its payment any more (paid,
// or its reservation over): the worker of the reservations asks at each run (orderTimeout.worker.ts),
// as the system, under the lock of the writes of the data of the shop; the rows are of the system
// and the journal of the system says it. at: the moment counted from (now when none). Answers
// whether it took effect now
export async function applyWaitingVatPayer(at?: Date): Promise<boolean> {
  if (shopSettings().vatPayerNext === null) return false;

  const settings = await tx(async (db) => {
    await setAdminContext(db);
    await db.$executeRaw`select pg_advisory_xact_lock(hashtext('cartlify.shop_settings'))`;

    const previous = valuesOf(await currentRowsOf(db));
    if (previous.vatPayerNext === null || (await ordersWaitingPayment(db, at)) > 0) return null;

    const next = { ...previous, vatPayer: previous.vatPayerNext, vatPayerNext: null };
    await db.shopSetting.createMany({
      data: [
        { key: 'vatPayer', value: jsonOf(next.vatPayer), setById: null },
        { key: 'vatPayerNext', value: Prisma.JsonNull, setById: null },
      ],
    });
    await writeSystemLog(db, {
      entityType: 'shop_settings',
      entityId: null,
      action: 'SHOP_SETTINGS_CHANGE',
      event: 'shop_settings.vat_payer_applied',
      changes: [
        { field: 'vatPayer', old: previous.vatPayer, new: next.vatPayer },
        { field: 'vatPayerNext', old: previous.vatPayerNext, new: null },
      ],
    });
    return next;
  });

  if (!settings) {
    // another server applied it meanwhile: the memory follows the rows
    if (shopSettings().vatPayerNext !== null) await reloadVatPayer();
    return false;
  }
  cache = settings;
  return true;
}

// the two values of the tax of the shop as the rows hold them now
async function reloadVatPayer(): Promise<void> {
  const rows = await tx(async (db) => {
    await setAdminContext(db);
    return currentRowsOf(db);
  });
  const read = valuesOf(rows);
  cache = { ...shopSettings(), vatPayer: read.vatPayer, vatPayerNext: read.vatPayerNext };
}

async function writeSettings(args: {
  actorId: UserId;
  values:
    Partial<ShopSettingsValues> | ((previous: ShopSettingsValues) => Partial<ShopSettingsValues>);
  check?: (next: ShopSettingsValues, countries: ShopCountriesState) => void;
  countries?: (
    db: Prisma.TransactionClient,
    previous: ShopSettingsValues,
  ) => Promise<CountriesChange | void>;
  audit?: SettingsAudit;
}): Promise<{ settings: ShopSettingsValues; previous: ShopSettingsValues }> {
  const written = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: 'ROOT' });
    await db.$executeRaw`select pg_advisory_xact_lock(hashtext('cartlify.shop_settings'))`;

    const previous = valuesOf(await currentRowsOf(db));
    const countriesChange = args.countries ? await args.countries(db, previous) : undefined;
    const countries = await readShopCountries(db);
    const values = typeof args.values === 'function' ? args.values(previous) : args.values;
    const settings = { ...previous, ...values };
    for (const key of TEXT_SETTINGS) {
      if (key in values) settings[key] = textSettingOf(values[key], settings.shopLocale);
    }
    // a change of the tax of the shop itself waits for the orders that wait for their payment
    const keys = Object.keys(values) as ShopSettingKey[];
    if ('vatPayer' in values) {
      Object.assign(settings, await vatPayerOf(db, previous, settings.vatPayer));
      keys.push('vatPayerNext');
    }

    args.check?.(settings, countries);

    // the language of the shop, once set, is only changed to another: the texts are written in it
    if (settings.shopLocale === null && previous.shopLocale !== null) {
      throw new BadRequestError('SHOP_LOCALE_REQUIRED', {
        enabledLocales: settings.enabledLocales,
      });
    }

    // a new language of the shop: every text of the shop has to have it already
    // (docs/languages.md); the search waits for the writes of texts and holds them back meanwhile
    if (settings.shopLocale !== null && settings.shopLocale !== previous.shopLocale) {
      await assertTextsHaveLocale(db, settings.shopLocale);
    }

    const changed = keys.filter((key) => !sameValue(previous[key], settings[key]));
    if (changed.length) {
      await db.shopSetting.createMany({
        data: changed.map((key) => ({
          key,
          value: jsonOf(settings[key]),
          setById: Number(args.actorId),
        })),
      });
    }

    for (const locale of removedLocalesOf(previous.enabledLocales, settings.enabledLocales)) {
      await db.$executeRaw`select * from cartlify.newsletter_reset_locale(${locale})`;
    }

    const audit = args.audit ?? SETTINGS_AUDIT;
    await writeAdminAuditLog(db, {
      actorId: args.actorId,
      actorRole: 'ROOT',
      entityType: audit.entityType,
      entityId: countriesChange ? (countriesChange.entityId ?? null) : null,
      action: audit.action,
      event: audit.event,
      changes: [
        ...(countriesChange ? countriesChange.changes : []),
        ...changed.map((key) => ({ field: key, old: previous[key], new: settings[key] })),
      ],
    });

    return { settings, previous, countries };
  });

  cache = written.settings;
  setShopCountries(written.countries);
  return { settings: written.settings, previous: written.previous };
}

// root sets settings of the data of the shop, all of them (PUT /api/root/shop-settings) or one
// (PUT /api/root/shop-settings/:key); the logo has writeShopLogo
export async function writeShopSettings(args: {
  actorId: UserId;
  values:
    | Partial<WritableShopSettings>
    | ((previous: ShopSettingsValues) => Partial<WritableShopSettings>);
  check?: (next: ShopSettingsValues, countries: ShopCountriesState) => void;
  countries?: (
    db: Prisma.TransactionClient,
    previous: ShopSettingsValues,
  ) => Promise<CountriesChange | void>;
  audit?: SettingsAudit;
}): Promise<ShopSettingsValues> {
  return (await writeSettings(args)).settings;
}

// root sets the logo, or takes it away with null, null. The caller already moved the file to its
// place in the file storage (or has nothing to move, for a removal); the id of the file the shop had is
// given back, for the caller to delete once this write landed
export async function writeShopLogo(args: {
  actorId: UserId;
  logoUrl: string | null;
  logoPublicId: string | null;
}): Promise<{ settings: ShopSettingsValues; oldLogoPublicId: string | null }> {
  const { settings, previous } = await writeSettings({
    actorId: args.actorId,
    values: { logoUrl: args.logoUrl, logoPublicId: args.logoPublicId },
    audit: { ...SETTINGS_AUDIT, event: 'shop_settings.logo' },
  });
  return { settings, oldLogoPublicId: previous.logoPublicId };
}
