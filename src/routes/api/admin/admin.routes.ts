import type { FastifyInstance } from 'fastify';
import authGuard from '@middlewares/auth.js';
import requireMoneyManager from '@middlewares/requireMoneyManager.js';
import requireRole from '@middlewares/requireRole.js';
import validateId from '@middlewares/validateId.js';
import { adminSchema } from './admin.schemas.js';
import { adminController } from './admin.controllers.js';
import { shopSettingsController } from '../shopSettings/shopSettings.controllers.js';
import { adminShopSettingsSchemas } from '../shopSettings/shopSettings.schemas.js';

export default async function adminRouter(app: FastifyInstance) {
  app.get(
    '/stats',
    {
      config: { personalData: { kind: 'none', why: 'counts and sums of the shop' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getStatsSchema,
    },
    adminController.getAllStats,
  );

  app.get(
    '/reports/accounting',
    {
      config: { personalData: { kind: 'none', why: 'sums of the shop' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getAccountingReportSchema,
    },
    adminController.getAccountingReport,
  );

  app.get(
    '/reports/accounting/products',
    {
      config: { personalData: { kind: 'none', why: 'sums of the products' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getAccountingProductsSchema,
    },
    adminController.getAccountingProducts,
  );

  app.get(
    '/reports/accounting/variants',
    {
      config: { personalData: { kind: 'none', why: 'sums of the variants' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getAccountingVariantsSchema,
    },
    adminController.getAccountingVariants,
  );

  app.get(
    '/reports/accounting/categories',
    {
      config: { personalData: { kind: 'none', why: 'sums of the categories' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getAccountingCategoriesSchema,
    },
    adminController.getAccountingCategories,
  );

  app.get(
    '/reports/accounting/timeline',
    {
      config: { personalData: { kind: 'none', why: 'sums of the periods' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getAccountingTimelineSchema,
    },
    adminController.getAccountingTimeline,
  );

  // the tax of the money of a period, for the declarations (docs/taxes.md)
  app.get(
    '/reports/vat',
    {
      config: { personalData: { kind: 'none', why: 'sums of the tax' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getVatReportSchema,
    },
    adminController.getVatReport,
  );

  app.get(
    '/stock/batches',
    {
      config: { personalData: { kind: 'none', why: 'the stock and its batches' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getStockBatchesSchema,
    },
    adminController.getStockBatches,
  );

  // root corrects a batch written wrong at its delivery
  app.patch(
    '/stock/batches/:batchId',
    {
      preHandler: [authGuard, requireRole(['ROOT']), validateId('batchId')],
      schema: adminSchema.patchStockBatchSchema,
    },
    adminController.patchStockBatch,
  );

  app.get(
    '/stock/movements',
    {
      config: { personalData: { kind: 'none', why: 'the stock and its batches' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getStockMovementsSchema,
    },
    adminController.getStockMovements,
  );

  app.get(
    '/audit-log',
    {
      config: { personalData: { kind: 'list', place: 'admin_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getAuditLogSchema,
    },
    adminController.getAuditLog,
  );

  app.get(
    '/stock-log',
    {
      config: { personalData: { kind: 'list', place: 'stock_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getStockLogSchema,
    },
    adminController.getStockLog,
  );

  app.get(
    '/money-log',
    {
      config: { personalData: { kind: 'list', place: 'money_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getMoneyLogSchema,
    },
    adminController.getMoneyLog,
  );

  // the lines of the stock log and of the money log taken together by their keys, with their sums
  app.get(
    '/stock-log/groups',
    {
      config: { personalData: { kind: 'list', place: 'stock_log_groups' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getStockLogGroupsSchema,
    },
    adminController.getStockLogGroups,
  );

  app.get(
    '/money-log/groups',
    {
      config: { personalData: { kind: 'list', place: 'money_log_groups' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), requireMoneyManager],
      schema: adminSchema.getMoneyLogGroupsSchema,
    },
    adminController.getMoneyLogGroups,
  );

  // the steps of the statements of return, and the lines taken together by their keys
  app.get(
    '/return-log',
    {
      config: { personalData: { kind: 'list', place: 'return_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getReturnLogSchema,
    },
    adminController.getReturnLog,
  );

  app.get(
    '/return-log/groups',
    {
      config: { personalData: { kind: 'list', place: 'return_log_groups' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getReturnLogGroupsSchema,
    },
    adminController.getReturnLogGroups,
  );

  app.get(
    '/price-log',
    {
      config: {
        personalData: { kind: 'none', why: 'the prices and who of the staff changed them' },
      },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getPriceLogSchema,
    },
    adminController.getPriceLog,
  );

  app.get(
    '/account-log',
    {
      config: { personalData: { kind: 'list', place: 'account_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getAccountLogSchema,
    },
    adminController.getAccountLog,
  );

  app.get(
    '/system-log',
    {
      config: { personalData: { kind: 'none', why: 'what the automation did, no person' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getSystemLogSchema,
    },
    adminController.getSystemLog,
  );

  app.get(
    '/consent-log',
    {
      config: { personalData: { kind: 'list', place: 'consent_log' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getConsentLogSchema,
    },
    adminController.getConsentLog,
  );

  app.get(
    '/log-events',
    {
      config: { personalData: { kind: 'none', why: 'the names of the events' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getLogEventsSchema,
    },
    adminController.getLogEvents,
  );

  app.get(
    '/alerts',
    {
      config: { personalData: { kind: 'list', place: 'alerts' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getAlertsSchema,
    },
    adminController.getAlerts,
  );

  app.get(
    '/alerts/subscriptions',
    {
      config: { personalData: { kind: 'none', why: 'the own settings of the alerts' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getAlertSubscriptionsSchema,
    },
    adminController.getAlertSubscriptions,
  );

  app.put(
    '/alerts/subscriptions/:kind',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertSubscriptionSchema,
    },
    adminController.putAlertSubscription,
  );

  app.delete(
    '/alerts/subscriptions/:kind',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.deleteAlertSubscriptionSchema,
    },
    adminController.deleteAlertSubscription,
  );

  app.put(
    '/alerts/subscriptions/:kind/threshold',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertThresholdSchema,
    },
    adminController.putAlertThreshold,
  );

  app.delete(
    '/alerts/subscriptions/:kind/threshold',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.deleteAlertThresholdSchema,
    },
    adminController.deleteAlertThreshold,
  );

  // the mails of a kind of alerts, and the hours of the digest (decision 20 of the check of the logic)
  app.put(
    '/alerts/subscriptions/:kind/mail',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertMailSchema,
    },
    adminController.putAlertMail,
  );

  app.put(
    '/alerts/digest',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertDigestSchema,
    },
    adminController.putAlertDigest,
  );

  // Close of a kind of alerts that only informs
  app.put(
    '/alerts/seen/:kind',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertSeenSchema,
    },
    adminController.putAlertSeen,
  );

  app.get(
    '/alerts/dismissals',
    {
      config: { personalData: { kind: 'none', why: 'the own dismissals of the alerts' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.getAlertDismissalsSchema,
    },
    adminController.getAlertDismissals,
  );

  app.put(
    '/alerts/dismissals/:kind/:id',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.putAlertDismissalSchema,
    },
    adminController.putAlertDismissal,
  );

  app.delete(
    '/alerts/dismissals/:kind/:id',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminSchema.deleteAlertDismissalSchema,
    },
    adminController.deleteAlertDismissal,
  );

  // the data of the shop: the current value of every setting, the ones root has not set yet
  app.get(
    '/shop-settings',
    {
      config: { personalData: { kind: 'none', why: 'the settings of the shop' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminShopSettingsSchemas.getShopSettingsValuesSchema,
    },
    shopSettingsController.getValues,
  );
  app.get(
    '/shop-settings/missing',
    {
      config: { personalData: { kind: 'none', why: 'the settings of the shop' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: adminShopSettingsSchemas.getShopSettingsMissingFieldsSchema,
    },
    shopSettingsController.getMissing,
  );
}
