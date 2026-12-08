import { Prisma } from '@prisma/client';
import type { AuthProvider, Role } from '@prisma/client';
import { ConflictError, InternalError, ForbiddenError } from '@utils/errors.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';
import { cutProfileText } from '@helpers/profileText.js';

import { isEmailHeld } from './emailHeld.helper.js';

type Tx = Prisma.TransactionClient;

// the provider of an account made by a login elsewhere
export type OAuthProvider = Exclude<AuthProvider, 'LOCAL'>;

export interface OAuthUserRow {
  id: number;
  email: string;
  role: Role;
  isVerified: boolean;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  avatarUrl: string | null;
  locale: string | null;
  phone: string | null;
  canManageNewsletters: boolean;
  canManageMoney: boolean;
  deletedAt: Date | null;
  authProvider: AuthProvider;
  providerSub: string | null;
}

export interface UpsertOAuthUserArgs {
  email: string;
  authProvider: OAuthProvider;
  providerSub: string;
  emailVerified: boolean;
  name: string | null;
  locale: string | null;

  userNotFoundAfterConflictMsg: string;
  providerSubMismatchMsg: string;
}

// the columns of OAuthUserRow
const OAUTH_USER_COLUMNS = Prisma.sql`
  id, email, role, "isVerified", "createdAt", "updatedAt", name, "avatarUrl", locale, phone,
  "canManageNewsletters", "canManageMoney", "deletedAt", "authProvider", "providerSub"
`;

// created: this login made the account, the one that may take the picture of the provider
// (providerAvatar.helper.ts); the picture is never written here, nor on a later login
export async function upsertOAuthUserByEmail(
  tx: Tx,
  args: UpsertOAuthUserArgs,
): Promise<OAuthUserRow & { created: boolean }> {
  const { email, authProvider, providerSub, emailVerified, userNotFoundAfterConflictMsg } = args;

  // a name or locale from the provider is cut to the profile limit, the login must go through
  const name = cutProfileText(args.name);
  const locale = cutProfileText(args.locale);

  await setAdminContext(tx);

  // the provider id is the account at the provider, its email can change there: a returning
  // user is found by it and keeps the email we have (the row policies let only root change
  // an email, taking the new address would need a system function of its own)
  const known = await tx.$queryRaw<OAuthUserRow[]>`
    select ${OAUTH_USER_COLUMNS}
    from cartlify.users
    where "authProvider" = ${authProvider}::cartlify."AuthProvider"
      and "providerSub" = ${providerSub}
    limit 1
  `;

  // track current user row
  let u = known[0];

  // a provider account we have not seen: create the user, or find it by email below
  if (!u) {
    // an address kept for someone makes no new account (the one before a change of the email of
    // another account, the mailbox of a blocked account)
    if (await isEmailHeld(tx, email)) throw new ConflictError('EMAIL_ALREADY_IN_USE');

    const inserted = await tx.$queryRaw<OAuthUserRow[]>`
      insert into cartlify.users (
        email,
        role,
        "isVerified",
        name,
        locale,
        "authProvider",
        "providerSub",
        "passwordHash"
      )
      values (
        ${email},
        'USER'::cartlify."Role",
        ${emailVerified},
        ${name},
        ${locale},
        ${authProvider}::cartlify."AuthProvider",
        ${providerSub},
        null
      )
      on conflict (email) do nothing
      returning ${OAUTH_USER_COLUMNS}
    `;

    u = inserted[0];
  }

  const created = !known[0] && u !== undefined;

  if (!u) {
    const rows = await tx.$queryRaw<OAuthUserRow[]>`
      select ${OAUTH_USER_COLUMNS}
      from cartlify.users
      where email = ${email}
      limit 1
    `;

    // fallback user snapshot
    u = rows[0];

    // fallback select on conflict
    if (!u) throw new InternalError({ reason: userNotFoundAfterConflictMsg });

    // allow oauth takeover
    const canAdoptUnverifiedLocal =
      u.authProvider === 'LOCAL' && !u.isVerified && emailVerified === true;

    // provider mismatch on existing account
    if (u.authProvider !== authProvider) {
      if (!canAdoptUnverifiedLocal) {
        throw new ForbiddenError('AUTH_PROVIDER_MISMATCH', {
          authProvider: u.authProvider,
        });
      }

      // set user db context
      await setUserContext(tx, { userId: u.id, role: u.role });

      // convert unverified local to oauth
      const updated = await tx.$queryRaw<OAuthUserRow[]>`
        update cartlify.users
        set
          "authProvider" = ${authProvider}::cartlify."AuthProvider",
          "providerSub"  = ${providerSub},
          "isVerified"   = true,
          "passwordHash" = null,
          "updatedAt"    = (now() at time zone 'UTC')
        where id = ${u.id}::int
        returning ${OAUTH_USER_COLUMNS}
      `;

      const uu = updated[0];
      if (!uu) throw new InternalError({ reason: 'USER_TAKEOVER_FAILED' });

      // the links of the mails end: the email is proved, and the account has no password now, a
      // link of a reset would give it one
      await tx.$executeRaw`
        update cartlify.user_tokens
        set "usedAt" = (now() at time zone 'UTC')
        where "userId" = ${uu.id}::int
          and type in (
            'VERIFY_EMAIL'::cartlify."UserTokenType",
            'RESET_PASSWORD'::cartlify."UserTokenType"
          )
          and "usedAt" is null
      `;

      // use converted row
      u = uu;
    }

    // prevent sub takeover
    if (u.authProvider === authProvider && u.providerSub && u.providerSub !== providerSub) {
      throw new ForbiddenError('PROVIDER_SUB_MISMATCH');
    }
  }

  // set user db context
  await setUserContext(tx, { userId: u.id, role: u.role });

  // fill missing profile fields
  const updated = await tx.$queryRaw<OAuthUserRow[]>`
    update cartlify.users
    set
      "providerSub" = coalesce("providerSub", ${providerSub}),
      name          = coalesce(name, ${name}),
      locale        = coalesce(locale, ${locale}),
      "updatedAt"   = (now() at time zone 'UTC')
    where id = ${u.id}::int
    returning ${OAUTH_USER_COLUMNS}
  `;

  // refresh returned fields
  u = updated[0] ?? u;

  return { ...u, created };
}
