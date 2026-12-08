import env from '@config/env.js';
import { Prisma } from '@prisma/client';

import { isAvailableLocale } from '@config/locales.js';
import { shopCountries } from '@config/shopCountries.js';
import { missingShopSettingsFields, shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { askMoneyManager, isMoneyManager } from '@db/moneyManager.helper.js';
import { askNewsletterManager, isNewsletterManager } from '@db/newsletterManager.helper.js';
import { shopToday } from '@helpers/shopDay.js';
import { parseShopTime } from '@helpers/shopTime.js';
import { readDeliveryProviderDown } from '@providers/delivery/index.js';
import { receiptProvider } from '@providers/receipts/index.js';
import { BadRequestError, NotFoundError } from '@utils/errors.js';
import { automationFailuresWithin } from '@redis/automationFailures.js';
import { isRedisReady } from '@redis/client.js';
import { stalledWorkers } from '@redis/workerBeats.js';
import { readSendingHalt } from '../../newsletters/services/helpers/sendingHalt.helper.js';
import {
  dismissalFieldOf,
  dropDismissals,
  listDismissals,
  putCaseAside,
  readDismissals,
  takeCaseBack,
  type Dismissal,
} from './helpers/alertDismissals.helper.js';
import {
  readParcelRefusals,
  readSeen,
  setParcelRefusalsCounted,
  writeSeen,
} from './helpers/taxAlerts.helper.js';
import {
  ALERT_GROUP_OF,
  alertKindsOf,
  INFORMATIONAL_ALERT_KINDS,
  numbersReady,
  type AlertRights,
  alertWindowOf,
  assertThreshold,
  thresholdOf,
  type AlertWindow,
} from './helpers/alertKinds.helper.js';
import { alertListOf } from './helpers/alertLists.helper.js';
import { utcTime } from './helpers/accountingSql.helper.js';
import { BOUNCED_MAILS } from '../../orders/services/bouncedMails.service.js';

import type {
  AdminAlertDismissalDto,
  AdminAlertDismissalItemDto,
  AdminAlertDto,
  AdminAlertDigestDto,
  AdminAlertKind,
  AdminAlertMail,
  AdminAlertSeenDto,
  AdminAlertSubscriptionDto,
  AdminAlertSubscriptionsDto,
  GetAdminAlertsResponseDto,
} from 'types/dto/admin.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';
import {
  isCaseKind,
  countedCasesOf,
  countedCases,
  type CaseKind,
} from './helpers/alertCases.helper.js';

// the alerts of an admin (GET /api/admin/alerts): what waits for the work of an admin, each kind
// with how many cases wait, counted when asked in one snapshot with the thresholds of the actor,
// and the request to the list of the app that shows those cases. Root has the actions of the
// admins too. Each admin and each root, for themselves, follows a kind or not and sets its
// threshold (admin_alert_settings), and puts single cases aside (in redis). The cases of the
// stock are variants (a product with three variants out of stock is three cases). The kinds of the
// newsletters (their cases are campaigns, but for the stop of the sending worker, which is one state
// the pass writes in redis) are of root and of the admins root allowed to run the newsletters: the
// right is asked of the database in every call, so an admin who lost it stops seeing, counting and
// setting these kinds at once, and one who got it starts

type Db = Prisma.TransactionClient;
type Actor = { actorId: UserId; actorRole: Role };

type Setting = {
  subscribed: boolean;
  threshold: number | null;
  window: number | null;
  mail: AdminAlertMail;
};

// a kind without a row is not followed, has no numbers and no mails: a person follows the kinds
// they need
const DEFAULT_SETTING: Setting = { subscribed: false, threshold: null, window: null, mail: 'none' };

// the digest of the alerts goes at most once in these hours while the person has not set theirs
export const DEFAULT_DIGEST_HOURS = 24;

async function settingsOf(db: Db, userId: number): Promise<Map<string, Setting>> {
  const rows = await db.adminAlertSetting.findMany({
    where: { userId },
    select: { kind: true, subscribed: true, threshold: true, window: true, mail: true },
  });
  return new Map(
    rows.map((row) => [
      row.kind,
      {
        subscribed: row.subscribed,
        threshold: row.threshold,
        window: row.window,
        mail: row.mail as AdminAlertMail,
      },
    ]),
  );
}

// the numbers a kind is counted with, its window now, and whether it works for the person: a kind
// with numbers only once they wrote them. A kind that only informs counts what came after the
// person closed it (seen)
const scopeOf = (kind: AdminAlertKind, setting: Setting, now: number, seen: Date | null = null) => {
  const ready = numbersReady(kind, setting.threshold, setting.window);
  const threshold = ready ? setting.threshold : null;
  const window = alertWindowOf(kind, threshold, now, shopToday(now), setting.window);
  return {
    ready,
    threshold,
    window: INFORMATIONAL_ALERT_KINDS.has(kind) && seen ? { ...window, since: seen } : window,
  };
};

// the cases of the tax kept in redis as the kind counts them: the countries with so many refusals within the limit of a parcel in
// the last days of the window (the time of the last day with one)
async function redisCasesOf(
  kinds: readonly AdminAlertKind[],
  settings: Map<string, Setting>,
  now: number,
): Promise<{ refusals: AlertWindow }> {
  const refusals: AlertWindow = { ids: [], times: [] };

  const setting = settings.get('tax_parcel_limit_refusals') ?? DEFAULT_SETTING;
  if (
    kinds.includes('tax_parcel_limit_refusals') &&
    numbersReady('tax_parcel_limit_refusals', setting.threshold, setting.window)
  ) {
    const days = Array.from({ length: setting.window! }, (_, i) => shopToday(now - i * 86_400_000));
    const countries = [...shopCountries().values()]
      .filter((c) => c.parcelLimit)
      .map((c) => c.country);
    for (const [country, counted] of await readParcelRefusals(countries, days)) {
      const total = counted.reduce((sum, entry) => sum + entry.count, 0);
      if (total < setting.threshold!) continue;
      refusals.ids!.push(country);
      // the case is as new as the start of its latest day in the time zone of the shop: the midnight
      // of utc would be a time ahead of now in the hours the shop is a day ahead, and a case closed
      // then would come back
      const latest = counted
        .map((entry) => entry.day)
        .sort()
        .at(-1)!;
      refusals.times!.push(
        (parseShopTime(`${latest}T00:00`, env.SHOP_TIME_ZONE) ?? new Date(now)).toISOString(),
      );
    }
  }
  return { refusals };
}

// the kinds counted from what Redis keeps (the marks of the workers, the failures of the automation,
// the refusals of the tax within the limit of a parcel, the halt of the sending, the provider of the
// delivery down; the stops of the sales are in the database): without Redis their state is not known, and the count is null, never a quiet 0
// (CLAUDE.md, a missing value is no zero)
export const REDIS_ALERT_KINDS: ReadonlySet<AdminAlertKind> = new Set<AdminAlertKind>([
  'worker_stalled',
  'automation_failed',
  'tax_parcel_limit_refusals',
  'newsletter_sending_halted',
  'delivery_provider_down',
]);

// the window of a kind with its cases kept in redis
const withRedisCases = (
  kind: AdminAlertKind,
  window: AlertWindow,
  fromRedis: { refusals: AlertWindow },
): AlertWindow =>
  kind === 'tax_parcel_limit_refusals' ? { ...window, ...fromRedis.refusals } : window;

const asideOf = (dismissals: Dismissal[] | null, kind: string) =>
  (dismissals ?? [])
    .filter((dismissal) => dismissal.kind === kind)
    .map((dismissal) => dismissal.id);

// the marks of the cases that are no longer aside: their case is over, or their kind is not one
// of the cases of the actor any more
const marksOver = (dismissals: Dismissal[], kept: Set<string>) =>
  dismissals
    .map((dismissal) => dismissalFieldOf(dismissal.kind, dismissal.id))
    .filter((field) => !kept.has(field));

// may the actor run the newsletters, and handle the money, and so see the kinds of each? Root always;
// an admin while root allows it (asked now, in the transaction that has the actor's context, one
// question after the other); nobody else. The routes of the alerts are for admins and root, so the
// other roles are no more than a guard
async function rightsOf(db: Db, actor: Actor): Promise<AlertRights> {
  if (actor.actorRole === 'ROOT') return { newsletters: true, money: true };
  if (actor.actorRole !== 'ADMIN') return { newsletters: false, money: false };

  const newsletters = await askNewsletterManager(db);
  const money = await askMoneyManager(db);

  return { newsletters, money };
}

// the same for a call that has no transaction of its own
async function rightsNow(actor: Actor): Promise<AlertRights> {
  if (actor.actorRole === 'ROOT') return { newsletters: true, money: true };
  if (actor.actorRole !== 'ADMIN') return { newsletters: false, money: false };

  const who = { userId: Number(actor.actorId), role: actor.actorRole };
  const newsletters = await isNewsletterManager(who);
  const money = await isMoneyManager(who);

  return { newsletters, money };
}

// the count of a kind that is a state of the shop, not cases: a worker silent, the failures of the
// automation, the fees in another currency, the mails of the buyers bouncing, the newsletters halted,
// the delivery provider down, a change of the tax of the shop waiting, a language not available, the
// settings missing
async function stateTallyOf(
  db: Prisma.TransactionClient,
  kind: AdminAlertKind,
  at: {
    threshold: number | null;
    window: AlertWindow;
    now: number;
    halt: Awaited<ReturnType<typeof readSendingHalt>>;
    providerDown: Date | null;
  },
): Promise<{ count: number | null; dismissed: number }> {
  const { threshold, window, now, halt, providerDown } = at;
  if (kind === 'worker_stalled') {
    // a worker of any kind on any server silent longer than the seconds (marks in Redis)
    return { count: (await stalledWorkers(threshold ?? 0, now)).length, dismissed: 0 };
  } else if (kind === 'automation_failed') {
    // the failures of the tasks, the workers and the webhooks of the last hours
    return { count: await automationFailuresWithin(threshold ?? 0, now), dismissed: 0 };
  } else if (kind === 'payment_fees_foreign') {
    // the fees of the provider that came in another currency than the money of the shop in
    // the last days: no money of the reports, the accountant counts them by hand
    return {
      count: await db.moneyLog.count({
        where: {
          feeCurrency: { not: null },
          feeAt: { gte: window.since ?? new Date(now - (threshold ?? 0) * 86_400_000) },
        },
      }),
      dismissed: 0,
    };
  } else if (kind === 'shop_mails_bouncing') {
    // so many mails of the buyers did not arrive in the last hour: one state
    const [row] = await db.$queryRaw<{ total: bigint }[]>`
      select count(*) as total from ${BOUNCED_MAILS} as t
      where t.at >= ${utcTime(window.since ?? new Date(now - 3_600_000))}`;
    return { count: Number(row?.total ?? 0) >= (window.units ?? 1) ? 1 : 0, dismissed: 0 };
  } else if (kind === 'newsletter_sending_halted') {
    return { count: halt ? 1 : 0, dismissed: 0 };
  } else if (kind === 'delivery_provider_down') {
    // down since before the threshold, while the shop sends by its carriers
    const down =
      shopSettings().deliveryMethods.includes('carrier') &&
      providerDown !== null &&
      providerDown < (window.before ?? new Date(0));
    return { count: down ? 1 : 0, dismissed: 0 };
  } else if (kind === 'tax_vat_change_pending') {
    // a change of the tax of the shop itself waits for the orders waiting for their payment
    return { count: shopSettings().vatPayerNext === null ? 0 : 1, dismissed: 0 };
  } else if (kind === 'shop_locale_missing') {
    // a language root has not set yet is the alert of the missing settings, not this one
    const shop = shopSettings().shopLocale;
    return { count: shop === null || isAvailableLocale(shop) ? 0 : 1, dismissed: 0 };
  } else {
    return {
      count: missingShopSettingsFields({ receipts: receiptProvider.makesReceipts() }).length,
      dismissed: 0,
    };
  }
}

// the alerts of the actor: every kind of their zone, or only the ones they follow (subscribed), only
// the kinds named, only the kinds of the groups named (a kind not counted keeps its marks aside, as
// one not followed)
export async function getAdminAlerts(
  actor: Actor,
  opts: {
    subscribed?: boolean | undefined;
    kinds?: string[] | undefined;
    groups?: string[] | undefined;
  } = {},
): Promise<GetAdminAlertsResponseDto> {
  const now = Date.now();
  const userId = Number(actor.actorId);
  const dismissals = await readDismissals(userId);
  // the last stop of the sending worker and the time the delivery provider stopped answering, read
  // before the snapshot of the database (they are in redis)
  // whether Redis answers, once for the whole count (a kind kept there is not known without it)
  const redisUp = isRedisReady();
  const halt = await readSendingHalt();
  const providerDown = await readDeliveryProviderDown();
  // what the actor closed of the kinds that only inform (redis)
  const seen = await readSeen(userId);

  const { alerts, kept, countedKinds, kinds } = await tx(
    async (db) => {
      await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
      const settings = await settingsOf(db, userId);
      const kinds = alertKindsOf(actor.actorRole, await rightsOf(db, actor));

      // the kinds told, each with its setting, threshold and window, and the cases of all of them;
      // a kind whose numbers the actor has not written counts nothing
      const told = kinds
        .map((kind) => ({ kind, setting: settings.get(kind) ?? DEFAULT_SETTING }))
        .filter(({ setting }) => !opts.subscribed || setting.subscribed)
        .filter(({ kind }) => !opts.kinds || opts.kinds.includes(kind))
        .filter(({ kind }) => !opts.groups || opts.groups.includes(ALERT_GROUP_OF[kind]))
        .map(({ kind, setting }) => ({
          kind,
          setting,
          ...scopeOf(kind, setting, now, seen?.get(kind) ?? null),
        }));
      const fromRedis = await redisCasesOf(
        told.map(({ kind }) => kind),
        settings,
        now,
      );
      const counted = await countedCasesOf(
        db,
        told.flatMap(({ kind, window, ready }) =>
          isCaseKind(kind) && ready
            ? [
                {
                  kind,
                  window: withRedisCases(kind, window, fromRedis),
                  aside: asideOf(dismissals, kind),
                },
              ]
            : [],
        ),
      );

      const alerts: AdminAlertDto[] = [];
      // the marks still aside, and the kinds counted: a mark of a kind not counted stays
      const kept = new Set<string>();
      const countedKinds = new Set<string>();
      for (const { kind, setting, threshold, window, ready } of told) {
        let tally: { count: number | null; dismissed: number };
        if (!ready) {
          tally = { count: 0, dismissed: 0 };
        } else if (REDIS_ALERT_KINDS.has(kind) && !redisUp) {
          // Redis cannot say: the state is not known
          tally = { count: null, dismissed: 0 };
        } else if (isCaseKind(kind)) {
          const cases = counted.get(kind)!;
          for (const id of cases.found) kept.add(dismissalFieldOf(kind, id));
          countedKinds.add(kind);
          tally = { count: cases.count, dismissed: cases.dismissed };
        } else {
          tally = await stateTallyOf(db, kind, { threshold, window, now, halt, providerDown });
        }

        alerts.push({
          kind,
          group: ALERT_GROUP_OF[kind],
          subscribed: setting.subscribed,
          ...tally,
          threshold,
          list: alertListOf(kind, window),
          occurredAt:
            kind === 'newsletter_sending_halted' && halt
              ? halt.at.toISOString()
              : kind === 'delivery_provider_down' && (tally.count ?? 0) > 0 && providerDown
                ? providerDown.toISOString()
                : null,
          window: ready ? setting.window : null,
          informational: INFORMATIONAL_ALERT_KINDS.has(kind),
          seenUntil: seen?.get(kind)?.toISOString() ?? null,
        });
      }
      return { alerts, kept, countedKinds, kinds };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 },
  );

  if (dismissals) {
    // a kind that is not counted keeps its marks, unless it is not a kind of the actor at all (a
    // kind of the newsletters, once the actor lost the right to run them, is none of theirs)
    const own = new Set<string>(kinds);
    const looked = dismissals.filter(
      (dismissal) => countedKinds.has(dismissal.kind) || !own.has(dismissal.kind),
    );
    await dropDismissals(userId, marksOver(looked, kept));
  }

  return {
    alerts,
    total: alerts.reduce((sum, alert) => sum + (alert.count ?? 0), 0),
    dismissalsAvailable: dismissals !== null,
    generatedAt: new Date(now).toISOString(),
  };
}

const assertKind = async (kind: string, actor: Actor): Promise<AdminAlertKind> => {
  const kinds: string[] = alertKindsOf(actor.actorRole, await rightsNow(actor));
  if (!kinds.includes(kind)) throw new NotFoundError('ALERT_KIND_NOT_FOUND', { kind });
  return kind as AdminAlertKind;
};

// a kind of the actor whose cases have an id
const assertCaseKind = async (kind: string, actor: Actor): Promise<CaseKind> => {
  const known = await assertKind(kind, actor);
  if (!isCaseKind(known)) throw new NotFoundError('ALERT_KIND_NOT_FOUND', { kind });
  return known;
};

const subscriptionOf = (kind: AdminAlertKind, setting: Setting): AdminAlertSubscriptionDto => ({
  kind,
  subscribed: setting.subscribed,
  threshold: thresholdOf(kind, setting.threshold, setting.window),
  mail: setting.mail,
});

export async function getAlertSubscriptions(actor: Actor): Promise<AdminAlertSubscriptionsDto> {
  const { settings, kinds, digestHours } = await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    const settings = await settingsOf(db, Number(actor.actorId));
    const kinds = alertKindsOf(actor.actorRole, await rightsOf(db, actor));
    const own = await db.user.findUnique({
      where: { id: Number(actor.actorId) },
      select: { alertDigestHours: true },
    });
    return { settings, kinds, digestHours: own?.alertDigestHours ?? DEFAULT_DIGEST_HOURS };
  });

  return {
    items: kinds.map((kind) => subscriptionOf(kind, settings.get(kind) ?? DEFAULT_SETTING)),
    digestHours,
  };
}

// one part of the setting of a kind of the actor, the other one as it is: the row is added or
// changed in one step, so two changes at once do not lose one another
// a person follows a kind with numbers only with them written, and keeps them while they follow it
// (ALERT_THRESHOLD_REQUIRED): the row is read and changed in one step under its lock, so two changes
// at once do not lose one another
async function writeSetting(
  actor: Actor,
  kind: AdminAlertKind,
  change:
    | { subscribed: boolean }
    | { threshold: number | null; window: number | null }
    | { mail: AdminAlertMail },
): Promise<Setting> {
  const userId = Number(actor.actorId);

  const setting = await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
    await db.$executeRaw`
      insert into cartlify.admin_alert_settings ("userId", kind) values (${userId}, ${kind})
      on conflict ("userId", kind) do nothing`;
    const [row] = await db.$queryRaw<Setting[]>`
      select subscribed, threshold, "window", mail from cartlify.admin_alert_settings
      where "userId" = ${userId} and kind = ${kind} for update`;
    const next: Setting = { ...(row ?? DEFAULT_SETTING), ...change };
    // a kind followed, or mailed, counts only with its numbers written
    if (
      (next.subscribed || next.mail !== 'none') &&
      !numbersReady(kind, next.threshold, next.window)
    ) {
      throw new BadRequestError('ALERT_THRESHOLD_REQUIRED', { kind });
    }
    await db.$executeRaw`
      update cartlify.admin_alert_settings
      set subscribed = ${next.subscribed}, threshold = ${next.threshold}::int,
          "window" = ${next.window}::int, mail = ${next.mail}
      where "userId" = ${userId} and kind = ${kind}`;
    // the refusals within the limit of a parcel are counted while a root follows the kind
    const counted =
      kind === 'tax_parcel_limit_refusals'
        ? (
            await db.$queryRaw<{ followed: boolean }[]>`
              select cartlify.alert_kind_followed(${kind}) as followed`
          )[0]?.followed === true
        : null;
    return { next, counted };
  });

  if (setting.counted !== null) await setParcelRefusalsCounted(setting.counted);
  return setting.next;
}

// follows a kind (subscribed) or not; its numbers stay; done already is no matter
export async function setAlertSubscription(args: {
  actorId: UserId;
  actorRole: Role;
  kind: string;
  subscribed: boolean;
}): Promise<AdminAlertSubscriptionDto> {
  const kind = await assertKind(args.kind, args);
  const setting = await writeSetting(args, kind, { subscribed: args.subscribed });
  return subscriptionOf(kind, setting);
}

// the mails of a kind for the actor (decision 20 of the check of the logic): none, now or digest; a
// kind with numbers is mailed only with them written (ALERT_THRESHOLD_REQUIRED)
export async function setAlertMail(args: {
  actorId: UserId;
  actorRole: Role;
  kind: string;
  mail: AdminAlertMail;
}): Promise<AdminAlertSubscriptionDto> {
  const kind = await assertKind(args.kind, args);
  const setting = await writeSetting(args, kind, { mail: args.mail });
  return subscriptionOf(kind, setting);
}

// the hours of the digest of the alerts of the actor: at most one digest in them
export async function setAlertDigest(args: {
  actorId: UserId;
  actorRole: Role;
  hours: number;
}): Promise<AdminAlertDigestDto> {
  await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    await db.$executeRaw`
      update cartlify.users set "alertDigestHours" = ${args.hours}::int where id = ${Number(args.actorId)}`;
  });
  return { hours: args.hours };
}

// writes the numbers of a kind (its threshold, and the window of a kind that takes one), or takes
// them away (null) from a kind the person does not follow; whether it is followed stays
export async function setAlertThreshold(args: {
  actorId: UserId;
  actorRole: Role;
  kind: string;
  value: number | null;
  window?: number | null;
}): Promise<AdminAlertSubscriptionDto> {
  const kind = await assertKind(args.kind, args);
  if (args.value === null) {
    if (!thresholdOf(kind, null)) throw new NotFoundError('ALERT_THRESHOLD_NOT_FOUND', { kind });
  } else {
    assertThreshold(kind, args.value, args.window ?? null);
  }

  const setting = await writeSetting(args, kind, {
    threshold: args.value,
    window: args.value === null ? null : (args.window ?? null),
  });
  return subscriptionOf(kind, setting);
}

// Close of a kind that only informs: what the actor saw of it until now is put away; a later event
// of the kind alerts again
export async function closeInformationalAlert(args: {
  actorId: UserId;
  actorRole: Role;
  kind: string;
}): Promise<AdminAlertSeenDto> {
  const kind = await assertKind(args.kind, args);
  if (!INFORMATIONAL_ALERT_KINDS.has(kind)) {
    throw new NotFoundError('ALERT_KIND_NOT_FOUND', { kind });
  }
  const at = new Date();
  await writeSeen(Number(args.actorId), kind, at);
  return { kind, seenUntil: at.toISOString() };
}

// the cases the actor put aside that still wait, the latest first; the rest go
export async function getAlertDismissals(
  actor: Actor,
): Promise<{ items: AdminAlertDismissalItemDto[] }> {
  const now = Date.now();
  const userId = Number(actor.actorId);
  const dismissals = await listDismissals(userId);

  const kept = await tx(
    async (db) => {
      await setUserContext(db, { userId: actor.actorId, role: actor.actorRole });
      const settings = await settingsOf(db, userId);
      const kinds = alertKindsOf(actor.actorRole, await rightsOf(db, actor));

      const fromRedis = await redisCasesOf(kinds, settings, now);
      const scopes = kinds.flatMap((kind) => {
        const aside = asideOf(dismissals, kind);
        if (!isCaseKind(kind) || !aside.length) return [];
        const { window, ready } = scopeOf(kind, settings.get(kind) ?? DEFAULT_SETTING, now);
        if (!ready) return [];
        return [{ kind, window: withRedisCases(kind, window, fromRedis), aside }];
      });

      const kept = new Set<string>();
      for (const [kind, { found }] of await countedCasesOf(db, scopes)) {
        for (const id of found) kept.add(dismissalFieldOf(kind, id));
      }
      return kept;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 },
  );

  await dropDismissals(userId, marksOver(dismissals, kept));

  return {
    items: dismissals
      .filter((dismissal) => kept.has(dismissalFieldOf(dismissal.kind, dismissal.id)))
      .sort((a, b) => b.dismissedAt.localeCompare(a.dismissedAt))
      .map((dismissal) => ({
        kind: dismissal.kind as AdminAlertKind,
        id: dismissal.id,
        dismissedAt: dismissal.dismissedAt,
      })),
  };
}

// puts one case of a kind aside for the actor, or takes it back; done already is no matter. Only
// a case the kind counts now is put aside
export async function setAlertDismissal(args: {
  actorId: UserId;
  actorRole: Role;
  kind: string;
  id: string;
  dismissed: boolean;
}): Promise<AdminAlertDismissalDto> {
  const kind = await assertCaseKind(args.kind, args);
  const userId = Number(args.actorId);

  if (!args.dismissed) {
    await takeCaseBack(userId, kind, args.id);
    return { kind, id: args.id, dismissed: false };
  }

  const now = Date.now();
  const waits = await tx(async (db) => {
    await setUserContext(db, { userId: args.actorId, role: args.actorRole });
    const settings = await settingsOf(db, userId);
    const { window, ready } = scopeOf(kind, settings.get(kind) ?? DEFAULT_SETTING, now);
    if (!ready) return false;
    const fromRedis = await redisCasesOf([kind], settings, now);
    const { found } = await countedCases(db, kind, withRedisCases(kind, window, fromRedis), [
      args.id,
    ]);
    return found.length > 0;
  });
  if (!waits) throw new NotFoundError('ALERT_ITEM_NOT_FOUND', { kind, id: args.id });

  await putCaseAside(userId, kind, args.id);
  return { kind, id: args.id, dismissed: true };
}
