import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { InternalError } from '@utils/errors.js';

import { rejectedBy } from '../../../../helpers/errors.js';

// GET /api/admin/stats reads one row of cartlify.admin_stats_view: json objects the service checks
// and turns into the answer. A row of another shape is a broken view, a server error that names
// the field; numbers may come as numeric text and dates as text, the way postgres gives them.
// The database is replaced here, the view itself is in the db tests
const executeRaw = jest.fn<(...args: unknown[]) => Promise<number>>(async () => 0);
const queryRaw = jest.fn<(...args: unknown[]) => Promise<unknown[]>>(async () => []);
const db = { $executeRaw: executeRaw, $queryRaw: queryRaw };

jest.unstable_mockModule('@db/client.js', () => ({
  tx: async (fn: (client: typeof db) => Promise<unknown>) => fn(db),
  prisma: {},
  isRetryableTxError: () => false,
  getPgCode: () => null,
  getPgMessage: () => null,
}));

const { adminServices } = await import('@routes/api/admin/admin.services.js');

const PERIOD = {
  from: new Date('2026-01-01T00:00:00.000Z'),
  to: new Date('2026-02-01T00:00:00.000Z'),
};

const viewRow = () => ({
  period: { from: '2026-01-01T00:00:00+00:00', to: '2026-02-01T00:00:00+00:00' },
  users: {
    total: 3,
    newInPeriod: 1,
    new7d: 1,
    new30d: 2,
    deletedInPeriod: 0,
    deleted7d: 0,
    deleted30d: 1,
    verifiedTotal: 2,
    verifiedRate: 66.67,
  },
  orders: {
    total: 9,
    confirmedTotal: 5,
    pendingCartsTotal: 4,
    byStatus: {
      pending: 4,
      unconfirmed: 0,
      waiting: 1,
      paid: 2,
      shipped: 1,
      delivered: 1,
      cancelled: 0,
    },
    averageOrderValue: 30.13,
    itemsSold: 7,
  },
  products: {
    total: 4,
    activeTotal: 3,
    deletedTotal: 1,
    outOfStockTotal: 1,
    topProductsByRevenue: [{ id: 2, name: 'Mug', revenue: 60, quantitySold: 3 }],
    topVariantsByRevenue: [
      {
        product: { id: 2, name: 'Mug', deleted: false },
        variant: { id: 7, position: 2, name: 'Mug \u2014 blue', sku: 'MUG-B', deleted: false },
        revenue: 40,
        quantitySold: 2,
      },
    ],
    topCategoriesByRevenue: [{ id: 1, name: 'Kitchen', revenue: 60, quantitySold: 3 }],
  },
  reviews: { total: 2, ratedTotal: 2, newInPeriod: 1, avgRating: 4.5, negativeCount: 0 },
  createdAt: new Date('2026-02-01T00:00:00.000Z'),
});

const stats = () => adminServices.showAllStats({ ...PERIOD, actorId: 5, actorRole: 'ROOT' });

// the view answers its own query; the money of the period is counted by the queries of the report
// of the accounting: the one that adds up the variants gives its one row of sums, with nothing in
// it here, and the delivery finds nothing
const textOf = (first: unknown) => (Array.isArray(first) ? (first as string[]).join('?') : '');
const isViewQuery = (first: unknown) => textOf(first).includes('cartlify.admin_stats_view');
const isTotalsQuery = (first: unknown) => textOf(first).includes('report_rows');
const NO_TOTALS = Object.fromEntries(
  [
    'sold_units',
    'sold_revenue',
    'sold_cost',
    'returned_units',
    'returned_revenue',
    'returned_cost',
    'written_units',
    'written_value',
    'bought_units',
    'bought_value',
  ].map((column) => [column, 0]),
);
const answerView = (rows: unknown[]) =>
  queryRaw.mockImplementation(async (first: unknown) =>
    isViewQuery(first) ? rows : isTotalsQuery(first) ? [NO_TOTALS] : [],
  );

// the revenue of every period with nothing in it
const NO_REVENUE = { total: 0, inPeriod: 0, last7d: 0, last30d: 0 };

// the money of a period with nothing in it, counted the way the report counts it
const NO_MONEY = {
  income: { items: 0, delivery: null, total: 0, afterFees: null },
  expenses: {
    costOfGoods: 0,
    writeOffs: 0,
    shipping: null,
    otherRefunds: null,
    paymentFees: null,
    total: 0,
  },
  margin: { items: 0, delivery: null, total: 0 },
};

beforeEach(() => {
  executeRaw.mockClear();
  queryRaw.mockReset();
  answerView([viewRow()]);
});

describe('adminServices.showAllStats', () => {
  it('reads the row under the context of the reader, with the period of the request', async () => {
    await stats();

    const texts = executeRaw.mock.calls.map((call) => ({
      sql: (call[0] as string[]).join('?'),
      values: call.slice(1),
    }));
    expect(texts[0]!.sql).toContain('cartlify.set_current_context');
    expect(texts[0]!.values).toEqual(expect.arrayContaining(['ROOT', 5]));
    expect(texts).toEqual(
      expect.arrayContaining([
        {
          sql: expect.stringContaining("'cartlify.stats_from'"),
          values: [PERIOD.from.toISOString()],
        },
        { sql: expect.stringContaining("'cartlify.stats_to'"), values: [PERIOD.to.toISOString()] },
      ]),
    );
  });

  it('gives the row as it is, the dates of the period as dates', async () => {
    const out = await stats();

    expect(out).toEqual({
      ...viewRow(),
      period: PERIOD,
      orders: {
        ...viewRow().orders,
        revenue: NO_REVENUE,
        deliveryRevenue: NO_REVENUE,
        returned: NO_REVENUE,
      },
      money: NO_MONEY,
    });
  });

  // the revenue, its delivery and what went back are the money of the report of the accounting
  // (fable-recheck4, the full pass of the tax in the sums): no second count of them in the view
  it('gives the revenue the report of the accounting counts, in every period', async () => {
    queryRaw.mockImplementation(async (first: unknown) =>
      isViewQuery(first)
        ? [viewRow()]
        : isTotalsQuery(first)
          ? [{ ...NO_TOTALS, sold_revenue: 100, returned_revenue: 30 }]
          : [],
    );

    const out = await stats();

    expect(out.orders.revenue).toEqual({ total: 100, inPeriod: 100, last7d: 100, last30d: 100 });
    expect(out.orders.returned).toEqual({ total: 30, inPeriod: 30, last7d: 30, last30d: 30 });
    expect(out.orders.deliveryRevenue).toEqual(NO_REVENUE);
  });

  // postgres gives numeric as text in some paths, a json date as text
  it('reads numbers given as numeric text and dates given as text', async () => {
    const row = viewRow();
    answerView([
      {
        ...row,
        orders: { ...row.orders, averageOrderValue: '120.50' },
        users: { ...row.users, verifiedRate: ' 66.67 ' },
        createdAt: '2026-02-01T00:00:00.000Z',
      },
    ]);

    const out = await stats();

    expect(out.orders.averageOrderValue).toBe(120.5);
    expect(out.users.verifiedRate).toBe(66.67);
    expect(out.createdAt).toEqual(new Date('2026-02-01T00:00:00.000Z'));
  });

  it('fails with a server error when the view gives no row', async () => {
    answerView([]);

    const err = await rejectedBy(stats);

    expect(err).toBeInstanceOf(InternalError);
    expect(err).toMatchObject({ details: { reason: 'ADMIN_STATS_VIEW_RETURNED_NO_ROWS' } });
  });

  it.each([
    ['a part that is not an object', (r: Row) => ({ ...r, users: null }), 'users'],
    ['a part that is a list', (r: Row) => ({ ...r, reviews: [] }), 'reviews'],
    [
      'a number that is text of no number',
      (r: Row) => ({ ...r, users: { ...r.users, total: 'many' } }),
      'users.total',
    ],
    [
      'a number that is empty text',
      (r: Row) => ({ ...r, reviews: { ...r.reviews, total: ' ' } }),
      'reviews.total',
    ],
    [
      'a number that is not finite',
      (r: Row) => ({ ...r, orders: { ...r.orders, averageOrderValue: Number.NaN } }),
      'orders.averageOrderValue',
    ],
    [
      'a count of a status that is missing',
      (r: Row) => ({
        ...r,
        orders: { ...r.orders, byStatus: { ...r.orders.byStatus, cancelled: undefined } },
      }),
      'orders.byStatus.cancelled',
    ],
    [
      'a date that is no date',
      (r: Row) => ({ ...r, period: { ...r.period, to: 'later' } }),
      'period.to',
    ],
    ['a date that is a number', (r: Row) => ({ ...r, createdAt: 0 }), 'createdAt'],
    [
      'a top list that is not a list',
      (r: Row) => ({ ...r, products: { ...r.products, topProductsByRevenue: {} } }),
      'products.topProductsByRevenue',
    ],
    [
      'a product of the top without a name',
      (r: Row) => ({
        ...r,
        products: { ...r.products, topProductsByRevenue: [{ id: 2, revenue: 1, quantitySold: 1 }] },
      }),
      'products.topProductsByRevenue.name',
    ],
    [
      'a top of variants that is not a list',
      (r: Row) => ({ ...r, products: { ...r.products, topVariantsByRevenue: {} } }),
      'products.topVariantsByRevenue',
    ],
    [
      'a top of variants that is missing',
      (r: Row) => ({ ...r, products: { ...r.products, topVariantsByRevenue: undefined } }),
      'products.topVariantsByRevenue',
    ],
    [
      'a variant of the top without a name',
      (r: Row) => ({
        ...r,
        products: {
          ...r.products,
          topVariantsByRevenue: [
            {
              product: { id: 2, name: 'Mug', deleted: false },
              variant: { id: 7, position: 1, sku: null, deleted: false },
              revenue: 1,
              quantitySold: 1,
            },
          ],
        },
      }),
      'products.topVariantsByRevenue.variant.name',
    ],
    [
      'a variant of the top without its product',
      (r: Row) => ({
        ...r,
        products: {
          ...r.products,
          topVariantsByRevenue: [
            {
              variant: { id: 7, position: 1, name: 'Mug', sku: null, deleted: false },
              revenue: 1,
              quantitySold: 1,
            },
          ],
        },
      }),
      'products.topVariantsByRevenue.product',
    ],
    [
      'a variant of the top with a sku that is a number',
      (r: Row) => ({
        ...r,
        products: {
          ...r.products,
          topVariantsByRevenue: [
            {
              product: { id: 2, name: 'Mug', deleted: false },
              variant: { id: 7, position: 1, name: 'Mug', sku: 12, deleted: false },
              revenue: 1,
              quantitySold: 1,
            },
          ],
        },
      }),
      'products.topVariantsByRevenue.variant.sku',
    ],
    [
      'a category of the top without a name',
      (r: Row) => ({
        ...r,
        products: {
          ...r.products,
          topCategoriesByRevenue: [{ id: 1, name: 7, revenue: 1, quantitySold: 1 }],
        },
      }),
      'products.topCategoriesByRevenue.name',
    ],
    [
      'an item of the top that is not an object',
      (r: Row) => ({ ...r, products: { ...r.products, topCategoriesByRevenue: ['Kitchen'] } }),
      'products.topCategoriesByRevenue.item',
    ],
  ])('fails with a server error naming the field for %s', async (_case, broken, field) => {
    answerView([broken(viewRow())]);

    const err = await rejectedBy(stats);

    expect(err).toBeInstanceOf(InternalError);
    expect(err).toMatchObject({ details: { field, reason: 'INVALID_ADMIN_STATS_VIEW_SHAPE' } });
  });
});

type Row = ReturnType<typeof viewRow>;
