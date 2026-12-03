import { afterAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { asAdmin } from '../../helpers/db.js';

// The database counts and keeps time in UTC whatever the server is set to (db/01, 1a3): the columns
// hold times without a zone, and now(), date_trunc and a cast between timestamp and timestamptz
// take the zone of the session. The test container runs in UTC anyway, so the settings of the roles
// and of the database themselves are what is checked, as a server in another zone would apply them

afterAll(async () => {
  await prisma.$disconnect();
});

const settingsOf = async (role: string | null) =>
  (
    await asAdmin(
      (tx) =>
        tx.$queryRaw<{ setconfig: string[] }[]>`
        select s.setconfig
        from pg_db_role_setting as s
        left join pg_roles as r on r.oid = s.setrole
        where s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
          and (case when ${role}::text is null then s.setrole = 0 else r.rolname = ${role}::text end)
      `,
    )
  ).flatMap((row) => row.setconfig);

describe('the time zone of the database', () => {
  it.each(['cartlify_owner', 'cartlify_app', 'cartlify_readonly'])(
    'is UTC for the sessions of %s',
    async (role) => {
      expect(await settingsOf(role)).toContain('TimeZone=UTC');
    },
  );

  it('is UTC for the database itself', async () => {
    expect(await settingsOf(null)).toContain('TimeZone=UTC');
  });

  it('is UTC in a session of the app, and its now is the time the app writes', async () => {
    const [row] = await asAdmin(
      (tx) =>
        tx.$queryRaw<{ zone: string; local: Date; utc: Date }[]>`
        select current_setting('TimeZone') as zone, now()::timestamp(3) as local,
               (now() at time zone 'UTC')::timestamp(3) as utc
      `,
    );

    expect(row!.zone).toBe('UTC');
    expect(row!.local).toEqual(row!.utc);
    expect(Math.abs(row!.utc.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
