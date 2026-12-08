import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';
import { paymentPageBounds } from '@providers/payments/index.js';

// public: the fields a guest or a buyer is shown
const getPublicShopSettingsSchema = {
  operationId: 'getPublicShopSettings',
  summary: 'Get the public data of the shop',
  description:
    'The name and the logo of the shop, the seller it names (its legal name, address, tax id, ' +
    'email and phone, for the pages of the EU that need it), the languages its mails and its ' +
    'bot answer in. A field root has not set yet is null. Delivery is its own route ' +
    '(GET /api/delivery/methods).',

  response: {
    200: {
      description: 'The public data of the shop.',
      $ref: 'publicShopSettingsResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the data of the shop.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

export const shopSettingsSchemas = withOpenApiTag({ getPublicShopSettingsSchema }, 'shop-settings');

// admin, root: every current field, including the ones the public route leaves out
const getShopSettingsValuesSchema = {
  operationId: 'getShopSettingsValues',
  summary: 'Get every current field of the data of the shop',
  description:
    'The current value of every setting (the latest row of each), the server default for one ' +
    'root never set; a setting with no default of the server (deliveryZones, ' +
    'deliverySender, the seller, its country and the choice of its tax, the invoices, the logo) is ' +
    'null, or an empty list, until ' +
    'root sets it (GET /api/admin/shop-settings/missing names which).',

  response: {
    200: {
      description: 'The current data of the shop.',
      $ref: 'shopSettingsValuesResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the data of the shop.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// admin, root: the fields with no default root has not set yet
const getShopSettingsMissingFieldsSchema = {
  operationId: 'getShopSettingsMissingFields',
  summary: 'Get the fields of the data of the shop root has not set yet',
  description:
    'The fields with no default of the server (deliveryZones, sellerCountry, vatPayer, ' +
    'invoiceMode, documentLocale once invoiceMode is set, the seller, ' +
    'the logo) still empty, emailReplyTo while it is blank (no mail goes out without it), and ' +
    'deliverySender while the method carrier is on without it; the same list the ' +
    'shop_settings_incomplete alert counts.',

  response: {
    200: {
      description: 'The fields still empty.',
      type: 'object',
      additionalProperties: false,
      properties: { fields: { type: 'array', items: { type: 'string' } } },
      required: ['fields'],
    },
    500: {
      description: 'Unexpected server error while reading the data of the shop.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

export const adminShopSettingsSchemas = withOpenApiSecurity(
  withOpenApiTag(
    {
      getShopSettingsValuesSchema,
      getShopSettingsMissingFieldsSchema,
    },
    'admin',
  ),
  openApiSecurity.accessTokenCookie,
);

// the refusals both writes share: nothing is written
const WRITE_REFUSALS =
  'Nothing is written. `VALIDATION_ERROR`: a value out of its shape (a price not above ' +
  'zero, below the cent or over 99999999.99, a list naming one value twice, a reply-to or a ' +
  'seller email that is not an address). The rules between settings, checked on the values the ' +
  'write would leave: `DELIVERY_PROVIDER_NOT_CONFIGURED`: the method carrier on while the ' +
  'server has no key of the delivery provider. `DELIVERY_SENDER_REQUIRED`: the method carrier ' +
  'on without deliverySender. `DELIVERY_REGION_NOT_SERVED`: deliverySender in a territory of ' +
  'another tax and other customs within the code of its country (docs/delivery.md). ' +
  '`DELIVERY_ZONE_COUNTRY_REPEATED`: a country in two zones ' +
  '(`details.countries`). ' +
  '`DELIVERY_ZONE_NAME_REPEATED`: two zones of one name (`details.names`). ' +
  '`PICKUP_DETAILS_REQUIRED`: the pickup method on with a blank ' +
  'pickupAddress or pickupHours, or no pickupCountry (`details.fields` the missing ones). ' +
  '`SHOP_COUNTRY_MISSING`: a country of deliveryZones, or the pickupCountry, without its record ' +
  '(`details.countries`; PUT /api/root/countries/:country writes it). `PICKUP_HOURS_INVALID`: ' +
  'pickupHours not in its format (see the field). `RESERVATION_MINUTES_TOO_LONG`: ' +
  'reservationMinutes and paymentPageMinutes together over what every payment provider keeps a page ' +
  `(\`details.max\`, ${paymentPageBounds().mostWithReservation}). ` +
  '`SHOP_LOCALE_TEXTS_MISSING`: a new shopLocale that a text of the catalog or of the shop, a ' +
  'legal version in force or a scheduled campaign has no text in yet (`details`: `locale`, `total`, `missing` with the first 100 as `{ entity, id }`): ' +
  'translate them first. `SHOP_LOCALE_NOT_ENABLED`: shopLocale not among enabledLocales. `SHOP_LOCALE_REQUIRED`: ' +
  'enabledLocales with no shopLocale (it has no default), or a shopLocale taken away once it was ' +
  'set (`details.enabledLocales`). ' +
  '`DELIVERY_COUNTRY_NOT_SUPPORTED`: a country of deliveryZones the app does not know ' +
  'how to take a postal code of (`details.countries` the ones refused, `details.supported` ' +
  'the full list). `LOCALE_NOT_SUPPORTED`: a language of enabledLocales with no dictionary ' +
  '(`details.locales`/`details.supported`, src/locales). The tax and the documents ' +
  '(docs/taxes.md): `SELLER_COUNTRY_NOT_SUPPORTED`: sellerCountry the United States, Portugal ' +
  'or Poland (`details.unsupported`). `SELLER_TAX_DATA_REQUIRED`: vatPayer true without ' +
  'sellerCountry, sellerTaxId or sellerTaxIdLabel (`details.fields`). ' +
  '`SELLER_COUNTRY_RATES_REQUIRED`: vatPayer true while the record of sellerCountry has no ' +
  'main rate. `SHOP_COUNTRY_RULE_REQUIRED`: vatPayer true while a country without customs has ' +
  'no rule (`details.countries`). `INVOICE_SERIES_REQUIRED`: invoiceMode set without ' +
  'invoicePrefix, creditNotePrefix, invoiceYearly or documentLocale (`details.fields`). ' +
  '`INVOICE_SERIES_SAME`: the same prefix for the invoices and the credit notes, or one of ' +
  'them the other with a year after it (F and F2026). ' +
  '`INVOICE_SERIES_TAKEN`: invoicePrefix a series the credit notes are numbered in, or ' +
  'creditNotePrefix one of the invoices (a series a year of it included). The fiscal ' +
  'receipts (RECEIPT_PROVIDER of the server): `RECEIPT_MOMENT_REQUIRED`: no receiptMoment while ' +
  'the provider makes receipts. `RECEIPT_MOMENT_WITHOUT_PROVIDER`: receiptMoment set while the ' +
  'server makes no receipts. `RECEIPT_PROVIDER_NOT_CONFIGURED`: receiptMoment set the first time ' +
  'while the server has no key of the provider. `RECEIPT_INVOICE_EVERY_ORDER_REQUIRED`: the ' +
  'provider makes receipts and invoiceMode is not every_order (a receipt registers an invoice). ' +
  '`RECEIPT_MOMENT_FIXED`: receiptMoment other than the one the law of the provider fixes ' +
  '(`details.moment`). `RECEIPT_SELLER_COUNTRY_NOT_SUPPORTED`: sellerCountry not one the ' +
  'provider serves (`details.supported`). `RECEIPT_MAX_ORDER_TOTAL_REQUIRED`: the receipt of the ' +
  'provider is a simplified invoice up to `details.limit` (fiskaly: 3000, Spain) and maxOrderTotal ' +
  'is none or larger.';

// what turning a language off does, in the description of both writes
const LOCALES_OFF_TEXT =
  'A language taken out of `enabledLocales` is taken from the people who have it, in the same ' +
  'transaction as the write: the accounts that are not deleted (their `locale`) and the ' +
  'subscriptions of the newsletters that are not ended are left with no language, and from then ' +
  'on are mailed in the language of the shop. A failure of that step refuses the whole write. ' +
  'The language that is turned on again brings no one back and no mail goes out: people have ' +
  'it again when they choose it in their profile or on the page that manages the subscription. ' +
  'The numbers of the people a language would leave are at GET ' +
  '/api/root/shop-settings/locale-counts, to show before the write.';

// root: every setting at once
const putShopSettingsSchema = {
  operationId: 'putShopSettings',
  summary: 'Set every setting of the data of the shop',
  description:
    'Every setting named, its value as it should be. A row is added for each setting whose ' +
    'value changes, none for one given as it already is; a row is never changed or removed, ' +
    'the latest row of a setting is its current value at once (the server keeps the values in ' +
    'memory, @config/shopSettings.js). The logo is not here, it has its own routes ' +
    '(POST and DELETE /api/root/shop-settings/logo). ' +
    LOCALES_OFF_TEXT,

  body: { $ref: 'putShopSettingsBodySchema#' },

  response: {
    200: {
      description: 'The data of the shop after the write.',
      $ref: 'shopSettingsValuesResponseSchema#',
    },
    400: { description: WRITE_REFUSALS, $ref: 'errorResponseSchema#' },
    500: {
      description: 'Unexpected server error while writing the data of the shop.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// root: one setting
const putShopSettingSchema = {
  operationId: 'putShopSetting',
  summary: 'Set one setting of the data of the shop',
  description:
    'The value of one setting (`key`, a field of PUT /api/root/shop-settings), of the shape ' +
    'that field takes there: a row for it, none when it already has the value. The rules ' +
    'between settings are checked on the values with this one changed (a pickup turned on ' +
    'needs its address and hours set already, for example). The logo has its own routes. ' +
    LOCALES_OFF_TEXT,

  params: { $ref: 'shopSettingKeyParamsSchema#' },
  body: { $ref: 'putShopSettingBodySchema#' },

  response: {
    200: {
      description: 'The data of the shop after the write.',
      $ref: 'shopSettingsValuesResponseSchema#',
    },
    400: {
      description: `A key that is not a setting root sets here (VALIDATION_ERROR). ${WRITE_REFUSALS}`,
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while writing the data of the shop.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// root: every row, the latest first
const getShopSettingsHistorySchema = {
  operationId: 'getShopSettingsHistory',
  summary: 'List the history of the data of the shop',
  description:
    'Every row of the settings, the latest first, or of one setting (`key`): the value it ' +
    'took, who set it (null for a row the server wrote to fill in a default) and when.',

  querystring: { $ref: 'shopSettingsHistoryQuerySchema#' },

  response: {
    200: {
      description: 'A page of rows.',
      $ref: 'shopSettingsHistoryResponseSchema#',
    },
    400: {
      description:
        'A limit out of range or a key that is no setting (VALIDATION_ERROR); CURSOR_INVALID.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while listing the history.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const localeCountsExample = {
  items: [
    { locale: 'en', accounts: 412, subscriptions: 188 },
    { locale: 'es', accounts: 37, subscriptions: 21 },
    { locale: 'uk', accounts: 1204, subscriptions: 760 },
  ],
};

// root: how many people each language would leave
const getShopLocaleCountsSchema = {
  operationId: 'getShopLocaleCounts',
  summary: 'Count the people who have each language',
  description:
    'How many accounts and how many subscriptions of the newsletters have each language, for the ' +
    'warning to show root before a language is turned off ("N accounts and M subscriptions will ' +
    'move to the language of the shop"): turning a language off leaves the people who have it ' +
    'with none (see PUT /api/root/shop-settings). A row for each language that at least one ' +
    'account or subscription has, in the order of the codes, whether the shop answers in it now ' +
    'or not; the people with no language are no row. `accounts` counts the accounts that are ' +
    'not deleted; `subscriptions` the subscriptions that are not ended (waiting for the ' +
    'confirmation, in force, paused after a complaint, stopped because the address does not ' +
    'exist), from the form and from accounts together.',

  response: {
    200: {
      description: 'The people of each language.',
      $ref: 'shopLocaleCountsResponseSchema#',
      examples: [localeCountsExample],
    },
    500: {
      description: 'Unexpected server error while counting.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// root: sets the logo, or replaces the one the shop has
const postShopLogoSchema = {
  operationId: 'setShopLogo',
  summary: 'Set the logo of the shop',
  description:
    'Puts a logo on the shop, or replaces the one it has (the old file is deleted): a row of ' +
    'the logo. The body is a form with one file, `image`, a jpeg, png or webp file by its ' +
    'content.',

  response: {
    200: {
      description: 'The data of the shop with its logo.',
      $ref: 'shopSettingsValuesResponseSchema#',
    },
    400: {
      description:
        '`MULTIPART_REQUIRED`: the body is not a form. `SHOP_LOGO_REQUIRED`: the form has no ' +
        '`image` file. `SHOP_LOGO_MULTIPLE`: the form has more than one. ' +
        '`SHOP_LOGO_STREAM_ERROR`: an empty file. `IMAGE_TYPE_NOT_ALLOWED`: not a jpeg, png or ' +
        'webp file. `IMAGE_INVALID`: the file storage cannot read the file.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while setting the logo.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// root: takes the logo off the shop
const deleteShopLogoSchema = {
  operationId: 'removeShopLogo',
  summary: 'Take the logo off the shop',
  description: 'Takes the logo off the shop and deletes its file: a row of the logo with none.',

  response: {
    200: {
      description: 'The data of the shop without its logo.',
      $ref: 'shopSettingsValuesResponseSchema#',
    },
    409: {
      description: '`SHOP_LOGO_NOT_SET`: the shop has no logo.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while taking the logo off.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

export const rootShopSettingsSchemas = withOpenApiSecurity(
  withOpenApiTag(
    {
      putShopSettingsSchema,
      putShopSettingSchema,
      getShopSettingsHistorySchema,
      getShopLocaleCountsSchema,
      postShopLogoSchema,
      deleteShopLogoSchema,
    },
    'root',
  ),
  openApiSecurity.accessTokenCookie,
);
