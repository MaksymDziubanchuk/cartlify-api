import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';

const adminStatsQueryExample = {
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-01-31T23:59:59.999Z',
};

const adminStatsResponseExample = {
  period: {
    from: '2026-01-01T00:00:00.000Z',
    to: '2026-01-31T23:59:59.999Z',
  },
  users: {
    total: 120,
    newInPeriod: 18,
    new7d: 5,
    new30d: 18,
    deletedInPeriod: 2,
    deleted7d: 1,
    deleted30d: 2,
    verifiedTotal: 96,
    verifiedRate: 80,
  },
  orders: {
    total: 75,
    confirmedTotal: 52,
    pendingCartsTotal: 23,
    byStatus: {
      pending: 12,
      unconfirmed: 11,
      waiting: 5,
      paid: 14,
      shipped: 9,
      delivered: 24,
      cancelled: 0,
    },
    revenue: {
      total: 12450.75,
      inPeriod: 3200.5,
      last7d: 820.25,
      last30d: 3200.5,
    },
    deliveryRevenue: {
      total: 410,
      inPeriod: 105,
      last7d: 25,
      last30d: 105,
    },
    returned: {
      total: 320.5,
      inPeriod: 80,
      last7d: 0,
      last30d: 80,
    },
    averageOrderValue: 239.44,
    itemsSold: 148,
  },
  products: {
    total: 260,
    activeTotal: 238,
    deletedTotal: 22,
    outOfStockTotal: 14,
    topProductsByRevenue: [
      {
        id: 10,
        name: 'Wireless headphones',
        revenue: 1499.7,
        quantitySold: 30,
      },
    ],
    topVariantsByRevenue: [
      {
        product: { id: 10, name: 'Wireless headphones', deleted: false },
        variant: {
          id: 31,
          position: 2,
          name: 'Wireless headphones \u2014 black',
          sku: 'WH-BLK',
          deleted: false,
        },
        revenue: 899.82,
        quantitySold: 18,
      },
    ],
    topCategoriesByRevenue: [
      {
        id: 1,
        name: 'Electronics',
        revenue: 4200.5,
        quantitySold: 84,
      },
    ],
  },
  reviews: {
    total: 90,
    ratedTotal: 82,
    newInPeriod: 16,
    avgRating: 4.4,
    negativeCount: 3,
  },
  money: {
    income: { items: 3095.5, delivery: 105, total: 3200.5, afterFees: 3197.5 },
    expenses: {
      costOfGoods: 1650.25,
      writeOffs: 42.5,
      shipping: 60,
      otherRefunds: 15,
      paymentFees: 3,
      total: 1767.75,
    },
    margin: { items: 1445.25, delivery: 45, total: 1432.75 },
  },
  createdAt: '2026-01-31T23:59:59.999Z',
};

// Schema for admin dashboard statistics
const getStatsSchema = {
  operationId: 'getAdminStats',
  summary: 'Get admin stats',
  description:
    'Returns aggregated dashboard statistics for users, orders, products and reviews. The period ' +
    'is [from, to), all time until now unless given: the money, the units sold and the average ' +
    'order count the orders paid in it (paidAt), cancelled later or not, `orders.returned` what ' +
    'went back with the returns in it (the lines of the money journal written in it: the ' +
    'transfers and the money sent outside the app, less their failures), the tops the net (the ' +
    'sales less the returns), the reviews and the users the ones made in it. The users are the ' +
    'accounts of buyers, admins and root are left out. `money` is the income, the expenses and ' +
    'the margins of the period, counted the way `summary` of GET /api/admin/reports/accounting ' +
    'counts them, in the same snapshot as the rest. ' +
    'The top of products (`topProductsByRevenue`) counts a product as the sum of all its ' +
    'variants; the top of variants (`topVariantsByRevenue`) lists the variants of the most money, ' +
    'each as `{ product, variant, revenue, quantitySold }`, so a product sold in two variants is ' +
    'one line of the first top and two lines of the second.',

  querystring: {
    $ref: 'adminStatsQuerySchema#',
    examples: [adminStatsQueryExample],
  },

  response: {
    200: {
      description: 'Admin statistics were returned successfully.',
      $ref: 'adminStatsResponseSchema#',
      examples: [adminStatsResponseExample],
    },

    400: {
      description:
        'Invalid admin stats query parameters: a period that ends before it starts (INVALID_STATS_PERIOD).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read admin statistics.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to read admin statistics.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading admin statistics.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const nothing = { units: 0, value: 0 };
const nothingReturned = { units: 0, revenue: 0, tax: 0, cost: 0 };

// the delivery of all orders in a period, as the report of the whole shop gives it
const deliveryExample = {
  income: { orders: 9, revenue: 45, tax: 0 },
  refunded: { orders: 1, revenue: 5, tax: 0 },
  shipping: { sends: 10, cost: 36.5, withoutCost: 2 },
  returnShipping: {
    sends: 1,
    cost: 4.5,
    withoutCost: 0,
    deducted: 0,
    deductedTax: 0,
    reimbursed: 0,
  },
  corrections: 0,
  result: 3.5,
};

// the money the payments moved past the statements in a period, as the report of the whole shop
// gives it
const paymentsExample = {
  disputes: { withdrawn: 30, reinstated: 10, used: 5, undecided: 0, result: -15 },
  handRefunds: {
    refunded: 30,
    compensations: 4,
    coverage: 20,
    undecided: 6,
    used: 20,
    result: -10,
  },
  latePayments: { received: 51, refunded: 40, result: 11 },
  compensations: { given: 4.13, tax: 0.87, result: -4.13 },
  decidedTax: 0,
  received: { buyers: 10, carriers: 0, corrections: 0, result: 10 },
};

// Schema for the accounting report
const getAccountingReportSchema = {
  operationId: 'getAccountingReport',
  summary: 'Get the accounting report',
  description:
    'The money of a period, from `from` (taken in) to `to` (left out), in the money of the ' +
    'shop, read from the money journal by the time its lines were written: the sales of the ' +
    'orders whose payment was written in it (cancelled later or not), at the prices they were ' +
    'paid with, their cost at the costs of the batches they took and the margin; the returns, ' +
    'the rows of the statements whose money was written in it (the transfers and the money sent ' +
    'outside the app; a failure of a transfer gives its money back in the period the failure ' +
    'came, so `units` and `revenue` of a period may be below 0), their money and the cost of ' +
    'the units that came back (booked when the money and the goods are both back), by the kind ' +
    'of the statement (`byKind`: the right of withdrawal, or the reason an admin gave); the ' +
    'net, the sales less the returns; `summary`, the income (the net items, the delivery less ' +
    'what went back, together), the expenses (what the net items cost, the write-offs, the ' +
    'sends, what the disputes and the refunds made by hand cost past the statements, together) ' +
    'and the margins (the items, the delivery, all of it); the batches taken in during it by ' +
    'source; the units written off in it by reason, at the costs of their batches (also the ' +
    'goods that came back and went out at once, as `customer_return`); and the stock, read from ' +
    'the stock log: at the start of the period, what came in, what went out, at the end, and ' +
    'apart the units on their way back. Every event is in the period it happened in: a return ' +
    'never changes the period its order was paid in. `productIds` keeps only the variants of ' +
    'these products, `variantIds` only these variants, `categoryId` the products of a category, ' +
    'with its whole branch unless `branch=false`. All of it comes from one snapshot. ' +
    'The `delivery` is of all orders and of no product, so it is none (null) in a report of some ' +
    'products, variants or of a category: what the orders paid in the period paid for it (by ' +
    'the time of the payment), what went back with the returns (by the time its money was ' +
    'written, less the failures), what the sends and the parcels back cost the shop (the sends ' +
    'and the parcels by the time they went, their costs with the corrections by the time they ' +
    'were written; the ones with no cost are counted apart in `withoutCost`), and the result. ' +
    'So are the `payments` past the statements: what the bank took for the disputes and gave ' +
    'back, the refunds made by hand in the dashboard of the provider (by what root or the system ' +
    'decided they were: a compensation, coverage of what a statement owes, not decided yet), ' +
    'what the transfers of statements took of both as money the buyer had back (`used`, in the ' +
    'returns), and the payments the orders could not take with what of them went back (a result ' +
    'that is not 0 is money of buyers still at the shop, no income). ' +
    'This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminAccountingQuerySchema#',
    examples: [{ from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }],
  },

  response: {
    200: {
      description: 'The report of the period.',
      $ref: 'adminAccountingResponseSchema#',
      examples: [
        {
          period: { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' },
          currency: 'eur',
          sales: { orders: 12, units: 30, revenue: 1500, tax: 315, cost: 900, margin: 600 },
          returns: {
            orders: 1,
            units: 2,
            revenue: 100,
            tax: 21,
            cost: 60,
            byKind: {
              withdrawal: { units: 2, revenue: 100, tax: 21, cost: 60 },
              refused: nothingReturned,
              defect: nothingReturned,
              wrong_item: nothingReturned,
              damaged: nothingReturned,
              goodwill: nothingReturned,
              shop_cancel: nothingReturned,
              not_delivered: nothingReturned,
              other: nothingReturned,
            },
          },
          net: { units: 28, revenue: 1400, tax: 294, cost: 840, margin: 560, marginPercent: 40 },
          summary: {
            income: { items: 1500, delivery: 45, total: 1545, afterFees: 1541 },
            expenses: {
              costOfGoods: 900,
              writeOffs: 90,
              shipping: 36.5,
              otherRefunds: 25,
              paymentFees: 4,
              total: 1051.5,
            },
            margin: { items: 600, delivery: 8.5, total: 493.5 },
          },
          purchases: {
            units: 50,
            value: 1500,
            bySource: {
              supplier: { units: 48, value: 1450 },
              surplus: { units: 1, value: 30 },
              customer_return: { units: 1, value: 20 },
            },
          },
          writeOffs: {
            units: 3,
            value: 90,
            byReason: {
              damaged: { units: 2, value: 60 },
              defective: nothing,
              expired: nothing,
              shortage: { units: 1, value: 30 },
              returned_to_supplier: nothing,
              other: nothing,
              customer_return: nothing,
            },
          },
          stock: {
            opening: { units: 100, value: 3000 },
            received: { units: 50, value: 1500 },
            left: { units: 30, value: 900 },
            closing: { units: 120, value: 3600 },
            onTheWayBack: { units: 1, value: 30 },
          },
          delivery: deliveryExample,
          payments: paymentsExample,
        },
      ],
    },
    400: {
      description:
        'Invalid query: a date that is not a date or product or variant ids that are not ids ' +
        '(VALIDATION_ERROR), a period that ends before it starts (INVALID_STATS_PERIOD), an id ' +
        'past the largest or more than 100 ids (PRODUCT_IDS_INVALID, VARIANT_IDS_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the report.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'The category of `categoryId` does not exist (CATEGORY_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while counting the report.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// ids: the report takes productIds and variantIds; cursor: it is paged (a report of every row has none)
const reportErrors = (what: string, { ids = false, cursor = true } = {}) => ({
  400: {
    description:
      'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
      '(INVALID_STATS_PERIOD)' +
      (cursor ? ', a cursor of another sort (CURSOR_INVALID)' : '') +
      (ids
        ? ', ids that are too many or too large (PRODUCT_IDS_INVALID, VARIANT_IDS_INVALID).'
        : '.'),
    $ref: 'errorResponseSchema#',
  },
  401: {
    description: `Authentication is required to read ${what}.`,
    $ref: 'errorResponseSchema#',
  },
  403: {
    description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
    $ref: 'errorResponseSchema#',
  },
  404: {
    description: 'The category asked for does not exist (CATEGORY_NOT_FOUND).',
    $ref: 'errorResponseSchema#',
  },
  500: {
    description: `Unexpected server error while counting ${what}.`,
    $ref: 'errorResponseSchema#',
  },
});

const MONEY_TEXT =
  'For each row: the sales of the orders paid in the period (cancelled later or not), at their ' +
  'prices and the costs of the batches they took, with the margin and its percent of the ' +
  'revenue (none without a revenue); the returns, the rows whose money went back in it (by ' +
  'the time it went back), and the net, the sales less the returns; the units written off, and ' +
  'the margin of the net after them (`afterWriteOffs`); the units taken in, at their costs; and ' +
  'the stock (`stock`: opening, received, left, closing, from the stock log, and the units on ' +
  'their way back). Every event is in the period it happened in. ';

const CSV_TEXT =
  '`format=csv` gives the same as a csv file for the accountant (utf-8 with a byte order ' +
  'mark, commas, money to the cent with a point, a text that looks like a formula kept as ' +
  'text), every row and no pages.';

// the answer of format=csv: the file itself, sent as it is (content-disposition names it)
const CSV_FILE_SCHEMA = { type: 'string', description: 'The rows of the report as a csv file.' };

// Schema for the money of each product
const getAccountingProductsSchema = {
  operationId: 'getAccountingProducts',
  summary: 'Get the accounting by product',
  description:
    'The money of each product of a period, from `from` (taken in, all time without it) to ' +
    '`to` (left out, now without it): every product of the filter that sold, was cancelled, ' +
    'written off or taken in during it, or has stock left. A row is a PRODUCT (`{ product, ' +
    'category, ... }`): the money of all its variants of the filter added up, so a product ' +
    'with three variants is one row. GET /api/admin/reports/accounting/variants has a row for ' +
    'each variant, and its rows add up to these. ' +
    MONEY_TEXT +
    'And what the batches of the product have left now. A product removed from the catalog ' +
    'stays with its history (`product.deleted`). `productIds` keeps the variants of those ' +
    'products, `variantIds` only those variants (the product is the sum of the variants asked ' +
    'for; both: the variants of those products among them), `categoryId` a category, with its ' +
    'whole branch unless `branch=false`. Sorted by `sortBy` (revenue by default; `name` is the ' +
    'name of the product) and `sortOrder`, a page at a time with `nextCursor`; `totals` are of ' +
    'every product of the filter. ' +
    CSV_TEXT +
    ' The totals are its last line. This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminReportProductsQuerySchema#',
    examples: [{ from: '2026-10-01T00:00:00.000Z', sortBy: 'margin', sortOrder: 'desc' }],
  },

  response: {
    200: {
      description: 'The products of the page and the totals; a csv file with format=csv.',
      content: {
        'application/json': { schema: { $ref: 'adminReportProductsResponseSchema#' } },
        'text/csv': { schema: CSV_FILE_SCHEMA },
      },
    },
    ...reportErrors('the report by product', { ids: true }),
  },
} satisfies FastifySchema;

// Schema for the money of each variant, with its product
const getAccountingVariantsSchema = {
  operationId: 'getAccountingVariants',
  summary: 'Get the accounting by variant',
  description:
    'The money of each VARIANT of a period, the breakdown of GET ' +
    '/api/admin/reports/accounting/products: the same columns, filters (`productIds`, ' +
    '`variantIds`, `categoryId`, `branch`), period, sorts, pages and csv file, with the variant ' +
    'in every row (`{ product, variant, category, ... }`: the id, the place, the name and the ' +
    'article number of the variant, whether it is taken out of sale). Every variant of the ' +
    'filter that sold, was cancelled, written off or taken in during the period, or has stock ' +
    'left, is a row; the money of a whole product is the sum of its rows, and `totals` are those ' +
    'of the report by product. ' +
    MONEY_TEXT +
    'And what the batches of the variant have left now. A product removed from the catalog ' +
    'stays with its history (`product.deleted`; its variants are `variant.deleted`). Sorted by ' +
    '`sortBy` (revenue by default; `name` is the name of the variant) and `sortOrder`, a page ' +
    'at a time with `nextCursor` (a cursor of the report by product is CURSOR_INVALID here). ' +
    CSV_TEXT +
    ' The totals are its last line. This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminReportProductsQuerySchema#',
    examples: [
      { from: '2026-10-01T00:00:00.000Z', productIds: '10', sortBy: 'revenue', sortOrder: 'desc' },
    ],
  },

  response: {
    200: {
      description: 'The variants of the page and the totals; a csv file with format=csv.',
      content: {
        'application/json': { schema: { $ref: 'adminReportVariantsResponseSchema#' } },
        'text/csv': { schema: CSV_FILE_SCHEMA },
      },
    },
    ...reportErrors('the report by variant', { ids: true }),
  },
} satisfies FastifySchema;

// Schema for the money of each category
const getAccountingCategoriesSchema = {
  operationId: 'getAccountingCategories',
  summary: 'Get the accounting by category',
  description:
    'The money of each category of a period, the sum of the variants of its products: by ' +
    'default with its whole branch, so a parent has the money of its children in it and the rows ' +
    'are not added up; `branch=false` counts the own products of each category only. ' +
    '`categoryId` gives that one category. ' +
    MONEY_TEXT +
    'And what the batches have left now. Every category, with nothing in the period too, sorted ' +
    'by `sortBy` and `sortOrder`. ' +
    CSV_TEXT +
    ' This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminReportCategoriesQuerySchema#',
    examples: [{ from: '2026-10-01T00:00:00.000Z', sortBy: 'revenue' }],
  },

  response: {
    200: {
      description: 'The categories; a csv file with format=csv.',
      content: {
        'application/json': { schema: { $ref: 'adminReportCategoriesResponseSchema#' } },
        'text/csv': { schema: CSV_FILE_SCHEMA },
      },
    },
    ...reportErrors('the report by category', { cursor: false }),
  },
} satisfies FastifySchema;

// Schema for the money of each step of time
const getAccountingTimelineSchema = {
  operationId: 'getAccountingTimeline',
  summary: 'Get the accounting by day, week or month',
  description:
    'The money of a period step by step: the days, the weeks from monday or the months of the ' +
    'calendar of the shop (`timeZone`, SHOP_TIME_ZONE), the first and the last step cut to the ' +
    'period, up to 400 steps (REPORT_PERIOD_TOO_LONG, `details.maxSteps`). Without `from` the ' +
    'period is the step of `to` and the eleven before it. ' +
    MONEY_TEXT +
    'Each step in the order of time, or by `sortBy`; the sum of the variants of `productIds` ' +
    '(the products), of `variantIds` or of a category. The `delivery` and the `payments` of ' +
    'each step are of all orders, and none (null) with `productIds`, `variantIds` or ' +
    '`categoryId`; the csv has their columns empty then. `summary` of each step is its income, ' +
    'its expenses and its margins, as in the report of the period. ' +
    CSV_TEXT +
    ' This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminReportTimelineQuerySchema#',
    examples: [{ from: '2026-01-01T00:00:00.000Z', step: 'month' }],
  },

  response: {
    200: {
      description: 'The steps of the period; a csv file with format=csv.',
      content: {
        'application/json': { schema: { $ref: 'adminReportTimelineResponseSchema#' } },
        'text/csv': { schema: CSV_FILE_SCHEMA },
      },
    },
    ...reportErrors('the report by time', { cursor: false }),
    400: {
      description:
        'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
        '(INVALID_STATS_PERIOD), more than 400 steps (REPORT_PERIOD_TOO_LONG), ids that are ' +
        'too many or too large (PRODUCT_IDS_INVALID, VARIANT_IDS_INVALID).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the report of the tax for the declarations (docs/taxes.md)
const vatRowSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['rule', 'country', 'taxNumber', 'rate', 'net', 'tax', 'gross'],
  properties: {
    rule: {
      type: ['string', 'null'],
      enum: ['seller', 'recipient', 'none', 'buyer_at_receipt', null],
      description:
        'The rule of the tax: the tax of the country of the shop, the tax of the country of the ' +
        'recipient, no tax, the tax the buyer pays on receipt; null for a sale of a shop that took ' +
        'no tax.',
    },
    country: { type: ['string', 'null'], description: 'The country the sale is taxed in.' },
    taxNumber: {
      type: ['string', 'null'],
      description: 'The tax number root wrote for a country taxed by the rule recipient.',
    },
    rate: {
      'x-money': 'shop',
      type: ['number', 'null'],
      description: 'The rate; null: the part without a tax.',
    },
    net: { 'x-money': 'shop', type: 'number' },
    tax: { 'x-money': 'shop', type: 'number' },
    gross: { 'x-money': 'shop', type: 'number' },
  },
} as const;

const vatRowsSchema = { type: 'array', items: vatRowSchema } as const;

const getVatReportSchema = {
  operationId: 'getVatReport',
  summary: 'Get the report of the tax for the declarations',
  description:
    'The tax of the money of a period, from `from` (taken in) to `to` (left out), from the ' +
    'money journal: each line of money of an order holds its tax share by share of the copy of ' +
    'the order (each item and the delivery with the rule, the country and the rate the ' +
    'confirmation fixed). By the rule, the country and the rate: `sales`, the payments; ' +
    '`returns`, the money that went back to the buyers (a refund when it was sent, money sent ' +
    'outside the app, and money given back by hand or taken by a bank once root or the system ' +
    'decided what it was for, in the moment of the decision; a decision made again turns the ' +
    'old shares round here; below 0); `failures`, the money that came back to the shop after it ' +
    '(a refund that failed after it was sent, money the buyer gave back); ' +
    '`total`, all of them together. A refund in parts meets the tax of its items to the cent (the ' +
    'rule of the remainder), the same as the credit notes. Every event is in the period it ' +
    'happened in: a period that is over never changes. A country taxed by the rule recipient ' +
    'names the tax number root wrote for it. The tax of the purchases is not kept. In the money ' +
    'of the shop. This operation is restricted to privileged users.',
  querystring: {
    $ref: 'adminStatsQuerySchema#',
    examples: [{ from: '2026-10-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' }],
  },
  response: {
    200: {
      description: 'The tax of the period.',
      type: 'object',
      additionalProperties: false,
      required: ['from', 'to', 'currency', 'sales', 'returns', 'failures', 'total'],
      properties: {
        from: { type: 'string', format: 'date-time' },
        to: { type: 'string', format: 'date-time' },
        currency: { type: 'string', description: 'The currency of the shop, ISO 4217.' },
        sales: vatRowsSchema,
        returns: vatRowsSchema,
        failures: vatRowsSchema,
        total: vatRowsSchema,
      },
    },
    400: {
      description:
        'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
        '(INVALID_STATS_PERIOD).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the report of the tax.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while counting the report of the tax.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// period: the list is filtered by from and to; expiresBy: by the last good day of a batch
const stockErrors = (what: string, filter: 'period' | 'expiresBy') => ({
  400: {
    description:
      'Invalid query: a wrong field (VALIDATION_ERROR), ' +
      (filter === 'period'
        ? 'a period that ends before it starts or a date of the year 0 (INVALID_STATS_PERIOD), '
        : 'a last day of the year 0 (EXPIRES_BY_INVALID), ') +
      'a cursor of another order or past the ids (CURSOR_INVALID).',
    $ref: 'errorResponseSchema#',
  },
  401: {
    description: `Authentication is required to read ${what}.`,
    $ref: 'errorResponseSchema#',
  },
  403: {
    description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
    $ref: 'errorResponseSchema#',
  },
  500: {
    description: `Unexpected server error while reading ${what}.`,
    $ref: 'errorResponseSchema#',
  },
});

// Schema for the batches of the stock
const getStockBatchesSchema = {
  operationId: 'getStockBatches',
  summary: 'List the batches of the stock',
  description:
    'Each batch of a variant (`variant`, with its `product`) with what it came in with ' +
    '(`quantity`, `unitCost`), what is left of it ' +
    '(`remaining`, `value` at its cost), the units of the paid orders (`sold`, a return puts ' +
    'them back) and the units written off; the delivery it came with (`deliveryId`, the ' +
    'supplier, the invoice, the note and the admin who took it in); `expired` when its last ' +
    'good day is behind the day of the shop (SHOP_TIME_ZONE): such units are not sold and wait ' +
    'for a write-off. `productId` keeps the batches of all the variants of a product, ' +
    '`variantId` those of one variant. A page at a time, newest first unless sorted ' +
    'otherwise. What the goods cost is money of the shop: an admin without the right of the ' +
    'money gets `unitCost` and `value` null, and no sort by them (403 ' +
    'MONEY_MANAGER_REQUIRED). This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminStockBatchesQuerySchema#',
    examples: [{ inStock: true, sortBy: 'expiresAt', sortOrder: 'asc' }],
  },

  response: {
    200: { description: 'A page of batches.', $ref: 'adminStockBatchesResponseSchema#' },
    ...stockErrors('the batches', 'expiresBy'),
    403: {
      description:
        'The current actor is not admin or root (INSUFFICIENT_ROLE); `MONEY_MANAGER_REQUIRED`: ' +
        'a sort by `unitCost` or `value` asked by an admin without the right of the money.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const patchStockBatchSchema = {
  operationId: 'correctStockBatch',
  summary: 'Correct a batch written wrong',
  description:
    'Root corrects a batch written wrong at its delivery, with the reason (`note`): the cost of a ' +
    'unit (`unitCost`), only while no unit of the batch left it (a unit sold, written off or held ' +
    'by a paid order went at the old cost, and a period that is over keeps it), and the last good ' +
    'day (`expiresAt`, null for none), past or not, at any time. The stock log keeps a line ' +
    '`stock.batch_correct` that moves no units: a new cost moves the value of the units in the ' +
    'period of the correction (the purchases and the stock of the accounting reports), the delivery ' +
    'keeps its own cost in its period. The admin log keeps a line STOCK_BATCH_CORRECT with the old ' +
    'and the new values. The answer is the batch as the list of the batches shows it.',

  params: { $ref: 'adminStockBatchParamsSchema#', examples: [{ batchId: '7' }] },
  body: {
    $ref: 'adminStockBatchCorrectBodySchema#',
    examples: [{ unitCost: 1.25, note: 'The invoice says 1.25 a unit, 12.50 was typed.' }],
  },

  response: {
    200: { description: 'The batch was corrected.', $ref: 'adminStockBatchesResponseSchema#' },
    400: {
      description:
        'Invalid request: a wrong field, no cost and no day to correct (VALIDATION_ERROR); a ' +
        'cost with more decimals than the money of the shop has (BATCH_UNIT_COST_INVALID); the ' +
        'values the batch has already (STOCK_BATCH_CORRECTION_EMPTY).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'The batch is not there (STOCK_BATCH_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'A unit of the batch left it already: its cost is kept (STOCK_BATCH_COST_LOCKED).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the journal of the stock
const getStockMovementsSchema = {
  operationId: 'getStockMovements',
  summary: 'List the steps of the stock',
  description:
    'Every step of the stock of a variant (`variant`, with its `product`) in one list: a ' +
    'delivery and a write-off (a line for each variant, with the admin), a sale (the units a ' +
    'paid order took, at the payment), a return (the units that came back with a statement of ' +
    'return, also the cancel of a paid order, back in the same batches) and a return write-off ' +
    '(the units of a return that went out at once, written off or lost). ' +
    '`quantity` and `value` are the change: in above 0, out below; `batches` are the batches ' +
    'in the order the units were taken. `productId` keeps the steps of all the variants of a ' +
    'product, `variantId` those of one variant. Newest first unless asked; a page at a time. ' +
    'This operation is restricted to privileged users.',

  querystring: {
    $ref: 'adminStockMovementsQuerySchema#',
    examples: [{ productId: 10, kind: 'delivery,writeOff' }],
  },

  response: {
    200: { description: 'A page of steps.', $ref: 'adminStockMovementsResponseSchema#' },
    ...stockErrors('the journal of the stock', 'period'),
  },
} satisfies FastifySchema;

// Group admin routes under the admin Swagger tag
// Schema for the admin log
const getAuditLogSchema = {
  operationId: 'getAdminAuditLog',
  summary: 'Get the admin log',
  description:
    'The lines of the admin log, the newest first unless sorted: who did what to what, the ' +
    'changes, the address and the browser of the request (none for the work of the server ' +
    'alone), and the `event` that made the line, finer than the action (`product.update_batch`, ' +
    '`order.pickup_ready_bulk`; GET /api/admin/log-events lists them). Filters: the account ' +
    '(`actorId`), the role it wrote with (`actorRole`), the thing (`entityType`, `entityId`), ' +
    'the actions (`actions`), a field among the changes (`field`), the events (`events`), the ' +
    'period (`from` taken in, `to` left out). `sortBy` takes any simple column, `columns` the ' +
    'columns of the answer and of the csv. `format=csv` gives every line of the filters as a ' +
    'file, without pages. Admin and root read the same lines with the same filters; for an ' +
    'admin the data of root (who, the address, the browser, the things and changes about its ' +
    'account) are left out, only its role is there. The newsletters write lines of their own: ' +
    'root giving an admin the right to run them or taking it away (the thing is the account, ' +
    'action `NEWSLETTER_MANAGER_CHANGE`), a newsletter made, changed, planned, stopped and so on ' +
    '(`newsletter_campaign`, `NEWSLETTER_CAMPAIGN_CHANGE`), a subscriber erased by an admin ' +
    '(the address made anonymous, `newsletter_subscriber`, `NEWSLETTER_SUBSCRIBER_DELETE`, event ' +
    '`newsletter.subscriber_erased`), an address blocked for the ' +
    'public form added or taken off (`newsletter_block`, `NEWSLETTER_BLOCK_CHANGE`); their ' +
    'events start with `newsletter.`. Root giving an admin the right to handle the money or ' +
    'taking it away is a line about the account too (action `MONEY_MANAGER_CHANGE`, events ' +
    '`payment.manager_granted`, `payment.manager_revoked`).',

  querystring: { $ref: 'adminAuditLogQuerySchema#' },

  response: {
    200: {
      description: 'The lines of the page; a csv file with format=csv.',
      content: {
        'application/json': { schema: { $ref: 'adminAuditLogResponseSchema#' } },
        'text/csv': { schema: CSV_FILE_SCHEMA },
      },
    },
    400: {
      description:
        'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
        '(INVALID_STATS_PERIOD), a column or an event the log has not (LOG_COLUMNS_INVALID, ' +
        'LOG_EVENTS_INVALID, `details.allowed`), a cursor of another list or sort (CURSOR_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the admin log.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the admin log.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the way the other journals answer: the same errors and the same csv
const journalResponse = (what: string, schemaId: string) => ({
  200: {
    description: 'The lines of the page; a csv file with format=csv.',
    content: {
      'application/json': { schema: { $ref: `${schemaId}#` } },
      'text/csv': { schema: CSV_FILE_SCHEMA },
    },
  },
  400: {
    description:
      'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
      '(INVALID_STATS_PERIOD), a column or an event the journal has not (LOG_COLUMNS_INVALID, ' +
      'LOG_EVENTS_INVALID, `details.allowed`), a cursor of another list or sort (CURSOR_INVALID).',
    $ref: 'errorResponseSchema#',
  },
  401: {
    description: `Authentication is required to read ${what}.`,
    $ref: 'errorResponseSchema#',
  },
  403: {
    description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
    $ref: 'errorResponseSchema#',
  },
  500: {
    description: `Unexpected server error while reading ${what}.`,
    $ref: 'errorResponseSchema#',
  },
});

const JOURNAL_TEXT =
  'Sorted by any simple column (`sortBy`, `sortOrder`), within a period (`from` taken in, `to` ' +
  'left out), for the events asked for (`events`, GET /api/admin/log-events lists them), with the ' +
  'columns asked for (`columns`); `format=csv` gives every line of the filters as a file. Admin ' +
  'and root read the same lines with the same filters; for an admin the data of root (who, ' +
  'the address, the browser) are left out, only its role is there.';

// Schema for the log of prices
const getPriceLogSchema = {
  operationId: 'getAdminPriceLog',
  summary: 'Get the log of prices',
  description:
    'Every change of the price of every variant, a line for each variant with its product: the ' +
    'old and the new price, how it was given (`mode`, `value`), who did it and the `event` that ' +
    'made the line (a price of one variant, of many, of a selection, the start of a sale, its ' +
    'end). A line with `endsAt` starts a sale. Filters: `productId`, `variantId`, `actorId`, ' +
    '`mode`. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminPriceLogQuerySchema#',
    examples: [{ variantId: 31, events: 'price.set,price.bulk', sortBy: 'newPrice' }],
  },
  response: journalResponse('the log of prices', 'adminPriceLogResponseSchema'),
} satisfies FastifySchema;

// Schema for the stock log
const getStockLogSchema = {
  operationId: 'getAdminStockLog',
  summary: 'Get the stock log',
  description:
    'Every change of the quantity of a variant, a line for each variant for each change: how ' +
    'many units came in (above 0) or went out (below 0), the stock after it (`stockAfter`), the ' +
    '`event` that made it (`stock.delivery`, `stock.write_off`, `stock.sale` at the payment of an ' +
    'order, `stock.return` for the units that came back with a statement of return (also the ' +
    'cancel of a paid order), `stock.return_write_off` for the ones that went out again at ' +
    'once, `stock.return_undo` for the ones root took back off the shelf with a result of a ' +
    'statement set by mistake), the operation ' +
    'it belongs to (`deliveryId` of a delivery, `writeOffId` of a write-off, `orderId` of an ' +
    'order: every operation that touched many variants carries one id in all its lines, the same ' +
    'id its answer or the admin log line gives), who did it (none for the sale at a payment, which ' +
    'the system makes), the address and the browser of the request, and what the change was made ' +
    'of (`changes`: the batches with their costs, the reason, the supplier, the invoice, the ' +
    'note). A reserve of units and its release do not change the stock and have no line. For a ' +
    'variant whose stock only moved through the routes of the shop, the sum of its `quantityChange` ' +
    'is its stock and the last `stockAfter` is its stock. Filters: `productId` (all its ' +
    'variants), `variantId`, `deliveryId`, `writeOffId`, `orderId`. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminStockLogQuerySchema#',
    examples: [{ variantId: 31, events: 'stock.sale,stock.return', sortBy: 'quantityChange' }],
  },
  response: journalResponse('the stock log', 'adminStockLogResponseSchema'),
} satisfies FastifySchema;

// Schema for the money log
const getMoneyLogSchema = {
  operationId: 'getAdminMoneyLog',
  summary: 'Get the money log',
  description:
    'Every movement of money, a line for each part of it, only added to: the payment of an ' +
    'order (`money.payment`, the goods and the delivery), a payment the order could not take ' +
    '(`money.late_payment`), a refund asked of the provider (`money.refund`: of a statement of ' +
    'return in parts with one `transferKey`, of a late payment, or made by hand in the dashboard ' +
    'of the provider, `byDashboard`) with where it stands (`state`: `in_transit`, then `sent`, ' +
    'with `refundId`), its failure (`money.refund_failed`, the opposite sum, the line it reverses ' +
    'in `coversId`, the reason in `failure` and `failureText`; the line of the refund stays in ' +
    'transit), the money sent to the buyer outside the app (`money.outside`, with `method`, ' +
    '`note` and the day it really happened, `happenedAt`), money that came to the shop outside ' +
    'the app (`money.received`: from the buyer, or from a carrier for a send), what the shop paid ' +
    'a carrier (`money.return_parcel_cost`, `money.shipping_cost`) and what a carrier gave back ' +
    'for a label voided (`money.shipping_refund`), what the bank took and gave back for a dispute ' +
    '(`money.dispute_withdrawn`, `money.dispute_reinstated`, with `disputeId`) and the correction ' +
    'of a sum a person wrote (`money.correction`). A line is a movement of money, never 0: what it ' +
    'was for is written into it. `amount` is to the cent, above 0 to the shop and below 0 ' +
    'from it; the line names what it is about (`orderId`, the buyer `userId` and `user`, ' +
    '`returnId`, the parcel or the send, `disputeId`), the payment at the provider (`paymentId`), ' +
    'who did it (none for the work of the system: the webhook, the worker), the address and the ' +
    'browser of the request, and what it is made of (`meta`: the rows of a statement a transfer ' +
    'pays). The reports go by `createdAt`, the time of the database. Filters: `orderId`, ' +
    '`userId`, `returnId`, `disputeId`, `paymentId`, `purpose`, `state` (where a refund stands), ' +
    'and one for every other column: who and with which role, the part, the currency, the bounds ' +
    'of the sum (`amountFrom`, `amountTo`), the send, the line it names (`coversId`), the ' +
    'provider, the ids at the provider and of the app, a part of the reference of the bank and of ' +
    'the note, `byDashboard`, the reason of a failure, the way and the decision on the money, the ' +
    'time of the state of a refund and the day money really moved (`stateFrom`, `stateTo`, ' +
    '`happenedFrom`, `happenedTo`), the address and a part of the browser. `sums` gives the ' +
    'sum of every line of the filters for each currency; GET /api/admin/money-log/groups takes ' +
    'them together by their keys. ' +
    JOURNAL_TEXT +
    ' The account of root as the buyer is left out for an admin the same way.',
  querystring: {
    $ref: 'adminMoneyLogQuerySchema#',
    examples: [
      {
        orderId: 42,
        events: 'money.refund,money.refund_failed',
        state: 'in_transit',
        sortBy: 'amount',
      },
    ],
  },
  response: journalResponse('the money log', 'adminMoneyLogResponseSchema'),
} satisfies FastifySchema;

// the groups of a journal: its filters, the keys, the sort, a page by an offset
const groupsResponse = (what: string, schemaId: string) => ({
  200: {
    description: 'The groups of the page; a csv file with format=csv.',
    content: {
      'application/json': { schema: { $ref: `${schemaId}#` } },
      'text/csv': { schema: CSV_FILE_SCHEMA },
    },
  },
  400: {
    description:
      'Invalid query: a wrong field (VALIDATION_ERROR), a period that ends before it starts ' +
      '(INVALID_STATS_PERIOD), an event the journal has not (LOG_EVENTS_INVALID), a key the ' +
      'journal does not group by or more than three (LOG_GROUP_INVALID, `details.allowed`), a sort ' +
      'by a key not in groupBy (LOG_SORT_INVALID).',
    $ref: 'errorResponseSchema#',
  },
  401: {
    description: `Authentication is required to read ${what}.`,
    $ref: 'errorResponseSchema#',
  },
  403: {
    description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
    $ref: 'errorResponseSchema#',
  },
  500: {
    description: `Unexpected server error while reading ${what}.`,
    $ref: 'errorResponseSchema#',
  },
});

const getStockLogGroupsSchema = {
  operationId: 'getAdminStockLogGroups',
  summary: 'Get the stock log taken together',
  description:
    'The lines of the stock log with the filters of GET /api/admin/stock-log taken together by ' +
    'one to three keys (`groupBy`: the event, who and with which role, the product, the variant, ' +
    'the category, the order, the delivery, the write-off, the day, the week, the month): each ' +
    'group with its keys, how many lines (`count`) and the sum of their changes ' +
    '(`quantityChange`). Sorted by a key, the count or the sum (`count` unless given), a page at ' +
    'a time (`limit`, `offset`, `total` of the groups); `format=csv` gives every group. For an ' +
    'admin the account of root is one group of the id 0.',
  querystring: {
    $ref: 'adminStockLogGroupsQuerySchema#',
    examples: [{ groupBy: 'event,month', from: '2026-01-01T00:00:00.000Z', sortBy: 'month' }],
  },
  response: groupsResponse('the stock log', 'adminStockLogGroupsResponseSchema'),
} satisfies FastifySchema;

const getMoneyLogGroupsSchema = {
  operationId: 'getAdminMoneyLogGroups',
  summary: 'Get the money log taken together',
  description:
    'The lines of the money log with the filters of GET /api/admin/money-log taken together by ' +
    'one to three keys (`groupBy`: the event, the purpose, the part, the currency, the provider, ' +
    'the state, the reason of a failure, the way, the decision on the money, who and with which ' +
    'role, the buyer, the order, the statement, the dispute, the day, the week, the month): each ' +
    'group with its keys, how many lines (`count`) and their sum with its sign (`amount`). ' +
    'Sorted by a key, the count or the sum (`count` unless given), a page at a time (`limit`, ' +
    '`offset`, `total` of the groups); `format=csv` gives every group. For an admin the account ' +
    'of root, as the actor and as the buyer, is one group of the id 0.',
  querystring: {
    $ref: 'adminMoneyLogGroupsQuerySchema#',
    examples: [{ groupBy: 'purpose,month', events: 'money.refund', sortBy: 'amount' }],
  },
  response: groupsResponse('the money log', 'adminMoneyLogGroupsResponseSchema'),
} satisfies FastifySchema;

// Schema for the journal of the statements of return
const getReturnLogSchema = {
  operationId: 'getAdminReturnLog',
  summary: 'Get the log of the statements of return',
  description:
    'Every step of every statement of return, whoever took it: the buyer (also of the public ' +
    'form), an admin, root, or the system (no actor). A line has the statement with its code ' +
    '(`returnId`, `code`) and its order, the step (`event`) and what it was (`changes`); a step of ' +
    'several statements is a line of each. The movements of money are named by their lines of the ' +
    'money log (`moneyLogIds`), the goods that moved are in the stock log by the row of the ' +
    'statement. The line of the admin or the system log of the same action names the lines here ' +
    '(`returnLogIds`). The address and the browser are there in the lines of a buyer only. Filters: ' +
    '`returnId`, `orderId`, `actorId`, `actorRole`, `ip`, `userAgent`. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminReturnLogQuerySchema#',
    examples: [{ returnId: 12, events: 'return.receive,return.refund', sortBy: 'id' }],
  },
  response: journalResponse('the log of the statements', 'adminReturnLogResponseSchema'),
} satisfies FastifySchema;

const getReturnLogGroupsSchema = {
  operationId: 'getAdminReturnLogGroups',
  summary: 'Get the log of the statements taken together',
  description:
    'The lines of the log of the statements with the filters of GET /api/admin/return-log taken ' +
    'together by one to three keys (`groupBy`: the event, who and with which role, the statement, ' +
    'the order, the day, the week, the month): each group with its keys and how many lines ' +
    '(`count`); the system is the group without an actor. Sorted by a key or the count (`count` ' +
    'unless given), a page at a time (`limit`, `offset`, `total` of the groups); `format=csv` gives ' +
    'every group. For an admin the account of root is one group of the id 0.',
  querystring: {
    $ref: 'adminReturnLogGroupsQuerySchema#',
    examples: [{ groupBy: 'event,month', from: '2026-01-01T00:00:00.000Z', sortBy: 'month' }],
  },
  response: groupsResponse('the log of the statements', 'adminReturnLogGroupsResponseSchema'),
} satisfies FastifySchema;

// Schema for the system log
const getSystemLogSchema = {
  operationId: 'getAdminSystemLog',
  summary: 'Get the system log',
  description:
    'What the automation of the app did by itself: the webhooks of the providers of the ' +
    'payments, the delivery and the mail, the workers, the tasks (`source`). A line says what ' +
    'happened to what and why (`meta`); a failure has `outcome` failed and its `errorCode`; ' +
    'the requests from outside refused (a wrong signature, an event of nothing of the shop) are ' +
    'counted on one line an hour (`outcome` rejected, `count`). An action of a person is a line ' +
    'of the admin log, never of this one; the money and the stock keep their own journals. ' +
    'Filters: `source`, `entityType`, `entityId`, `outcome`, `errorCode`. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminSystemLogQuerySchema#',
    examples: [{ source: 'worker.order_timeout', outcome: 'done', sortBy: 'createdAt' }],
  },
  response: journalResponse('the system log', 'adminSystemLogResponseSchema'),
} satisfies FastifySchema;

// Schema for the account log
const getAccountLogSchema = {
  operationId: 'getAdminAccountLog',
  summary: 'Get the account log',
  description:
    'What happened to the access of an account, with which role and how: a login (`event`: a ' +
    'password or an account at a provider) and a failed one, a logout, a session closed, every ' +
    'session closed, a renewed token that came back, the password changed, a link to reset it ' +
    'asked for and the password reset, the second step of the login set up, used or failed; from ' +
    'which address and browser. The failed logins of an hour on emails no account has are one ' +
    'line without an account (`login.failed_unknown`, `count`). Filters: `userId`, `roles`, ' +
    '`email` (a part of it). A person reads their own lines in their export. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminAccountLogQuerySchema#',
    examples: [{ roles: 'ADMIN,ROOT', events: 'login.password', sortBy: 'ipAddress' }],
  },
  response: journalResponse('the account log', 'adminAccountLogResponseSchema'),
} satisfies FastifySchema;

// Schema for the log of consents
const getConsentLogSchema = {
  operationId: 'getAdminConsentLog',
  summary: 'Get the log of consents',
  description:
    'Who agreed to which version of the terms and of the contract, and where (`event`: the ' +
    'registration, a login, an account made through a provider, the agreement a customer gives ' +
    'by itself, an order), from which address and browser. Filters: `userId`, `documentId`, ' +
    '`orderId`, `kind`. An admin gets no line of an account that is root (one that agreed as a ' +
    'customer and became root): a consent given at a login keeps the time of the login. ' +
    JOURNAL_TEXT,
  querystring: {
    $ref: 'adminConsentLogQuerySchema#',
    examples: [{ kind: 'terms', events: 'consent.order', orderId: 42 }],
  },
  response: journalResponse('the log of consents', 'adminConsentLogResponseSchema'),
} satisfies FastifySchema;

// Schema for the events of the journals
const getLogEventsSchema = {
  operationId: 'getAdminLogEvents',
  summary: 'Get the events of the journals',
  description:
    'The events every journal writes (the admin log, the log of prices, the account log, the log ' +
    'of consents, the stock log, the money log and the system log): what the checkboxes of a ' +
    'page of a journal list. A line from before the events has `legacy.unknown` (the stock log, ' +
    'the money log and the system log have none: they began with their events).',
  response: {
    200: {
      description: 'The events of each journal.',
      $ref: 'adminLogEventsResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the events.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the alerts of an admin
const getAlertsSchema = {
  operationId: 'getAdminAlerts',
  summary: 'Get the alerts',
  description:
    'What waits for the work of an admin, each kind of the zone of the actor with how many ' +
    'cases wait now, counted with the thresholds of the actor (GET ' +
    '/api/admin/alerts/subscriptions), each with its group (`group`; the filter `group` takes the kinds of the groups named: `money` is the list of the decisions about money that wait for root or an admin with the right of the money, each kind without a threshold): paid orders to ship that nothing holds ' +
    '(`paid_orders_waiting`), orders sent ' +
    'by hand and not delivered for some days (`shipped_orders_waiting`), pickups ready and not ' +
    'collected for some days (`pickup_not_collected`), pickups whose buyer was reminded to ' +
    'collect them, at once: the system refuses each at its `pickupRefusalAt` (the whole order ' +
    'back, its money with it) unless an admin marks it collected first, a pickup handed over and ' +
    'not marked (`pickup_refusal_soon`), sends whose cost the shop has not ' +
    'written, at once: the cost waits for root or an admin with the right of the money (`shipped_without_cost`), orders shipped by hand whose send has no ' +
    'tracking number for some days (`shipped_without_tracking`; orders sent by a carrier are ' +
    'in `shipped_orders_waiting` too), the parcels of the delivery provider (the list of orders ' +
    'with its filter `parcels`): made some days ago and not taken by the carrier ' +
    '(`parcels_not_collected`), waiting for their void (`parcels_void_pending`: cancel it in the ' +
    'dashboard of the carrier and confirm), going back to the shop or back at it with units no ' +
    'statement holds (`parcels_coming_back`), lost by the carrier with units no statement holds ' +
    '(`parcels_lost`), ahead of their order (`parcels_ahead_of_order`: a cancelled order a parcel ' +
    'of went after the cancel, a paid order the carrier took a parcel of (something holds it), a paid or shipped order a ' +
    'parcel of which the carrier took while it waited for its void, a shipped order with an open refusal ' +
    'whose live parcels were all delivered, a shipped order whose live parcels are all over with ' +
    'nothing left to wait for, a paid or shipped order whose live parcels hold more units than it ' +
    'bought), a problem the carrier reported of a live parcel that is none of its states ' +
    '(`parcels_problem`: held at the customs, damaged, a wrong address, with the code of the ' +
    'carrier, until the parcel moves on), the money of the payments, ' +
    'each kind of refund apart (the list GET /api/payments/refunds with its purpose): the ' +
    'refunds of late payments that came to their state in some last days (`late_refunds`), ' +
    'then for each kind, the refunds of late payments (`late_refunds_in_transit`, ' +
    '`late_refunds_failed`), the transfers of the statements (`return_refunds_in_transit`, ' +
    '`return_refunds_failed`), the refunds made by hand in the dashboard of the provider ' +
    '(`hand_refunds_in_transit`, `hand_refunds_failed`) and what the app sends after a dispute ' +
    'lost on an order not sent (`dispute_refunds_in_transit`, `dispute_refunds_failed`), the ' +
    'ones asked some days ago that the provider has told neither sent nor failed and the ' +
    'failures that wait for the shop (a failure while a dispute of the payment is open, a ' +
    'refund the bank refused for a dispute and the money of a statement a refund made by hand ' +
    'that waits for root holds wait for the bank or for root, not for the shop), the disputes ' +
    'and the inquiries of the bank no evidence was submitted for yet (`disputes_to_answer`; the ' +
    'list GET /api/payments/disputes puts the nearest date due first and marks one of an order ' +
    'with an open statement, `returnOpen`) and the disputes lost in some last days ' +
    '(`disputes_lost`), statements of return: a statement made without the code ' +
    'that waits for a check (`returns_manual_check`), a proof of the parcel told and not ' +
    'confirmed for some days (`returns_proof_waiting`), no goods and no word of the parcel ' +
    'some days after the statement, for one of the form without the code after an admin accepted ' +
    'it (`returns_goods_not_sent`), the money due and not back some ' +
    'days after the statement while nothing holds it (`returns_money_late`), the money back and ' +
    'the goods not in ' +
    'some days later (`returns_goods_late`), products of the catalog with no free ' +
    'units (`out_of_stock`) or with a few (`low_stock`), variants that lack the weight or the ' +
    'sizes (`products_without_shipping_data`), variants that lack a characteristic their ' +
    'category requires (`variants_missing_required`), products of the catalog a buyer sees none ' +
    'of the variants of (`products_hidden_from_buyers`; a product removed on purpose is not ' +
    'one), batches whose last good ' +
    'day is in some days (`expiring_batches`) or over with units left (`expired_batches`), ' +
    'chats with a message no admin has read (`chats_waiting`), the workers of the servers that ' +
    'have not run for some seconds (`worker_stalled`: how many, from the marks each run leaves in ' +
    'Redis), the failures of the tasks, the workers and the webhooks of some last hours ' +
    '(`automation_failed`: how many; the list is the journal of the system, outcome failed), a delivery provider that has not answered for some seconds ' +
    '(`delivery_provider_down`: 1 while it does not, `occurredAt` the time it stopped; no list), ' +
    'the fields of the data of the shop root has not set yet ' +
    '(`shop_settings_incomplete`; how many, the ones GET /api/admin/shop-settings/missing ' +
    'names), the language of the shop with no dictionary any more ' +
    '(`shop_locale_missing`; 1 while it is gone, 0 once it is set to one that has one). Root, ' +
    'and an admin root allowed to run the newsletters (the right is read from the database at ' +
    'every request, so an admin who loses it stops seeing these kinds at once, and one who gets ' +
    'it starts seeing them), also get the newsletters: campaigns whose mails did not arrive ' +
    '(`newsletter_undelivered`) or were not taken by the mail provider (`newsletter_rejected`) ' +
    'over some per cent, or were marked as spam (`newsletter_complaints`) over some in a ' +
    'thousand (per mille, unit `permille`: a complaint is rare, 3 is 0.3%; a share is judged ' +
    'on the mails already answered for, when there are at least 20, for the campaigns that go ' +
    'out and the ones that started in the last 14 days), a campaign that has been going out ' +
    'for some days (`newsletter_running_long`), a campaign scheduled to start in some ' +
    'hours, or whose time has passed and that nothing started yet ' +
    '(`newsletter_starting_soon`), a campaign the limit of the campaigns of the shop called ' +
    'off when its time came, in some last days (`newsletter_cancelled_by_limit`: copy the ' +
    'campaign and schedule the copy for a time that fits) and the stop of the sending worker ' +
    '(`newsletter_sending_halted`: 1 from the moment the worker stopped on a problem of the ' +
    'whole stream, such as a key the mail provider refuses, until a pass goes through; ' +
    '`occurredAt` is the time of the last stop; no threshold, no list, nothing to put ' +
    'aside); the cases of the others are campaigns, their lists are the list of the ' +
    'campaigns with the filters. Root, and an admin root allowed to handle the money ' +
    '(`canManageMoney`), also get the decisions on the money, each for themselves (a case goes ' +
    'for all of them once one acts): the refunds made by hand root has to say what they were ' +
    'for (`hand_refunds_to_explain`: the order went or was cancelled, or a statement of it ' +
    'waits for its money), the statements whose money waits for one of them because an admin ' +
    'without the right put their goods on the shelf (`returns_money_to_send`: a cancel, a step ' +
    'back, an acceptance; the transfer of one of them takes the mark off), the ' +
    'orders not sent part of which came back by hand (`hand_refunds_to_decide`), the orders not ' +
    'sent an early warning of fraud holds (`fraud_warnings`; the list of orders puts the order ' +
    'paid first first, each row says since when it is held), the orders sent the provider ' +
    'warned of in some last days (`fraud_warnings_shipped`) and the orders a review of the ' +
    'provider holds (`payment_reviews`); the cases of the last four are orders; and the fiscal ' +
    'receipts (docs/taxes.md) the provider has not registered for some minutes ' +
    '(`receipts_not_issued`) or refused (`receipts_refused`: make it by hand and confirm it, ' +
    'POST /api/orders/:orderId/documents/:documentId/receipt-confirmation), each case a receipt. ' +
    'Every admin gets the mails of the buyers that did not arrive (`buyer_mails_bounced`: a mail ' +
    'whose bounce is watched, of the money, the documents, the statements or a pickup, that the ' +
    'mailbox gave back for good; each mail a case, at once; the list GET /api/orders/bounced-mails), ' +
    'root the mail of the shop that bounces (`shop_mails_bouncing`: some mails of the buyers did ' +
    'not arrive in the last hour, one state). ' +
    'Root alone gets the lines the admins wrote in some last hours (`admin_actions`) and the tax ' +
    'of the countries: the sales of a threshold (of a country, or of its group) at some per cent ' +
    'of it (`tax_threshold_near`), a threshold passed where the shop is registered, the tax of ' +
    'the country taken now (`tax_threshold_passed`), an order refused for a threshold where it is ' +
    'not, in the period (`tax_sales_stopped`), each case a threshold; a change of the tax of the ' +
    'shop itself (vatPayer) that waits for the orders waiting for their payment ' +
    '(`tax_vat_change_pending`: 1 while it waits, no order is confirmed meanwhile; its list is the ' +
    'data of the shop, `vatPayerNext`); and what only informs ' +
    '(`informational`, Close: PUT /api/admin/alerts/seen/:kind): some orders to a country refused ' +
    'within the limit of a parcel in some last days (`tax_parcel_limit_refusals`, two numbers: the ' +
    'refusals and the days of the window, up to 30; counted only while a root follows it with ' +
    'both, more than 1000 counts as 1001), a rate of a country that starts in some days ' +
    '(`tax_rate_soon`), the period of a threshold that ended, its sales counted from 0 ' +
    '(`tax_threshold_period_ended`). A kind with numbers counts nothing (count 0, threshold ' +
    'null) until the actor writes them: the server gives none. Each kind names the request to the list of the app with its cases ' +
    '(`list`): the page of an admin shows a few of its rows and sorts them the way that list ' +
    'sorts, a click leads to the list or to a case. The cases the actor put aside are left out ' +
    'of `count` and counted in `dismissed`. A read clears from Redis the marks of the cases ' +
    'put aside that are over, and the mark of the delivery provider that stopped answering once ' +
    'it is out of date. The frontend asks again at the interval the admin ' +
    'chose and notifies when the counts changed.',

  querystring: { $ref: 'adminAlertsQuerySchema#' },

  response: {
    200: {
      description: 'The alerts of the actor.',
      $ref: 'adminAlertsResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the alerts.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the alerts.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the settings of the kinds of alerts of an actor
const getAlertSubscriptionsSchema = {
  operationId: 'getAdminAlertSubscriptions',
  summary: 'Get the settings of the alerts',
  description:
    'Each kind of alerts of the actor: whether they follow it and its numbers (the ones they ' +
    'wrote, null while not written, with the bounds and the unit, and the window of a kind that ' +
    'takes a second number; null for a kind without one). No kind is followed until the actor ' +
    'follows it, and a kind with numbers is followed only with them written: the server gives ' +
    'none. Each admin and each root has their own; with each kind its mails (mail), and the hours ' +
    'of the digest of the actor (digestHours). The ' +
    'kinds of the newsletters are listed for root and for an admin root allowed to run the ' +
    'newsletters only, the kinds of the decisions on the money for root and for an admin root ' +
    'allowed to handle the money only (the rights are read from the database at every request).',

  response: {
    200: {
      description: 'The kinds of the actor.',
      $ref: 'adminAlertSubscriptionsResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the settings.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the settings.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const alertSubscriptionSchema = (on: boolean) =>
  ({
    operationId: on ? 'subscribeAdminAlert' : 'unsubscribeAdminAlert',
    summary: on ? 'Follow a kind of alerts' : 'Stop following a kind of alerts',
    description: on
      ? 'The actor follows the kind: GET /api/admin/alerts?subscribed=true names it. A kind with ' +
        'numbers needs them written first (ALERT_THRESHOLD_REQUIRED). Its numbers stay. One ' +
        'followed stays so.'
      : 'The actor alone stops following the kind: GET /api/admin/alerts?subscribed=true leaves ' +
        'it out, GET /api/admin/alerts still names it. Its threshold stays. One not followed ' +
        'stays so.',

    params: { $ref: 'adminAlertKindParamsSchema#' },

    response: {
      200: {
        description: 'The setting of the kind now.',
        $ref: 'adminAlertSubscriptionSchema#',
      },
      400: {
        description:
          'A kind that is not a name of a kind (VALIDATION_ERROR); a kind with numbers followed ' +
          'before they are written (ALERT_THRESHOLD_REQUIRED, details.kind).',
        $ref: 'errorResponseSchema#',
      },
      401: {
        description: 'Authentication is required to change the settings.',
        $ref: 'errorResponseSchema#',
      },
      403: {
        description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
        $ref: 'errorResponseSchema#',
      },
      404: {
        description:
          'No such kind for the actor (ALERT_KIND_NOT_FOUND): admin_actions and the tax_* kinds ' +
          'are kinds of root, ' +
          'the newsletter_* kinds are for root and for an admin root allowed to run the newsletters, ' +
          'the kinds of the decisions on the money (hand_refunds_to_*, fraud_warnings*, ' +
          'payment_reviews) for root and for an admin root allowed to handle the money.',
        $ref: 'errorResponseSchema#',
      },
      500: {
        description: 'Unexpected server error while changing the setting.',
        $ref: 'errorResponseSchema#',
      },
    },
  }) satisfies FastifySchema;

const putAlertSubscriptionSchema = alertSubscriptionSchema(true);
const deleteAlertSubscriptionSchema = alertSubscriptionSchema(false);

const alertThresholdSchema = (set: boolean) =>
  ({
    operationId: set ? 'setAdminAlertThreshold' : 'resetAdminAlertThreshold',
    summary: set ? 'Set the numbers of a kind of alerts' : 'Take the numbers away',
    description: set
      ? 'Writes the threshold of the kind for the actor only, and the window of a kind that takes ' +
        'one (both at once), within the bounds of the kind (GET /api/admin/alerts/subscriptions ' +
        'names them): the alerts count with them and its list is asked with them. Whether the ' +
        'actor follows the kind stays.'
      : 'The numbers of the kind go, for the actor only: it counts nothing for them until they ' +
        'write numbers again. Only of a kind the actor does not follow (ALERT_THRESHOLD_REQUIRED).',

    params: { $ref: 'adminAlertKindParamsSchema#' },
    ...(set ? { body: { $ref: 'adminAlertThresholdBodySchema#' } } : {}),

    response: {
      200: {
        description: 'The setting of the kind now.',
        $ref: 'adminAlertSubscriptionSchema#',
      },
      400: {
        description: set
          ? 'A kind that is not a name of a kind, a threshold that is not a whole number from 1 ' +
            '(VALIDATION_ERROR); a threshold out of the bounds of the kind ' +
            '(ALERT_THRESHOLD_INVALID, details.min and details.max); a window out of its bounds or ' +
            'missing for a kind that takes one (ALERT_WINDOW_INVALID), a window for a kind that ' +
            'takes none (ALERT_WINDOW_NOT_TAKEN).'
          : 'A kind that is not a name of a kind (VALIDATION_ERROR); the numbers of a kind the ' +
            'actor follows (ALERT_THRESHOLD_REQUIRED: stop following it first).',
        $ref: 'errorResponseSchema#',
      },
      401: {
        description: 'Authentication is required to change the settings.',
        $ref: 'errorResponseSchema#',
      },
      403: {
        description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
        $ref: 'errorResponseSchema#',
      },
      404: {
        description:
          'No such kind for the actor (ALERT_KIND_NOT_FOUND): admin_actions is a kind of root, ' +
          'the newsletter_* kinds are for root and for an admin root allowed to run the ' +
          'newsletters, the kinds of the decisions on the money for root and for an admin root ' +
          'allowed to handle the money; a kind without a threshold (ALERT_THRESHOLD_NOT_FOUND).',
        $ref: 'errorResponseSchema#',
      },
      500: {
        description: 'Unexpected server error while changing the setting.',
        $ref: 'errorResponseSchema#',
      },
    },
  }) satisfies FastifySchema;

const putAlertThresholdSchema = alertThresholdSchema(true);
const deleteAlertThresholdSchema = alertThresholdSchema(false);

// the mails of a kind of alerts
const putAlertMailSchema = {
  operationId: 'setAdminAlertMail',
  summary: 'Choose the mails of a kind of alerts',
  description:
    'For the actor only: none (no mail, unless chosen), now (a mail as soon as new cases of the ' +
    'kind come: the worker looks every minute and mails the kinds whose count grew since their last ' +
    'mail; the first mail of a kind goes at once, the next one an hour after it at the earliest, ' +
    'with how many new cases came since) or digest (one mail with every kind in the digest that has new cases, grouped by kind, ' +
    'at most once in the hours of PUT /api/admin/alerts/digest). A count that falls is written ' +
    'down, so the cases that come later are new again. A kind with numbers is mailed only with ' +
    'them written (ALERT_THRESHOLD_REQUIRED). The mail opens WEB_PAGE_ADMIN_ALERTS.',

  params: { $ref: 'adminAlertKindParamsSchema#' },
  body: { $ref: 'adminAlertMailBodySchema#', examples: [{ mail: 'digest' }] },

  response: {
    200: {
      description: 'The setting of the kind now.',
      $ref: 'adminAlertSubscriptionSchema#',
    },
    400: {
      description:
        'A kind that is not a name of a kind, or a mail not of the list (VALIDATION_ERROR); a kind ' +
        'with numbers mailed before they are written (ALERT_THRESHOLD_REQUIRED, details.kind).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to change the settings.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'No such kind for the actor (ALERT_KIND_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while changing the setting.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the hours of the digest of the alerts
const putAlertDigestSchema = {
  operationId: 'setAdminAlertDigest',
  summary: 'Set how often the digest of the alerts goes',
  description:
    'For the actor only: the digest (the kinds whose mails are digest) goes at most once in these ' +
    'hours, from 1 to 168; 24 unless set.',

  body: { $ref: 'adminAlertDigestSchema#', examples: [{ hours: 24 }] },

  response: {
    200: {
      description: 'The hours of the digest now.',
      $ref: 'adminAlertDigestSchema#',
    },
    400: {
      description: 'The hours are not a whole number from 1 to 168 (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to change the settings.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while changing the setting.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Close of a kind that only informs
const putAlertSeenSchema = {
  operationId: 'closeAdminAlert',
  summary: 'Close a kind of alerts that only informs',
  description:
    'What the actor saw of a kind that only informs (tax_parcel_limit_refusals, tax_rate_soon, ' +
    'tax_threshold_period_ended) is put away, for the actor only: the kind counts what comes ' +
    'after now, a later event alerts again. It is no stop of following: the setting stays. It ' +
    'lives in Redis.',
  params: { $ref: 'adminAlertKindParamsSchema#' },
  response: {
    200: { description: 'The kind and the time it was closed.', $ref: 'adminAlertSeenSchema#' },
    400: {
      description: 'A kind that is not a name of a kind (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to close a kind.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'No such kind for the actor, or a kind that does not only inform (ALERT_KIND_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while closing the kind.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description: 'Redis is down (REDIS_UNAVAILABLE): nothing is closed.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the cases an actor put aside
const getAlertDismissalsSchema = {
  operationId: 'getAdminAlertDismissals',
  summary: 'Get the cases put aside',
  description:
    'The cases of the alerts the actor put aside that still wait, the latest first. A case ' +
    'that is over (the order shipped, the chat read, the batch written off) is no longer aside: ' +
    'it alerts again if it comes back. They live in Redis; a read clears the marks of the cases ' +
    'that are over.',

  response: {
    200: {
      description: 'The cases the actor put aside.',
      $ref: 'adminAlertDismissalsResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read the cases put aside.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the cases put aside.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description: 'Redis is down (REDIS_UNAVAILABLE).',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const alertDismissalSchema = (on: boolean) =>
  ({
    operationId: on ? 'dismissAdminAlertCase' : 'restoreAdminAlertCase',
    summary: on ? 'Put a case of an alert aside' : 'Take a case of an alert back',
    description: on
      ? 'Puts one case that waits aside for the actor only: it leaves `count` of its kind and ' +
        'is counted in `dismissed`. It stays aside until the actor takes it back or the case is ' +
        'over. One put aside stays aside.'
      : 'Takes a case put aside back for the actor: it alerts again. One that is not aside ' +
        'stays so.',

    params: { $ref: 'adminAlertDismissalParamsSchema#' },

    response: {
      200: {
        description: 'The case and whether it is aside now.',
        $ref: 'adminAlertDismissalSchema#',
      },
      400: {
        description: 'A kind or an id that is not a name or an id (VALIDATION_ERROR).',
        $ref: 'errorResponseSchema#',
      },
      401: {
        description: 'Authentication is required to put a case aside.',
        $ref: 'errorResponseSchema#',
      },
      403: {
        description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
        $ref: 'errorResponseSchema#',
      },
      404: {
        description: on
          ? 'No such kind with cases for the actor (ALERT_KIND_NOT_FOUND): worker_stalled, ' +
            'automation_failed, delivery_provider_down, shop_settings_incomplete, shop_locale_missing and ' +
            'tax_vat_change_pending have no ' +
            'cases, admin_actions is a ' +
            'kind of root, the newsletter_* kinds are for root and for an admin root allowed to ' +
            'run the newsletters, the kinds of the decisions on the money for root and for an admin ' +
            'root allowed to handle the money; no case of the kind waits with the id (ALERT_ITEM_NOT_FOUND).'
          : 'No such kind with cases for the actor (ALERT_KIND_NOT_FOUND): worker_stalled, ' +
            'automation_failed, delivery_provider_down, shop_settings_incomplete, shop_locale_missing and ' +
            'tax_vat_change_pending have no ' +
            'cases, admin_actions is a ' +
            'kind of root, the newsletter_* kinds are for root and for an admin root allowed to ' +
            'run the newsletters, the kinds of the decisions on the money for root and for an admin ' +
            'root allowed to handle the money.',
        $ref: 'errorResponseSchema#',
      },
      500: {
        description: 'Unexpected server error while changing the case.',
        $ref: 'errorResponseSchema#',
      },
      503: {
        description: 'Redis is down (REDIS_UNAVAILABLE).',
        $ref: 'errorResponseSchema#',
      },
    },
  }) satisfies FastifySchema;

const putAlertDismissalSchema = alertDismissalSchema(true);
const deleteAlertDismissalSchema = alertDismissalSchema(false);

const taggedAdminSchema = withOpenApiTag(
  {
    getStatsSchema,
    getAccountingReportSchema,
    getAccountingProductsSchema,
    getAccountingVariantsSchema,
    getAccountingCategoriesSchema,
    getAccountingTimelineSchema,
    getVatReportSchema,
    getStockBatchesSchema,
    patchStockBatchSchema,
    getStockMovementsSchema,
    getAuditLogSchema,
    getStockLogSchema,
    getMoneyLogSchema,
    getStockLogGroupsSchema,
    getMoneyLogGroupsSchema,
    getPriceLogSchema,
    getAccountLogSchema,
    getSystemLogSchema,
    getReturnLogSchema,
    getReturnLogGroupsSchema,
    getConsentLogSchema,
    getLogEventsSchema,
    getAlertsSchema,
    getAlertSubscriptionsSchema,
    putAlertSubscriptionSchema,
    deleteAlertSubscriptionSchema,
    putAlertThresholdSchema,
    putAlertMailSchema,
    putAlertDigestSchema,
    deleteAlertThresholdSchema,
    putAlertSeenSchema,
    getAlertDismissalsSchema,
    putAlertDismissalSchema,
    deleteAlertDismissalSchema,
  },
  'admin',
);

// Add access token security to all admin routes
export const adminSchema = withOpenApiSecurity(
  taggedAdminSchema,
  openApiSecurity.accessTokenCookie,
);
