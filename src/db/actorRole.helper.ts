import { tx } from '@db/client.js';
import { setAdminContext, setUserContext } from '@db/dbContext.service.js';

import type { Role } from 'types/user.js';

// the role an account has now, null for an account that is gone or deleted: an access token
// names the role it had at the login until it runs out, root may have changed it since
export async function readActorRole(userId: number): Promise<Role | null> {
  const user = await tx(async (tx) => {
    await setAdminContext(tx);

    return tx.user.findUnique({ where: { id: userId }, select: { role: true, deletedAt: true } });
  });

  return user && !user.deletedAt ? (user.role as Role) : null;
}

// Whether the access token of an admin or root still holds: the account has that role, is not
// deleted, and the session the token was issued for is open (a live refresh token of it: a logout of
// every device, a closed session, a stolen token, a role change and a reset of the second step by
// root close it). Read under the context the token names; anything but yes ends the token
export async function staffTokenHolds(args: {
  userId: number;
  role: 'ADMIN' | 'ROOT';
  sessionId: string;
}): Promise<boolean> {
  const found = await tx(async (tx) => {
    await setUserContext(tx, { userId: args.userId, role: args.role });

    return tx.user.findFirst({
      where: {
        id: args.userId,
        role: args.role,
        deletedAt: null,
        userTokens: {
          some: {
            type: 'REFRESH_TOKEN',
            sessionId: args.sessionId,
            usedAt: null,
            expiresAt: { gt: new Date() },
          },
        },
      },
      select: { id: true },
    });
  });

  return found !== null;
}
