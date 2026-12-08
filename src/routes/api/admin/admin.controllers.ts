import type { ControllerRouter } from 'types/controller.js';
import type { User } from 'types/user.js';
import type { FastifyReply } from 'fastify';
import type {
  AdminAlertDismissalDto,
  AdminAlertDismissalItemDto,
  AdminAlertDismissalParamsDto,
  AdminAlertKindParamsDto,
  AdminAlertSubscriptionDto,
  AdminAlertSubscriptionsDto,
  AdminAlertMailBodyDto,
  AdminAlertDigestDto,
  AdminAlertThresholdBodyDto,
  AdminAlertSeenDto,
  GetAdminAlertsQueryDto,
  GetAdminVatReportResponseDto,
  AdminAuditLogQueryDto,
  AdminStockLogQueryDto,
  AdminMoneyLogQueryDto,
  AdminLogGroupsQueryDto,
  AdminLogGroupsDto,
  AdminStockLogGroupDto,
  AdminMoneyLogGroupDto,
  AdminReturnLogQueryDto,
  AdminReturnLogGroupDto,
  AdminConsentLogQueryDto,
  AdminAccountLogQueryDto,
  AdminPriceLogQueryDto,
  GetAdminAlertsResponseDto,
  GetAdminAuditLogResponseDto,
  GetAdminStockLogResponseDto,
  GetAdminMoneyLogResponseDto,
  GetAdminReturnLogResponseDto,
  GetAdminConsentLogResponseDto,
  GetAdminAccountLogResponseDto,
  AdminSystemLogQueryDto,
  GetAdminSystemLogResponseDto,
  GetAdminLogEventsResponseDto,
  GetAdminPriceLogResponseDto,
  AdminAccountingQueryDto,
  AdminReportCategoriesQueryDto,
  AdminReportProductsQueryDto,
  AdminReportScopeQueryDto,
  AdminReportTimelineQueryDto,
  AdminStatsDto,
  AdminStatsQueryDto,
  AdminStockBatchesQueryDto,
  AdminStockMovementsQueryDto,
  GetAdminAccountingResponseDto,
  GetAdminReportCategoriesResponseDto,
  GetAdminReportProductsResponseDto,
  GetAdminReportVariantsResponseDto,
  GetAdminReportTimelineResponseDto,
  GetAdminStatsResponseDto,
  GetAdminStockBatchesResponseDto,
  GetAdminStockMovementsResponseDto,
  AdminStockBatchParamsDto,
  AdminStockBatchCorrectBodyDto,
} from 'types/dto/admin.dto.js';
import { BadRequestError, UnauthorizedError } from '@utils/errors.js';
import { isDbYear } from '@helpers/dbDate.js';
import { adminServices } from './admin.services.js';
import { parseProductIds, parseVariantIds } from './services/helpers/accountingReport.helper.js';
import { stockBatchesArgsOf } from './services/stockBatches.service.js';
import { stockMovementsArgsOf } from './services/stockMovements.service.js';
import { auditLogArgsOf } from './services/auditLog.service.js';
import { stockGroupsArgsOf, stockLogArgsOf } from './services/stockLog.service.js';
import { moneyGroupsArgsOf, moneyLogArgsOf } from './services/moneyLog.service.js';
import { priceLogArgsOf } from './services/priceLog.service.js';
import { accountLogArgsOf } from './services/accountLog.service.js';
import { returnGroupsArgsOf, returnLogArgsOf } from './services/returnLog.service.js';
import { systemLogArgsOf } from './services/systemLog.service.js';
import { consentLogArgsOf } from './services/consentLog.service.js';
import { buildVatReport } from './services/vatReport.service.js';

const ALL_TIME_FROM_MS = 0;

function parseOptionalStatsDateMs(value: string | undefined, field: 'from' | 'to'): number | null {
  if (value === undefined) return null;

  const ms = Date.parse(value);

  if (Number.isNaN(ms) || !isDbYear(new Date(ms))) {
    throw new BadRequestError('INVALID_STATS_PERIOD', {
      field,
      reason: 'INVALID_DATE',
    });
  }

  return ms;
}

function normalizeStatsQuery(query: AdminStatsQueryDto, actor: User): AdminStatsDto {
  const parsedFromMs = parseOptionalStatsDateMs(query.from, 'from');
  const parsedToMs = parseOptionalStatsDateMs(query.to, 'to');

  const fromMs = parsedFromMs ?? ALL_TIME_FROM_MS;
  const toMs = parsedToMs ?? Date.now();

  if (fromMs > toMs) {
    throw new BadRequestError('INVALID_STATS_PERIOD', {
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      reason: 'FROM_AFTER_TO',
    });
  }

  return {
    from: new Date(fromMs),
    to: new Date(toMs),
    actorId: actor.id,
    actorRole: actor.role,
  };
}

const getAllStats: ControllerRouter<{}, {}, AdminStatsQueryDto, GetAdminStatsResponseDto> = async (
  req,
  reply,
) => {
  // authGuard should attach actor before role guard
  if (!req.user) {
    throw new UnauthorizedError('LOGIN_REQUIRED');
  }

  // normalize query and pass actor context into service
  const dto = normalizeStatsQuery(req.query, req.user);

  const result = await adminServices.showAllStats(dto);

  return reply.code(200).send(result);
};

// the money of a period [from, to): all time until now when no period is given, the products or
// the variants asked for or all of them
const getAccountingReport: ControllerRouter<
  {},
  {},
  AdminAccountingQueryDto,
  GetAdminAccountingResponseDto
> = async (req, reply) => {
  if (!req.user) {
    throw new UnauthorizedError('LOGIN_REQUIRED');
  }

  const period = normalizeStatsQuery(req.query, req.user);
  const productIds = parseProductIds(req.query.productIds);
  const variantIds = parseVariantIds(req.query.variantIds);

  const result = await adminServices.buildAccountingReport({
    ...period,
    ...(productIds ? { productIds } : {}),
    ...(variantIds ? { variantIds } : {}),
    ...scopeOf(req.query),
  });

  return reply.code(200).send(result);
};

// GET /api/admin/reports/vat: the tax of the money of a period, for the declarations
const getVatReport: ControllerRouter<
  {},
  {},
  AdminStatsQueryDto,
  GetAdminVatReportResponseDto
> = async (req, reply) => {
  if (!req.user) {
    throw new UnauthorizedError('LOGIN_REQUIRED');
  }

  const period = normalizeStatsQuery(req.query, req.user);
  return reply.code(200).send(await buildVatReport(period));
};

// the products of a report: a category with its whole branch unless branch is false
const scopeOf = (query: AdminReportScopeQueryDto) => ({
  ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
  branch: query.branch !== false,
});

// a report as a file for the accountant
const sendCsv = (reply: FastifyReply, file: { fileName: string; body: string }) =>
  reply
    .code(200)
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${file.fileName}"`)
    .send(file.body);

// the arguments of the report by product and of the report by variant: the period, the products
// or the variants asked for, the category, the sort and the page
const productReportArgsOf = (q: AdminReportProductsQueryDto, user: User) => {
  const productIds = parseProductIds(q.productIds);
  const variantIds = parseVariantIds(q.variantIds);

  return {
    ...normalizeStatsQuery(q, user),
    ...(productIds ? { productIds } : {}),
    ...(variantIds ? { variantIds } : {}),
    ...scopeOf(q),
    sortBy: q.sortBy ?? 'revenue',
    sortOrder: q.sortOrder ?? 'desc',
    limit: q.limit ?? 20,
    cursor: q.cursor,
  };
};

// the money of each product (all its variants added up), sorted and paged; the csv has every product
const getAccountingProducts: ControllerRouter<
  {},
  {},
  AdminReportProductsQueryDto,
  GetAdminReportProductsResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = productReportArgsOf(req.query, req.user);

  if (req.query.format === 'csv') {
    return sendCsv(reply, await adminServices.reportProductsCsv(args));
  }
  return reply.code(200).send(await adminServices.reportProducts(args));
};

// the money of each variant (with its product), sorted and paged; the csv has every variant
const getAccountingVariants: ControllerRouter<
  {},
  {},
  AdminReportProductsQueryDto,
  GetAdminReportVariantsResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = productReportArgsOf(req.query, req.user);

  if (req.query.format === 'csv') {
    return sendCsv(reply, await adminServices.reportVariantsCsv(args));
  }
  return reply.code(200).send(await adminServices.reportVariants(args));
};

// the money of each category, with its branch or its own products only
const getAccountingCategories: ControllerRouter<
  {},
  {},
  AdminReportCategoriesQueryDto,
  GetAdminReportCategoriesResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const q = req.query;
  const args = {
    ...normalizeStatsQuery(q, req.user),
    ...scopeOf(q),
    sortBy: q.sortBy ?? 'revenue',
    sortOrder: q.sortOrder ?? 'desc',
  };

  if (q.format === 'csv') return sendCsv(reply, await adminServices.reportCategoriesCsv(args));
  return reply.code(200).send(await adminServices.reportCategories(args));
};

// the money of the days, weeks or months of the shop; without a start, the step of the end and
// the eleven before it
const getAccountingTimeline: ControllerRouter<
  {},
  {},
  AdminReportTimelineQueryDto,
  GetAdminReportTimelineResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const q = req.query;
  const period = normalizeStatsQuery(q, req.user);
  const productIds = parseProductIds(q.productIds);
  const variantIds = parseVariantIds(q.variantIds);
  const args = {
    actorId: period.actorId,
    actorRole: period.actorRole,
    to: period.to,
    from: q.from === undefined ? undefined : period.from,
    ...(productIds ? { productIds } : {}),
    ...(variantIds ? { variantIds } : {}),
    ...scopeOf(q),
    step: q.step ?? 'month',
    sortBy: q.sortBy ?? 'period',
    sortOrder: q.sortOrder ?? 'asc',
  };

  if (q.format === 'csv') return sendCsv(reply, await adminServices.reportTimelineCsv(args));
  return reply.code(200).send(await adminServices.reportTimeline(args));
};

// the batches of the stock, a page at a time
const getStockBatches: ControllerRouter<
  {},
  {},
  AdminStockBatchesQueryDto,
  GetAdminStockBatchesResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.listStockBatches(stockBatchesArgsOf(req.query, req.user));
  return reply.code(200).send(result);
};

// root corrects a batch written wrong at its delivery
const patchStockBatch: ControllerRouter<
  AdminStockBatchParamsDto,
  AdminStockBatchCorrectBodyDto,
  {},
  GetAdminStockBatchesResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.correctStockBatch({
    actorId: req.user.id,
    actorRole: req.user.role,
    batchId: Number(req.params.batchId),
    unitCost: req.body.unitCost,
    expiresAt: req.body.expiresAt,
    note: req.body.note,
  });
  return reply.code(200).send(result);
};

// the steps of the stock in one journal, a page at a time
const getStockMovements: ControllerRouter<
  {},
  {},
  AdminStockMovementsQueryDto,
  GetAdminStockMovementsResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.listStockMovements(stockMovementsArgsOf(req.query, req.user));
  return reply.code(200).send(result);
};

// the admin log with its filters; the csv has every line of them
const getAuditLog: ControllerRouter<
  {},
  {},
  AdminAuditLogQueryDto,
  GetAdminAuditLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = auditLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.auditLogCsv(args));

  return reply.code(200).send(await adminServices.listAuditLog(args));
};

// the stock log with its filters; the csv has every line of them
const getStockLog: ControllerRouter<
  {},
  {},
  AdminStockLogQueryDto,
  GetAdminStockLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = stockLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.stockLogCsv(args));

  return reply.code(200).send(await adminServices.listStockLog(args));
};

// the money log with its filters; the csv has every line of them
const getMoneyLog: ControllerRouter<
  {},
  {},
  AdminMoneyLogQueryDto,
  GetAdminMoneyLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = moneyLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.moneyLogCsv(args));

  return reply.code(200).send(await adminServices.listMoneyLog(args));
};

// the lines of the stock log and of the money log taken together by up to three keys: the
// filters of the journal, then the groups
type GroupsQuery = AdminLogGroupsQueryDto & Record<string, unknown>;

// the filters of the journal for its groups: the sort named is the groups' own (their count, a key
// they group by, a sum), not one of the journal, which would refuse it
const filtersOf = <Query>(query: GroupsQuery) => ({ ...query, sortBy: undefined }) as Query;

const getStockLogGroups: ControllerRouter<
  {},
  {},
  GroupsQuery,
  AdminLogGroupsDto<AdminStockLogGroupDto>
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = stockLogArgsOf(filtersOf<AdminStockLogQueryDto>(req.query), req.user);
  const groups = stockGroupsArgsOf(req.query);
  if (req.query.format === 'csv') {
    return sendCsv(reply, await adminServices.stockGroupsCsv(args, groups));
  }

  return reply
    .code(200)
    .send(
      (await adminServices.listStockGroups(
        args,
        groups,
      )) as AdminLogGroupsDto<AdminStockLogGroupDto>,
    );
};

// the steps of the statements of return with their filters; the csv has every line of them
const getReturnLog: ControllerRouter<
  {},
  {},
  AdminReturnLogQueryDto,
  GetAdminReturnLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = returnLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.returnLogCsv(args));

  return reply.code(200).send(await adminServices.listReturnLog(args));
};

const getReturnLogGroups: ControllerRouter<
  {},
  {},
  GroupsQuery,
  AdminLogGroupsDto<AdminReturnLogGroupDto>
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = returnLogArgsOf(filtersOf<AdminReturnLogQueryDto>(req.query), req.user);
  const groups = returnGroupsArgsOf(req.query);
  if (req.query.format === 'csv') {
    return sendCsv(reply, await adminServices.returnGroupsCsv(args, groups));
  }

  return reply
    .code(200)
    .send(
      (await adminServices.listReturnGroups(
        args,
        groups,
      )) as AdminLogGroupsDto<AdminReturnLogGroupDto>,
    );
};

const getMoneyLogGroups: ControllerRouter<
  {},
  {},
  GroupsQuery,
  AdminLogGroupsDto<AdminMoneyLogGroupDto>
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = moneyLogArgsOf(filtersOf<AdminMoneyLogQueryDto>(req.query), req.user);
  const groups = moneyGroupsArgsOf(req.query);
  if (req.query.format === 'csv') {
    return sendCsv(reply, await adminServices.moneyGroupsCsv(args, groups));
  }

  return reply
    .code(200)
    .send(
      (await adminServices.listMoneyGroups(
        args,
        groups,
      )) as AdminLogGroupsDto<AdminMoneyLogGroupDto>,
    );
};

// the log of prices of every product, the same way
const getPriceLog: ControllerRouter<
  {},
  {},
  AdminPriceLogQueryDto,
  GetAdminPriceLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = priceLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.priceLogCsv(args));

  return reply.code(200).send(await adminServices.listPriceLog(args));
};

// the system log, the same way
const getSystemLog: ControllerRouter<
  {},
  {},
  AdminSystemLogQueryDto,
  GetAdminSystemLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = systemLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.systemLogCsv(args));

  return reply.code(200).send(await adminServices.listSystemLog(args));
};

// the account log, the same way
const getAccountLog: ControllerRouter<
  {},
  {},
  AdminAccountLogQueryDto,
  GetAdminAccountLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = accountLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.accountLogCsv(args));

  return reply.code(200).send(await adminServices.listAccountLog(args));
};

// the log of consents, the same way
const getConsentLog: ControllerRouter<
  {},
  {},
  AdminConsentLogQueryDto,
  GetAdminConsentLogResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const args = consentLogArgsOf(req.query, req.user);
  if (req.query.format === 'csv') return sendCsv(reply, await adminServices.consentLogCsv(args));

  return reply.code(200).send(await adminServices.listConsentLog(args));
};

// the events every journal writes, for the checkboxes of a page
const getLogEvents: ControllerRouter<{}, {}, {}, GetAdminLogEventsResponseDto> = async (
  _req,
  reply,
) => reply.code(200).send(adminServices.getLogEvents());

// the alerts of the actor, each kind of their zone with its count, or the ones they follow
const getAlerts: ControllerRouter<
  {},
  {},
  GetAdminAlertsQueryDto,
  GetAdminAlertsResponseDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.getAdminAlerts(
    { actorId: req.user.id, actorRole: req.user.role },
    {
      subscribed: req.query.subscribed === true,
      kinds: req.query.kinds === undefined ? undefined : req.query.kinds.split(','),
      groups: req.query.group === undefined ? undefined : req.query.group.split(','),
    },
  );
  return reply.code(200).send(result);
};

const getAlertSubscriptions: ControllerRouter<{}, {}, {}, AdminAlertSubscriptionsDto> = async (
  req,
  reply,
) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.getAlertSubscriptions({
    actorId: req.user.id,
    actorRole: req.user.role,
  });
  return reply.code(200).send(result);
};

// a kind of alerts on (PUT) or off (DELETE) for the actor
const alertSubscription =
  (
    subscribed: boolean,
  ): ControllerRouter<AdminAlertKindParamsDto, {}, {}, AdminAlertSubscriptionDto> =>
  async (req, reply) => {
    if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

    const result = await adminServices.setAlertSubscription({
      actorId: req.user.id,
      actorRole: req.user.role,
      kind: req.params.kind,
      subscribed,
    });
    return reply.code(200).send(result);
  };

// the threshold of a kind of alerts set (PUT) or given back to the server (DELETE) for the actor
const putAlertThreshold: ControllerRouter<
  AdminAlertKindParamsDto,
  AdminAlertThresholdBodyDto,
  {},
  AdminAlertSubscriptionDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.setAlertThreshold({
    actorId: req.user.id,
    actorRole: req.user.role,
    kind: req.params.kind,
    value: req.body.value,
    window: req.body.window ?? null,
  });
  return reply.code(200).send(result);
};

// the mails of a kind of alerts for the actor
const putAlertMail: ControllerRouter<
  AdminAlertKindParamsDto,
  AdminAlertMailBodyDto,
  {},
  AdminAlertSubscriptionDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.setAlertMail({
    actorId: req.user.id,
    actorRole: req.user.role,
    kind: req.params.kind,
    mail: req.body.mail,
  });
  return reply.code(200).send(result);
};

// the hours of the digest of the alerts of the actor
const putAlertDigest: ControllerRouter<{}, AdminAlertDigestDto, {}, AdminAlertDigestDto> = async (
  req,
  reply,
) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.setAlertDigest({
    actorId: req.user.id,
    actorRole: req.user.role,
    hours: req.body.hours,
  });
  return reply.code(200).send(result);
};

// Close of a kind of alerts that only informs: what the actor saw of it is put away
const putAlertSeen: ControllerRouter<AdminAlertKindParamsDto, {}, {}, AdminAlertSeenDto> = async (
  req,
  reply,
) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.closeInformationalAlert({
    actorId: req.user.id,
    actorRole: req.user.role,
    kind: req.params.kind,
  });
  return reply.code(200).send(result);
};

const deleteAlertThreshold: ControllerRouter<
  AdminAlertKindParamsDto,
  {},
  {},
  AdminAlertSubscriptionDto
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.setAlertThreshold({
    actorId: req.user.id,
    actorRole: req.user.role,
    kind: req.params.kind,
    value: null,
  });
  return reply.code(200).send(result);
};

const getAlertDismissals: ControllerRouter<
  {},
  {},
  {},
  { items: AdminAlertDismissalItemDto[] }
> = async (req, reply) => {
  if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

  const result = await adminServices.getAlertDismissals({
    actorId: req.user.id,
    actorRole: req.user.role,
  });
  return reply.code(200).send(result);
};

// a case of an alert put aside (PUT) or taken back (DELETE) for the actor
const alertDismissal =
  (
    dismissed: boolean,
  ): ControllerRouter<AdminAlertDismissalParamsDto, {}, {}, AdminAlertDismissalDto> =>
  async (req, reply) => {
    if (!req.user) throw new UnauthorizedError('LOGIN_REQUIRED');

    const result = await adminServices.setAlertDismissal({
      actorId: req.user.id,
      actorRole: req.user.role,
      kind: req.params.kind,
      id: req.params.id,
      dismissed,
    });
    return reply.code(200).send(result);
  };

export const adminController = {
  getAllStats,
  getAccountingReport,
  getAccountingProducts,
  getAccountingVariants,
  getAccountingCategories,
  getAccountingTimeline,
  getVatReport,
  getStockBatches,
  patchStockBatch,
  getStockMovements,
  getAuditLog,
  getStockLog,
  getMoneyLog,
  getStockLogGroups,
  getMoneyLogGroups,
  getPriceLog,
  getAccountLog,
  getSystemLog,
  getReturnLog,
  getReturnLogGroups,
  getConsentLog,
  getLogEvents,
  getAlerts,
  getAlertSubscriptions,
  putAlertSubscription: alertSubscription(true),
  deleteAlertSubscription: alertSubscription(false),
  putAlertThreshold,
  putAlertMail,
  putAlertDigest,
  putAlertSeen,
  deleteAlertThreshold,
  getAlertDismissals,
  putAlertDismissal: alertDismissal(true),
  deleteAlertDismissal: alertDismissal(false),
};
