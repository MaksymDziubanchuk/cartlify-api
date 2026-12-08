import { Prisma } from '@prisma/client';

import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { isMoneyManager } from '@db/moneyManager.helper.js';
import { InternalError } from '@utils/errors.js';
import { requestText } from '@helpers/texts.js';
import {
  buildAccountingReport,
  shopMoneyOf,
  shopRevenueOf,
} from './services/accountingReport.service.js';
import { reportCategories, reportCategoriesCsv } from './services/accountingCategories.service.js';
import {
  reportProducts,
  reportProductsCsv,
  reportVariants,
  reportVariantsCsv,
} from './services/accountingProducts.service.js';
import { reportTimeline, reportTimelineCsv } from './services/accountingTimeline.service.js';
import { listStockBatches } from './services/stockBatches.service.js';
import { correctStockBatch } from './services/correctStockBatch.service.js';
import { listStockMovements } from './services/stockMovements.service.js';
import { auditLogCsv, listAuditLog } from './services/auditLog.service.js';
import {
  listStockGroups,
  listStockLog,
  stockGroupsCsv,
  stockLogCsv,
} from './services/stockLog.service.js';
import {
  listMoneyGroups,
  listMoneyLog,
  moneyGroupsCsv,
  moneyLogCsv,
} from './services/moneyLog.service.js';
import {
  listReturnGroups,
  listReturnLog,
  returnGroupsCsv,
  returnLogCsv,
} from './services/returnLog.service.js';
import { listPriceLog, priceLogCsv } from './services/priceLog.service.js';
import { listAccountLog, accountLogCsv } from './services/accountLog.service.js';
import { listSystemLog, systemLogCsv } from './services/systemLog.service.js';
import { consentLogCsv, listConsentLog } from './services/consentLog.service.js';
import { getLogEvents } from './services/logEvents.service.js';
import {
  getAdminAlerts,
  getAlertDismissals,
  getAlertSubscriptions,
  setAlertDismissal,
  setAlertSubscription,
  setAlertThreshold,
  setAlertMail,
  setAlertDigest,
  closeInformationalAlert,
} from './services/alerts.service.js';
import type {
  AdminStatsDto,
  AdminStatsOrdersByStatusDto,
  AdminStatsOrdersDto,
  AdminStatsPeriodDto,
  AdminStatsProductsDto,
  AdminStatsReviewsDto,
  AdminStatsUsersDto,
  AdminTopCategoryRevenueDto,
  AdminTopProductRevenueDto,
  AdminTopVariantRevenueDto,
  GetAdminStatsResponseDto,
} from 'types/dto/admin.dto.js';

type AdminStatsViewRow = {
  period: unknown;
  users: unknown;
  orders: unknown;
  products: unknown;
  reviews: unknown;
  createdAt: Date | string;
};

type JsonRecord = Record<string, unknown>;

function invalidStatsViewShape(field: string): never {
  throw new InternalError({
    field,
    reason: 'INVALID_ADMIN_STATS_VIEW_SHAPE',
  });
}

function toRecord(value: unknown, field: string): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalidStatsViewShape(field);
  }

  return value as JsonRecord;
}

function toArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) {
    invalidStatsViewShape(field);
  }

  return value;
}

function toNumber(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);

    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  invalidStatsViewShape(field);
}

function toDate(value: unknown, field: string): Date {
  if (value instanceof Date) {
    return value;
  }

  if (typeof value === 'string') {
    const date = new Date(value);

    if (!Number.isNaN(date.getTime())) {
      return date;
    }
  }

  invalidStatsViewShape(field);
}

function parsePeriod(value: unknown): AdminStatsPeriodDto {
  const period = toRecord(value, 'period');

  return {
    from: toDate(period.from, 'period.from'),
    to: toDate(period.to, 'period.to'),
  };
}

function parseUsers(value: unknown): AdminStatsUsersDto {
  const users = toRecord(value, 'users');

  return {
    total: toNumber(users.total, 'users.total'),
    newInPeriod: toNumber(users.newInPeriod, 'users.newInPeriod'),
    new7d: toNumber(users.new7d, 'users.new7d'),
    new30d: toNumber(users.new30d, 'users.new30d'),
    deletedInPeriod: toNumber(users.deletedInPeriod, 'users.deletedInPeriod'),
    deleted7d: toNumber(users.deleted7d, 'users.deleted7d'),
    deleted30d: toNumber(users.deleted30d, 'users.deleted30d'),
    verifiedTotal: toNumber(users.verifiedTotal, 'users.verifiedTotal'),
    verifiedRate: toNumber(users.verifiedRate, 'users.verifiedRate'),
  };
}

function parseOrdersByStatus(value: unknown): AdminStatsOrdersByStatusDto {
  const byStatus = toRecord(value, 'orders.byStatus');

  return {
    pending: toNumber(byStatus.pending, 'orders.byStatus.pending'),
    unconfirmed: toNumber(byStatus.unconfirmed, 'orders.byStatus.unconfirmed'),
    waiting: toNumber(byStatus.waiting, 'orders.byStatus.waiting'),
    paid: toNumber(byStatus.paid, 'orders.byStatus.paid'),
    shipped: toNumber(byStatus.shipped, 'orders.byStatus.shipped'),
    delivered: toNumber(byStatus.delivered, 'orders.byStatus.delivered'),
    cancelled: toNumber(byStatus.cancelled, 'orders.byStatus.cancelled'),
  };
}

function parseOrders(value: unknown): AdminStatsOrdersDto {
  const orders = toRecord(value, 'orders');

  return {
    total: toNumber(orders.total, 'orders.total'),
    confirmedTotal: toNumber(orders.confirmedTotal, 'orders.confirmedTotal'),
    pendingCartsTotal: toNumber(orders.pendingCartsTotal, 'orders.pendingCartsTotal'),
    byStatus: parseOrdersByStatus(orders.byStatus),
    // the money of the report of the accounting, read by showAllStats
    revenue: null,
    deliveryRevenue: null,
    returned: null,
    averageOrderValue: toNumber(orders.averageOrderValue, 'orders.averageOrderValue'),
    itemsSold: toNumber(orders.itemsSold, 'orders.itemsSold'),
  };
}

function parseTopProductRevenue(value: unknown): AdminTopProductRevenueDto {
  const product = toRecord(value, 'products.topProductsByRevenue.item');

  const name = product.name;

  if (typeof name !== 'string') {
    invalidStatsViewShape('products.topProductsByRevenue.name');
  }

  return {
    id: toNumber(product.id, 'products.topProductsByRevenue.id'),
    name,
    revenue: toNumber(product.revenue, 'products.topProductsByRevenue.revenue'),
    quantitySold: toNumber(product.quantitySold, 'products.topProductsByRevenue.quantitySold'),
  };
}

function parseTopVariantRevenue(value: unknown): AdminTopVariantRevenueDto {
  const path = 'products.topVariantsByRevenue';
  const line = toRecord(value, `${path}.item`);
  const product = toRecord(line.product, `${path}.product`);
  const variant = toRecord(line.variant, `${path}.variant`);

  if (typeof product.name !== 'string') invalidStatsViewShape(`${path}.product.name`);
  if (typeof product.deleted !== 'boolean') invalidStatsViewShape(`${path}.product.deleted`);
  const variantName = typeof variant.name === 'string' ? variant.name : requestText(variant.name);
  if (typeof variantName !== 'string') invalidStatsViewShape(`${path}.variant.name`);
  if (variant.sku !== null && typeof variant.sku !== 'string') {
    invalidStatsViewShape(`${path}.variant.sku`);
  }
  if (typeof variant.deleted !== 'boolean') invalidStatsViewShape(`${path}.variant.deleted`);

  return {
    product: {
      id: toNumber(product.id, `${path}.product.id`),
      name: product.name,
      deleted: product.deleted,
    },
    variant: {
      id: toNumber(variant.id, `${path}.variant.id`),
      position: toNumber(variant.position, `${path}.variant.position`),
      name: variantName,
      sku: variant.sku,
      deleted: variant.deleted,
    },
    revenue: toNumber(line.revenue, `${path}.revenue`),
    quantitySold: toNumber(line.quantitySold, `${path}.quantitySold`),
  };
}

function parseTopCategoryRevenue(value: unknown): AdminTopCategoryRevenueDto {
  const category = toRecord(value, 'products.topCategoriesByRevenue.item');

  const name = typeof category.name === 'string' ? category.name : requestText(category.name);

  if (typeof name !== 'string') {
    invalidStatsViewShape('products.topCategoriesByRevenue.name');
  }

  return {
    id: toNumber(category.id, 'products.topCategoriesByRevenue.id'),
    name,
    revenue: toNumber(category.revenue, 'products.topCategoriesByRevenue.revenue'),
    quantitySold: toNumber(category.quantitySold, 'products.topCategoriesByRevenue.quantitySold'),
  };
}

function parseProducts(value: unknown): AdminStatsProductsDto {
  const products = toRecord(value, 'products');

  return {
    total: toNumber(products.total, 'products.total'),
    activeTotal: toNumber(products.activeTotal, 'products.activeTotal'),
    deletedTotal: toNumber(products.deletedTotal, 'products.deletedTotal'),
    outOfStockTotal: toNumber(products.outOfStockTotal, 'products.outOfStockTotal'),
    topProductsByRevenue: toArray(
      products.topProductsByRevenue,
      'products.topProductsByRevenue',
    ).map(parseTopProductRevenue),
    topVariantsByRevenue: toArray(
      products.topVariantsByRevenue,
      'products.topVariantsByRevenue',
    ).map(parseTopVariantRevenue),
    topCategoriesByRevenue: toArray(
      products.topCategoriesByRevenue,
      'products.topCategoriesByRevenue',
    ).map(parseTopCategoryRevenue),
  };
}

function parseReviews(value: unknown): AdminStatsReviewsDto {
  const reviews = toRecord(value, 'reviews');

  return {
    total: toNumber(reviews.total, 'reviews.total'),
    ratedTotal: toNumber(reviews.ratedTotal, 'reviews.ratedTotal'),
    newInPeriod: toNumber(reviews.newInPeriod, 'reviews.newInPeriod'),
    avgRating: toNumber(reviews.avgRating, 'reviews.avgRating'),
    negativeCount: toNumber(reviews.negativeCount, 'reviews.negativeCount'),
  };
}

function mapStatsViewRow(
  row: AdminStatsViewRow,
  money: GetAdminStatsResponseDto['money'],
): GetAdminStatsResponseDto {
  return {
    period: parsePeriod(row.period),
    users: parseUsers(row.users),
    orders: parseOrders(row.orders),
    products: parseProducts(row.products),
    reviews: parseReviews(row.reviews),
    money,
    createdAt: toDate(row.createdAt, 'createdAt'),
  };
}

async function showAllStats({
  from,
  to,
  actorId,
  actorRole,
}: AdminStatsDto): Promise<GetAdminStatsResponseDto> {
  const { rows, money, revenues } = await tx(
    async (db) => {
      // set rls context for security_invoker view
      await setUserContext(db, {
        userId: actorId,
        role: actorRole,
      });

      // set stats period used by cartlify.admin_stats_view
      await db.$executeRaw`
      SELECT set_config('cartlify.stats_from', ${from.toISOString()}, true)
    `;

      await db.$executeRaw`
      SELECT set_config('cartlify.stats_to', ${to.toISOString()}, true)
    `;

      // read single json-shaped stats row
      const rows = await db.$queryRaw<AdminStatsViewRow[]>`
      SELECT
        period,
        users,
        orders,
        products,
        reviews,
        "createdAt"
      FROM cartlify.admin_stats_view
      LIMIT 1
    `;

      // the income, the expenses and the margins by the code of the report of the accounting, in the
      // same snapshot: the statistics and the report of the period say the same
      const money = await shopMoneyOf(db, { from, to });
      // the revenue, its delivery and what went back, all time, in the period and the last 7 and 30
      // days: the money of the report of the accounting too
      const now = new Date();
      const day = 86_400_000;
      const periods = {
        total: { from: new Date(0), to: now },
        inPeriod: { from, to },
        last7d: { from: new Date(now.getTime() - 7 * day), to: now },
        last30d: { from: new Date(now.getTime() - 30 * day), to: now },
      };
      const revenues: Record<string, Awaited<ReturnType<typeof shopRevenueOf>>> = {};
      for (const [name, period] of Object.entries(periods)) {
        revenues[name] = await shopRevenueOf(db, period);
      }

      return { rows, money, revenues };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 },
  );

  const row = rows[0];

  if (!row) {
    throw new InternalError({
      reason: 'ADMIN_STATS_VIEW_RETURNED_NO_ROWS',
    });
  }

  const of = (part: 'revenue' | 'deliveryRevenue' | 'returned') => ({
    total: revenues.total![part],
    inPeriod: revenues.inPeriod![part],
    last7d: revenues.last7d![part],
    last30d: revenues.last30d![part],
  });
  const viewed = mapStatsViewRow(row, money);
  const stats = {
    ...viewed,
    orders: {
      ...viewed.orders,
      revenue: of('revenue'),
      deliveryRevenue: of('deliveryRevenue'),
      returned: of('returned'),
    },
  };

  // the money of the shop is for root and an admin root allowed to handle the money: any other admin
  // gets the counts without it
  const mayMoney =
    actorRole === 'ROOT' || (await isMoneyManager({ userId: Number(actorId), role: actorRole }));
  if (mayMoney) return stats;

  return {
    ...stats,
    orders: {
      ...stats.orders,
      revenue: null,
      deliveryRevenue: null,
      returned: null,
      averageOrderValue: null,
    },
    products: {
      ...stats.products,
      topProductsByRevenue: null,
      topVariantsByRevenue: null,
      topCategoriesByRevenue: null,
    },
    money: null,
  };
}

export const adminServices = {
  showAllStats,
  buildAccountingReport,
  reportProducts,
  reportProductsCsv,
  reportVariants,
  reportVariantsCsv,
  reportCategories,
  reportCategoriesCsv,
  reportTimeline,
  reportTimelineCsv,
  listStockBatches,
  correctStockBatch,
  listStockMovements,
  listAuditLog,
  auditLogCsv,
  listStockLog,
  stockLogCsv,
  listStockGroups,
  stockGroupsCsv,
  listMoneyLog,
  moneyLogCsv,
  listMoneyGroups,
  moneyGroupsCsv,
  listReturnLog,
  returnLogCsv,
  listReturnGroups,
  returnGroupsCsv,
  listPriceLog,
  priceLogCsv,
  listAccountLog,
  accountLogCsv,
  listSystemLog,
  systemLogCsv,
  listConsentLog,
  consentLogCsv,
  getLogEvents,
  getAdminAlerts,
  getAlertSubscriptions,
  setAlertSubscription,
  setAlertThreshold,
  setAlertMail,
  setAlertDigest,
  closeInformationalAlert,
  getAlertDismissals,
  setAlertDismissal,
};
