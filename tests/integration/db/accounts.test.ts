import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { prisma } from '@db/client.js';

import { inRolledBackTx, type Actor, type DbSession } from '../../helpers/db.js';
import { changedRows } from '../../helpers/dbOrders.js';
import {
  closeSessions,
  createResetToken,
  createUser,
  createVerifyToken,
  uniqueEmail,
  uniqueTag,
  type TestUser,
} from '../../helpers/factories.js';

// the rows of users, user_tokens and account_log under each role. A user reads and changes the
// own profile, never the own role, email, verification or deletion; root changes any account
// and alone deletes one. A user keeps the own sessions; the links of the mails come from the
// system. A login line is written once and stays as it is

let owner: TestUser;
let other: TestUser;
let unverified: TestUser;
let admin: TestUser;
let root: TestUser;

beforeAll(async () => {
  owner = await createUser({ name: 'Owner' });
  other = await createUser({ name: 'Other' });
  unverified = await createUser({ isVerified: false });
  admin = await createUser({ role: 'ADMIN' });
  root = await createUser({ role: 'ROOT' });
});

afterAll(async () => {
  try {
    await closeSessions([owner.id, other.id, unverified.id, admin.id, root.id]);
  } finally {
    await prisma.$disconnect();
  }
});

const asUser = (user: TestUser): Actor => ({ role: 'USER', userId: user.id });
const asAdmin = (): Actor => ({ role: 'ADMIN', userId: admin.id });
const asRoot = (): Actor => ({ role: 'ROOT', userId: root.id });
const asGuest = (): Actor => ({ role: 'GUEST', guestId: randomUUID() });
// the system acts as an admin without an id: the oauth login, the password reset
const asSystem = (): Actor => ({ role: 'ADMIN' });

const usersSeen = async (db: DbSession, ids: number[]) =>
  (
    await db.rows<{ id: number }>(
      'select id from cartlify.users where id = any($1::int[]) order by id',
      ids,
    )
  ).map((row) => row.id);

const updateUser = (db: DbSession, set: string, userId: number, ...values: unknown[]) =>
  db.attempt(`update cartlify.users set ${set} where id = $1 returning id`, userId, ...values);

// without returning: a guest does not see the account it registers, a returned row has to pass
// the read policy too (the registration reads the id with currval)
const insertUser = (db: DbSession, columns: Record<string, unknown>) => {
  const names = Object.keys(columns);
  return db.attempt(
    `insert into cartlify.users (${names.map((name) => `"${name}"`).join(', ')})
     values (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
    ...Object.values(columns),
  );
};

const lastUserId = async (db: DbSession) =>
  (
    await db.rows<{ id: number }>(
      `select currval(pg_get_serial_sequence('cartlify.users', 'id'))::int as id`,
    )
  )[0]!.id;

// a new account the way the registration writes one, under the guest context
const registration = () => ({
  email: uniqueEmail('db-registered'),
  passwordHash: 'hash',
  role: 'USER',
  isVerified: false,
});

describe('users: reading', () => {
  it('shows a user only the own account', async () => {
    const seen = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return usersSeen(db, [owner.id, other.id]);
    });

    expect(seen).toEqual([owner.id]);
  });

  it.each([
    ['an admin', asAdmin],
    ['root', asRoot],
  ])('shows %s every account', async (_who, actor) => {
    const seen = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return usersSeen(db, [owner.id, other.id]);
    });

    expect(seen).toEqual([owner.id, other.id].sort((a, b) => a - b));
  });

  it('shows a guest no account', async () => {
    const seen = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      return usersSeen(db, [owner.id]);
    });

    expect(seen).toEqual([]);
  });
});

describe('users: a new account', () => {
  it('lets a guest register an unverified user', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      return insertUser(db, registration());
    });

    expect(outcome.ok).toBe(true);
  });

  it.each([
    ['a verified user', { isVerified: true }],
    ['an admin', { role: 'ADMIN' }],
    ['a root', { role: 'ROOT' }],
  ])('refuses a guest %s', async (_case, change) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      return insertUser(db, { ...registration(), ...change });
    });

    expect(outcome.ok).toBe(false);
  });

  it('lets the system create a verified user, the way an oauth login does', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return insertUser(db, {
        email: uniqueEmail('db-oauth'),
        role: 'USER',
        isVerified: true,
        authProvider: 'GOOGLE',
        providerSub: `google-${uniqueTag()}`,
      });
    });

    expect(outcome.ok).toBe(true);
  });

  it('lets root create an admin', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      return insertUser(db, { ...registration(), role: 'ADMIN', isVerified: true });
    });

    expect(outcome.ok).toBe(true);
  });

  it.each([
    ['root a root', asRoot, 'ROOT'],
    ['an admin an admin', asAdmin, 'ADMIN'],
  ])('refuses %s', async (_case, actor, role) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return insertUser(db, { ...registration(), role, isVerified: true });
    });

    expect(outcome.ok).toBe(false);
  });

  // the registration and the login write emails in small letters; the database keeps one account
  // per email whatever the letters, or a login by the email finds one of two
  it('keeps one account per email, whatever the letters', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const email = uniqueEmail('db-case');
      await db.as(asGuest());
      await insertUser(db, { ...registration(), email });
      return insertUser(db, { ...registration(), email: email.toUpperCase() });
    });

    expect(outcome.ok).toBe(false);
  });
});

describe('users: the email of an account', () => {
  const emailOf = async (db: DbSession, id: number) => {
    await db.as(asAdmin());
    const [row] = await db.rows<{ email: string }>(
      'select email from cartlify.users where id = $1',
      id,
    );
    return row!.email;
  };

  it('writes the email of a new account in small letters without spaces around', async () => {
    const email = uniqueEmail('db-mixed');

    const stored = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      await insertUser(db, { ...registration(), email: `  ${email.toUpperCase()} ` });
      return emailOf(db, await lastUserId(db));
    });

    expect(stored).toBe(email);
  });

  it('writes an email root changes in small letters', async () => {
    const email = uniqueEmail('db-changed');

    const stored = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      await updateUser(db, 'email = $2', other.id, email.toUpperCase());
      return emailOf(db, other.id);
    });

    expect(stored).toBe(email);
  });
});

describe('users: a user changes the own account', () => {
  it('lets a user change the own name, phone, locale and avatar', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return updateUser(
        db,
        `name = 'Anna', phone = '+380501234567', locale = 'uk',
         "avatarUrl" = 'https://res.cloudinary.com/demo/image/upload/v1/test/a.jpg',
         "publicId" = 'test/users/a'`,
        owner.id,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  it.each([
    ['make themselves an admin', `role = 'ADMIN'`],
    ['make themselves root', `role = 'ROOT'`],
    ['change the email', `email = 'someone.else@example.com'`],
    ['take the verification back', '"isVerified" = false'],
    ['mark the account deleted', '"deletedAt" = now()'],
  ])('does not let a user %s', async (_case, set) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return updateUser(db, set, owner.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('does not let an unverified local user verify the own email with a plain update', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(unverified));
      return updateUser(db, '"isVerified" = true', unverified.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  // a login with an oauth provider of the same email proves the email: the account becomes the
  // provider's, verified, and loses the password someone else may have set at the registration
  it('lets an unverified local account become the account of an oauth provider', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(unverified));
      return updateUser(
        db,
        `"authProvider" = 'GOOGLE', "providerSub" = $2, "isVerified" = true, "passwordHash" = null`,
        unverified.id,
        `google-${uniqueTag()}`,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  it('does not let a user change the account of another user', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return updateUser(db, `name = 'Taken'`, other.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  // the access token of a deleted account lives on for some minutes
  it('does not let a user change the own account once it is deleted', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      await updateUser(db, '"deletedAt" = now()', owner.id);
      await db.as(asUser(owner));
      return updateUser(db, `name = 'Back again'`, owner.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  // root took the role away; the access token the admin still holds says ADMIN for some minutes
  it('does not let an admin give back the own role that root took away', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      await updateUser(db, `role = 'USER'`, admin.id);
      await db.as(asAdmin());
      return updateUser(db, `role = 'ADMIN'`, admin.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });
});

describe('users: admin and root', () => {
  it.each([
    ['change another account', `name = 'Changed'`],
    ['make a user an admin', `role = 'ADMIN'`],
    ['mark an account deleted', '"deletedAt" = now()'],
  ])('does not let an admin %s', async (_case, set) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      return updateUser(db, set, owner.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('lets root make a user an admin and mark an account deleted', async () => {
    const { promoted, deleted } = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      return {
        promoted: await updateUser(db, `role = 'ADMIN'`, owner.id),
        deleted: await updateUser(db, '"deletedAt" = now()', other.id),
      };
    });

    expect(changedRows(promoted)).toBe(true);
    expect(changedRows(deleted)).toBe(true);
  });

  it('lets root alone delete the row of an account', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      await insertUser(db, registration());
      const id = await lastUserId(db);
      const removal = (actor: Actor) =>
        db
          .as(actor)
          .then(() => db.attempt('delete from cartlify.users where id = $1 returning id', id));

      return {
        byUser: await removal({ role: 'USER', userId: id }),
        byAdmin: await removal(asAdmin()),
        byRoot: await removal(asRoot()),
      };
    });

    expect(changedRows(outcome.byUser)).toBe(false);
    expect(changedRows(outcome.byAdmin)).toBe(false);
    expect(changedRows(outcome.byRoot)).toBe(true);
  });
});

describe('user tokens', () => {
  const tokensSeen = async (db: DbSession, userIds: number[]) =>
    (
      await db.rows<{ userId: number }>(
        'select distinct "userId" from cartlify.user_tokens where "userId" = any($1::int[]) order by 1',
        userIds,
      )
    ).map((row) => row.userId);

  // a session gets the id it keeps across its renewals, the way a login opens one
  const insertToken = (db: DbSession, userId: number, type: string, expiresIn = '1 day') =>
    db.attempt(
      `insert into cartlify.user_tokens ("userId", type, token, "expiresAt", "sessionId")
       values ($1, $2::cartlify."UserTokenType", $3, now() + $4::interval,
               case when $2 = 'REFRESH_TOKEN' then gen_random_uuid() end) returning id`,
      userId,
      type,
      `db-token-${uniqueTag()}`,
      expiresIn,
    );

  // a session the way a login opens one, under the context of the user
  const sessionOf = async (db: DbSession, user: TestUser) => {
    await db.as(asUser(user));
    const outcome = await insertToken(db, user.id, 'REFRESH_TOKEN');
    if (!outcome.ok) throw new Error(`a session was refused: ${outcome.message}`);
    return (outcome.rows[0] as { id: number }).id;
  };

  it('shows a user only the own tokens, an admin every one, a guest none', async () => {
    const seen = await inRolledBackTx(async (db) => {
      await sessionOf(db, owner);
      await sessionOf(db, other);
      const result: Record<string, number[]> = {};
      for (const [who, actor] of [
        ['owner', asUser(owner)],
        ['admin', asAdmin()],
        ['guest', asGuest()],
      ] as const) {
        await db.as(actor);
        result[who] = await tokensSeen(db, [owner.id, other.id]);
      }
      return result;
    });

    expect(seen).toEqual({
      owner: [owner.id],
      admin: [owner.id, other.id].sort((a, b) => a - b),
      guest: [],
    });
  });

  it('lets a user open a session of their own, not one for another user', async () => {
    const { own, foreign } = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return {
        own: await insertToken(db, owner.id, 'REFRESH_TOKEN'),
        foreign: await insertToken(db, other.id, 'REFRESH_TOKEN'),
      };
    });

    expect(changedRows(own)).toBe(true);
    expect(foreign.ok).toBe(false);
  });

  // the link of the reset mail comes from /password/forgot: the system writes it, never the user;
  // a link of one's own would reset the password without knowing it, with a stolen session
  it('does not let a user write a password reset link, also not for themselves', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return insertToken(db, owner.id, 'RESET_PASSWORD');
    });

    expect(outcome.ok).toBe(false);
  });

  // the system writes the reset links, the admin context without an id: a signed-in admin that
  // wrote one for an account would reset its password, the one of root as well
  it.each([
    ['admin', asAdmin],
    ['root', asRoot],
  ])(
    'does not let a signed-in %s write a password reset link for an account',
    async (_who, actor) => {
      const outcome = await inRolledBackTx(async (db) => {
        await db.as(actor());
        return insertToken(db, other.id, 'RESET_PASSWORD');
      });

      expect(outcome.ok).toBe(false);
    },
  );

  it('lets the system write a password reset link for an account', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return insertToken(db, other.id, 'RESET_PASSWORD');
    });

    expect(outcome.ok).toBe(true);
  });

  it('refuses a guest a token', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asGuest());
      return insertToken(db, owner.id, 'REFRESH_TOKEN');
    });

    expect(outcome.ok).toBe(false);
  });

  it('lets a user close an own session', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(
        'update cartlify.user_tokens set "usedAt" = now() where id = $1 returning id',
        id,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  // a session ends with the logout, the rotation or the reset of the password, and stays ended
  it('does not let a user open a closed session again', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      await db.rows(
        'update cartlify.user_tokens set "usedAt" = now() where id = $1 returning id',
        id,
      );
      return db.attempt(
        'update cartlify.user_tokens set "usedAt" = null where id = $1 returning id',
        id,
      );
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('does not let a user give a token to another user or touch the token of another user', async () => {
    const { moved, foreign, removal } = await inRolledBackTx(async (db) => {
      const own = await sessionOf(db, owner);
      const othersToken = await sessionOf(db, other);
      await db.as(asUser(owner));
      return {
        moved: await db.attempt(
          'update cartlify.user_tokens set "userId" = $2 where id = $1 returning id',
          own,
          other.id,
        ),
        foreign: await db.attempt(
          'update cartlify.user_tokens set "usedAt" = now() where id = $1 returning id',
          othersToken,
        ),
        removal: await db.attempt(
          'delete from cartlify.user_tokens where id = $1 returning id',
          othersToken,
        ),
      };
    });

    expect(changedRows(moved)).toBe(false);
    expect(changedRows(foreign)).toBe(false);
    expect(changedRows(removal)).toBe(false);
  });

  // a session row made into a reset link would be the link a user may not write
  it('does not let a user make an own session into another kind of link', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(
        `update cartlify.user_tokens set type = 'RESET_PASSWORD', token = $2 where id = $1 returning id`,
        id,
        `db-token-${uniqueTag()}`,
      );
    });

    expect(changedRows(outcome)).toBe(false);
  });

  // the login makes the row first and writes its hash and deadline next (a fixed deadline)
  it('lets a session of the user get its hash and deadline after it is made', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(
        `update cartlify.user_tokens set token = $2, "expiresAt" = now() + interval '30 days'
         where id = $1 returning id`,
        id,
        `db-token-${uniqueTag()}`,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  // an oauth login that takes over an unverified local account closes its verification links
  it('lets a user close an own verification link', async () => {
    await createVerifyToken(owner.id);

    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return db.attempt(
        `update cartlify.user_tokens set "usedAt" = now()
         where "userId" = $1 and type = 'VERIFY_EMAIL' and "usedAt" is null returning id`,
        owner.id,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  // anyone may ask /password/forgot for a link to any email; its owner sees it and must not
  // put a code of their own into it
  it.each([
    ['the code', 'token = $2', () => [`db-token-${uniqueTag()}`]],
    ['the deadline', `"expiresAt" = now() + interval '1 year'`, () => []],
  ])('does not let a user change %s of an own reset link', async (_case, set, values) => {
    await createResetToken(owner.id);

    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      const [link] = await db.rows<{ id: number }>(
        `select id from cartlify.user_tokens
         where "userId" = $1 and type = 'RESET_PASSWORD' and "usedAt" is null limit 1`,
        owner.id,
      );
      return db.attempt(
        `update cartlify.user_tokens set ${set} where id = $1 returning id`,
        link!.id,
        ...values(),
      );
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('lets the system use up a reset link, and nobody open it again', async () => {
    await createResetToken(other.id);

    const { used, reopened } = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      const [link] = await db.rows<{ id: number }>(
        `select id from cartlify.user_tokens
         where "userId" = $1 and type = 'RESET_PASSWORD' and "usedAt" is null limit 1`,
        other.id,
      );
      const used = await db.attempt(
        'update cartlify.user_tokens set "usedAt" = now() where id = $1 returning id',
        link!.id,
      );
      const reopened = await db.attempt(
        'update cartlify.user_tokens set "usedAt" = null where id = $1 returning id',
        link!.id,
      );
      return { used, reopened };
    });

    expect(changedRows(used)).toBe(true);
    expect(changedRows(reopened)).toBe(false);
  });

  // a session closed on purpose (a logout, a reset, a role change) is revoked at the moment it is
  // closed; one closed by its renewal is not, and that one coming back is a stolen token
  it('lets a user close an own session as revoked, both at the same moment', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(
        `update cartlify.user_tokens set "usedAt" = now(), "revokedAt" = now()
         where id = $1 returning id`,
        id,
      );
    });

    expect(changedRows(outcome)).toBe(true);
  });

  it.each([
    ['revoked and still open', `"revokedAt" = now()`],
    [
      'revoked at another moment than closed',
      `"usedAt" = now(), "revokedAt" = now() - interval '1 minute'`,
    ],
  ])('does not let a session be %s', async (_case, set) => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(`update cartlify.user_tokens set ${set} where id = $1 returning id`, id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  // a renewed token coming back is the sign of theft; revoked later, it would pass for a plain one
  it('does not let a session closed by its renewal be revoked later, nor a revoked one unrevoked', async () => {
    const { renewed, unrevoked } = await inRolledBackTx(async (db) => {
      const rotated = await sessionOf(db, owner);
      await db.rows('update cartlify.user_tokens set "usedAt" = now() where id = $1', rotated);
      const revoked = await sessionOf(db, owner);
      await db.rows(
        'update cartlify.user_tokens set "usedAt" = now(), "revokedAt" = now() where id = $1',
        revoked,
      );
      return {
        renewed: await db.attempt(
          'update cartlify.user_tokens set "revokedAt" = "usedAt" where id = $1 returning id',
          rotated,
        ),
        unrevoked: await db.attempt(
          'update cartlify.user_tokens set "revokedAt" = null where id = $1 returning id',
          revoked,
        ),
      };
    });

    expect(changedRows(renewed)).toBe(false);
    expect(changedRows(unrevoked)).toBe(false);
  });

  it.each([
    ['the session', `"sessionId" = gen_random_uuid()`],
    ['the browser', `"userAgent" = 'Another browser'`],
  ])('keeps %s of a token as it was made', async (_case, set) => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt(`update cartlify.user_tokens set ${set} where id = $1 returning id`, id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it('gives a session an id of its own and no other link one', async () => {
    const { sessionWithout, linkWith } = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return {
        sessionWithout: await db.attempt(
          `insert into cartlify.user_tokens ("userId", type, token, "expiresAt")
           values ($1, 'REFRESH_TOKEN', $2, now() + interval '1 day') returning id`,
          owner.id,
          `db-token-${uniqueTag()}`,
        ),
        linkWith: await db.attempt(
          `insert into cartlify.user_tokens ("userId", type, token, "expiresAt", "sessionId")
           values ($1, 'VERIFY_EMAIL', $2, now() + interval '1 day', gen_random_uuid())
           returning id`,
          owner.id,
          `db-token-${uniqueTag()}`,
        ),
      };
    });

    expect(sessionWithout.ok).toBe(false);
    expect(linkWith.ok).toBe(false);
  });

  it('lets a user delete an own token', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      const id = await sessionOf(db, owner);
      return db.attempt('delete from cartlify.user_tokens where id = $1 returning id', id);
    });

    expect(changedRows(outcome)).toBe(true);
  });

  it('keeps the password reset link of a user away from another user', async () => {
    await createResetToken(other.id);

    const seen = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return db.rows(
        `select id from cartlify.user_tokens where "userId" = $1 and type = 'RESET_PASSWORD'`,
        other.id,
      );
    });

    expect(seen).toEqual([]);
  });
});

// the tokens used or ended long ago are no use: a renewal adds a row each time. The periodic
// tasks of Railway run the cleanup as the system
describe('the cleanup of old tokens', () => {
  // a link of the owner, as the system writes it: closed some days ago, or ending in some days
  // (a minus is days ago); made 60 days ago
  const oldLink = async (db: DbSession, opts: { usedDaysAgo?: number; endsInDays: number }) => {
    const [row] = await db.rows<{ id: number }>(
      `insert into cartlify.user_tokens ("userId", type, token, "expiresAt", "usedAt", "createdAt")
       values ($1, 'RESET_PASSWORD', $2, now() + make_interval(days => $3::int),
               case when $4::int is null then null else now() - make_interval(days => $4::int) end,
               now() - interval '60 days')
       returning id`,
      owner.id,
      `db-token-${uniqueTag()}`,
      opts.endsInDays,
      opts.usedDaysAgo ?? null,
    );
    return row!.id;
  };

  const cleanup = (db: DbSession, keepDays: number) =>
    db.attempt('select cartlify.cleanup_user_tokens($1::int) as removed', keepDays);

  it('removes the tokens used or ended more days ago than it keeps, and nothing else', async () => {
    const { removed, kept, gone } = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      const old = [
        await oldLink(db, { usedDaysAgo: 31, endsInDays: 10 }),
        await oldLink(db, { endsInDays: -31 }),
      ];
      const recent = [
        await oldLink(db, { usedDaysAgo: 29, endsInDays: 10 }),
        await oldLink(db, { endsInDays: -29 }),
        await oldLink(db, { endsInDays: 10 }),
      ];

      const removed = await cleanup(db, 30);
      const left = async (ids: number[]) =>
        (
          await db.rows<{ id: number }>(
            'select id from cartlify.user_tokens where id = any($1::int[])',
            ids,
          )
        ).length;
      return { removed, kept: await left(recent), gone: await left(old) };
    });

    expect(removed.ok).toBe(true);
    expect(kept).toBe(3);
    expect(gone).toBe(0);
  });

  it.each([
    ['a signed-in admin', () => asAdmin()],
    ['root', () => asRoot()],
    ['a user', () => asUser(owner)],
  ])('is the work of the system, %s gets a refusal', async (_who, actor) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(actor());
      return cleanup(db, 30);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'USER_TOKENS_CLEANUP_FORBIDDEN' });
  });

  it('refuses to keep less than a day', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asSystem());
      return cleanup(db, 0);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'USER_TOKENS_CLEANUP_KEEP_DAYS_INVALID' });
  });
});

describe('login logs', () => {
  // the account writes the line of its own login, the way the app does (log_account_event)
  const loginOf = async (db: DbSession, user: TestUser) => {
    await db.as(asUser(user));
    const outcome = await db.attempt(
      `select 1 as done from cartlify.log_account_event($1::int, 'login.password', null, null, null)`,
      user.id,
    );
    if (!outcome.ok) throw new Error(`a login line was refused: ${outcome.message}`);
    const [line] = await db.rows<{ id: number }>(
      'select id from cartlify.account_log where "userId" = $1 order by id desc limit 1',
      user.id,
    );
    return line!.id;
  };

  it('shows a user only the own logins, an admin every one', async () => {
    const { own, foreign, asOwner, asAdminSeen } = await inRolledBackTx(async (db) => {
      const own = await loginOf(db, owner);
      const foreign = await loginOf(db, other);
      const ids = [own, foreign];
      const seen = async () =>
        (
          await db.rows<{ id: number }>(
            'select id from cartlify.account_log where id = any($1::int[]) order by id',
            ids,
          )
        ).map((row) => row.id);

      await db.as(asUser(owner));
      const asOwner = await seen();
      await db.as(asAdmin());
      return { own, foreign, asOwner, asAdminSeen: await seen() };
    });

    expect(asOwner).toEqual([own]);
    expect(asAdminSeen).toEqual([own, foreign]);
  });

  it('lets a user write the own login, not one of another user', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return db.attempt(
        `select 1 as done from cartlify.log_account_event($1::int, 'login.password', null, null, null)`,
        other.id,
      );
    });

    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringContaining('ACCOUNT_LOG_FORBIDDEN'),
    });
  });

  it.each([
    ['the user', (user: TestUser): Actor => asUser(user)],
    ['an admin', (): Actor => asAdmin()],
    ['root', (): Actor => asRoot()],
  ])('lets %s change or delete no login line', async (_who, actor) => {
    const { update, removal } = await inRolledBackTx(async (db) => {
      const id = await loginOf(db, owner);
      await db.as(actor(owner));
      return {
        update: await db.attempt(
          `update cartlify.account_log set "ipAddress" = '203.0.113.1' where id = $1 returning id`,
          id,
        ),
        removal: await db.attempt(
          'delete from cartlify.account_log where id = $1 returning id',
          id,
        ),
      };
    });

    expect(changedRows(update)).toBe(false);
    expect(changedRows(removal)).toBe(false);
  });
});

// decision 17 of the check of the logic: root blocks an account; the person never lets themselves in
// again, and no session of theirs opens
describe('users: a blocked account', () => {
  const blockOwner = async (db: DbSession) => {
    await db.as(asRoot());
    return updateUser(db, `"blockedAt" = now(), "blockReason" = 'chat_abuse'`, owner.id);
  };

  it('lets root block, and not the person unblock themselves', async () => {
    const { blocked, unblocked } = await inRolledBackTx(async (db) => {
      const blocked = await blockOwner(db);
      await db.as(asUser(owner));
      const unblocked = await updateUser(db, '"blockedAt" = null, "blockReason" = null', owner.id);
      return { blocked, unblocked };
    });

    expect(changedRows(blocked)).toBe(true);
    expect(unblocked).toMatchObject({ ok: false, message: 'USER_UPDATE_FORBIDDEN' });
  });

  it('does not let an admin block', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asAdmin());
      return updateUser(db, `"blockedAt" = now(), "blockReason" = 'chat_abuse'`, owner.id);
    });

    expect(changedRows(outcome)).toBe(false);
  });

  it.each([
    ['a reason not of the list', `"blockedAt" = now(), "blockReason" = 'rude'`],
    ['a block without a reason', '"blockedAt" = now()'],
    ['a note without a block', `"blockNote" = 'x'`],
  ])('refuses %s', async (_case, set) => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      return updateUser(db, set, owner.id);
    });

    expect(outcome).toMatchObject({ ok: false, code: '23514' });
  });

  it('opens no session of a blocked account', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await blockOwner(db);
      await db.as(asUser(owner));
      return db.attempt(
        `insert into cartlify.user_tokens ("userId", type, token, "expiresAt", "sessionId")
         values ($1, 'REFRESH_TOKEN', $2, now() + interval '1 day', gen_random_uuid()) returning id`,
        owner.id,
        `db-token-${uniqueTag()}`,
      );
    });

    expect(outcome).toMatchObject({ ok: false, message: 'ACCOUNT_BLOCKED' });
  });
});

// decision 16 of the check of the logic and its second check: the addresses of a change of the email
// live as long as their links, the address before a change is nobody else's while its link "this is
// not me" is open, and the hash of the address of a blocked account is written by root alone
describe('users: the addresses of a change of the email', () => {
  const HELD = 'select cartlify.email_held($1::text, $2::text, null) as held';

  // the owner asked for a change (the address waits) and had one before (the address before is
  // kept), each with its link, open or over
  const withAddresses = async (db: DbSession, links: { change: string; undo: string }) => {
    const pending = uniqueEmail('pending');
    const previous = uniqueEmail('previous');
    await db.as(asRoot());
    await updateUser(db, '"pendingEmail" = $2, "previousEmail" = $3', owner.id, pending, previous);
    await db.as(asSystem());
    for (const [type, expiresAt] of [
      ['EMAIL_CHANGE', links.change],
      ['EMAIL_CHANGE_UNDO', links.undo],
    ] as const) {
      await db.rows(
        `insert into cartlify.user_tokens ("userId", type, token, "createdAt", "expiresAt")
         values ($1, '${type}', $2, now() - interval '1 day', ${expiresAt})`,
        owner.id,
        `db-token-${uniqueTag()}`,
      );
    }
    return { pending, previous };
  };

  const addressesOf = async (db: DbSession) => {
    await db.as(asRoot());
    const [row] = await db.rows<{ pendingEmail: string | null; previousEmail: string | null }>(
      'select "pendingEmail", "previousEmail" from cartlify.users where id = $1',
      owner.id,
    );
    return row!;
  };

  const OPEN = `now() + interval '1 day'`;
  const OVER = `now() - interval '1 minute'`;

  it.each([
    ['both links are open: both addresses stay', OPEN, OPEN, true, true],
    ['the link of the new address is over: the address waiting goes', OVER, OPEN, false, true],
    ['the link "this is not me" is over: the address before goes', OPEN, OVER, true, false],
  ])(
    'cleans the addresses whose link is over (%s)',
    async (_case, change, undo, pendingKept, previousKept) => {
      const result = await inRolledBackTx(async (db) => {
        const made = await withAddresses(db, { change, undo });
        await db.as(asSystem());
        await db.rows('select cartlify.cleanup_previous_emails()');
        return { made, row: await addressesOf(db) };
      });

      expect(result.row).toEqual({
        pendingEmail: pendingKept ? result.made.pending : null,
        previousEmail: previousKept ? result.made.previous : null,
      });
    },
  );

  it('lets only the system run the cleanup', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      return db.attempt('select cartlify.cleanup_previous_emails()');
    });

    expect(outcome).toMatchObject({ ok: false, message: 'RETENTION_CLEANUP_FORBIDDEN' });
  });

  it('keeps the address before a change for its account while the link is open, and frees it after', async () => {
    const result = await inRolledBackTx(async (db) => {
      const open = await withAddresses(db, { change: OPEN, undo: OPEN });
      await db.as(asSystem());
      const [held] = await db.rows<{ held: boolean }>(HELD, open.previous, null);
      // the account itself is not kept from its own address
      const [own] = await db.rows<{ held: boolean }>(
        'select cartlify.email_held($1::text, null, $2::int) as held',
        open.previous,
        owner.id,
      );
      await db.rows(
        `update cartlify.user_tokens set "usedAt" = now()
         where "userId" = $1 and type = 'EMAIL_CHANGE_UNDO'`,
        owner.id,
      );
      const [after] = await db.rows<{ held: boolean }>(HELD, open.previous, null);
      return [held!.held, own!.held, after!.held];
    });

    expect(result).toEqual([true, false, false]);
  });

  it('tells nobody but the system whether an address is kept', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(other));
      return db.attempt(HELD, owner.email, null);
    });

    expect(outcome).toMatchObject({ ok: false, message: 'EMAIL_CHANGE_FORBIDDEN' });
  });

  it('lets nobody but root write the hash of the address of a blocked account', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asUser(owner));
      return updateUser(db, '"blockedEmailHash" = $2', owner.id, 'a'.repeat(64));
    });

    expect(outcome).toMatchObject({ ok: false, message: 'USER_UPDATE_FORBIDDEN' });
  });

  it('refuses a hash on an account that is not a blocked deleted one', async () => {
    const outcome = await inRolledBackTx(async (db) => {
      await db.as(asRoot());
      return updateUser(db, '"blockedEmailHash" = $2', owner.id, 'a'.repeat(64));
    });

    expect(outcome).toMatchObject({ ok: false, code: '23514' });
  });
});
