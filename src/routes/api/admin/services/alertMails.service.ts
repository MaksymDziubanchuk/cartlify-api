import type { FastifyBaseLogger } from 'fastify';

import env from '@config/env.js';
import { shopSettings } from '@config/shopSettings.js';
import { tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { failureOf } from '@helpers/failureOf.js';
import { mailLocaleOf } from '@helpers/locale.js';
import { webPageUrl } from '@helpers/webOrigin.js';
import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { buildAlertMailTemplate } from '@services/email/templates/admin/alertMail.template.js';

import { DEFAULT_DIGEST_HOURS, getAdminAlerts } from './alerts.service.js';

import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

type Log = Pick<FastifyBaseLogger, 'error'>;

type MailRow = { kind: string; mail: string; mailedCount: number; mailedAt: Date | null };

// a kind of mails at once mails at most once in this time: its first mail goes at once, the next one
// tells what came since (decision 5 of the final check)
export const NOW_MAIL_GAP_MS = 3_600_000;

// The mails of the alerts (decision 20 of the check of the logic), a run of the worker of the money
// (every minute; `now` is the time of the run). For each admin and root with a kind they get mails
// of, the alerts of those kinds are counted as the person sees them (GET /api/admin/alerts, their
// rights and thresholds): a kind whose count grew since its last mail has new cases. The kinds of
// `now` go in one mail at once, the kinds of `digest` in one mail at most once in the hours of the
// person, grouped by kind. A kind of `now` mails at most once in NOW_MAIL_GAP_MS: its new cases wait
// for the hour after its last mail, and the mail tells how many came since. A mail that went writes
// the counts it told (and, for a kind of `now`, its time); a count that fell is written down too, so
// the cases that come later are new again. A mail that fails writes nothing: the next run tries
// again. The answer is how many mails went
export async function followAlertMails(log: Log, now = new Date()): Promise<number> {
  const people = await tx(async (db) => {
    await setAdminContext(db);
    return db.$queryRaw<{ user_id: number; role: Role }[]>`
      select user_id, role from cartlify.alert_mail_people()`;
  });

  let sent = 0;
  for (const person of people) {
    try {
      sent += await mailPerson(person.user_id, person.role, now, log);
    } catch (err) {
      log.error(
        { ...failureOf(err), userId: person.user_id },
        'the alert mails of a person failed',
      );
    }
  }
  return sent;
}

async function mailPerson(userId: number, role: Role, now: Date, log: Log): Promise<number> {
  const actor = { actorId: userId as UserId, actorRole: role };

  const { rows, person } = await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role });
    const rows: MailRow[] = await db.adminAlertSetting.findMany({
      where: { userId, mail: { not: 'none' } },
      select: { kind: true, mail: true, mailedCount: true, mailedAt: true },
    });
    const person = await db.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        locale: true,
        alertDigestHours: true,
        alertDigestAt: true,
      },
    });
    return { rows, person };
  });
  if (!rows.length || !person) return 0;

  // the counts as the person sees them now; a kind no longer theirs counts nothing
  const { alerts } = await getAdminAlerts(actor, { kinds: rows.map((row) => row.kind) });
  const countOf = new Map(alerts.map((alert) => [alert.kind as string, alert.count]));
  const count = (kind: string) => countOf.get(kind) ?? 0;
  // a kind whose state is not known now (Redis does not answer) tells nothing and keeps its count
  const known = (kind: string) => countOf.get(kind) !== null;
  // a kind of `now` mailed less than an hour ago waits
  const rested = (row: MailRow) =>
    row.mail !== 'now' ||
    row.mailedAt === null ||
    row.mailedAt.getTime() + NOW_MAIL_GAP_MS <= now.getTime();
  const fresh = (mode: 'now' | 'digest') =>
    rows.filter(
      (row) =>
        row.mail === mode && known(row.kind) && count(row.kind) > row.mailedCount && rested(row),
    );

  const hours = person.alertDigestHours ?? DEFAULT_DIGEST_HOURS;
  const digestDue =
    !person.alertDigestAt || person.alertDigestAt.getTime() + hours * 3_600_000 <= now.getTime();

  const mailed = new Set<string>();
  const mailedNow = new Set<string>();
  let digestSent = false;
  let sent = 0;
  for (const mode of ['now', 'digest'] as const) {
    const kinds = mode === 'digest' && !digestDue ? [] : fresh(mode);
    if (!kinds.length) continue;
    const mail = buildAlertMailTemplate({
      mode,
      kinds: kinds.map((row) => ({
        kind: row.kind,
        count: count(row.kind),
        ...(mode === 'now' ? { fresh: count(row.kind) - row.mailedCount } : {}),
      })),
      alertsUrl: webPageUrl(env.WEB_PAGE_ADMIN_ALERTS),
      userName: person.name ?? '',
      appName: shopSettings().shopName,
      logoUrl: shopSettings().logoUrl,
      locale: mailLocaleOf(person.locale),
    });
    try {
      await sendEmail({
        mail: 'alertMail',
        to: person.email,
        ...mail,
      });
    } catch (err) {
      log.error({ ...failureOf(err), userId, mode }, 'an alert mail was not sent');
      continue;
    }
    for (const row of kinds) mailed.add(row.kind);
    if (mode === 'now') for (const row of kinds) mailedNow.add(row.kind);
    if (mode === 'digest') digestSent = true;
    sent += 1;
  }

  // the counts told, and the ones that fell
  const writes = rows.filter(
    (row) => mailed.has(row.kind) || (known(row.kind) && count(row.kind) < row.mailedCount),
  );
  if (!writes.length && !digestSent) return sent;
  await tx(async (db) => {
    await setUserContext(db, { userId: actor.actorId, role });
    for (const row of writes) {
      // the time of a mail at once that went; a count that fell keeps the time of the last mail
      const at = mailedNow.has(row.kind) ? now.toISOString() : null;
      await db.$executeRaw`
        update cartlify.admin_alert_settings set "mailedCount" = ${count(row.kind)}::int,
          "mailedAt" = coalesce((${at}::timestamptz at time zone 'UTC'), "mailedAt")
        where "userId" = ${userId} and kind = ${row.kind}`;
    }
    if (digestSent) {
      await db.$executeRaw`
        update cartlify.users set "alertDigestAt" = (${now.toISOString()}::timestamptz at time zone 'UTC')
        where id = ${userId}`;
    }
  });
  return sent;
}
