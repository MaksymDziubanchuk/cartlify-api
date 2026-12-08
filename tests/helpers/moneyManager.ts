import { setUserContext } from '@db/dbContext.service.js';

import { Prisma } from '@prisma/client';

import { asAdmin, testTx, type DbSession } from './db.js';
import { createUser } from './factories.js';

// root allows an admin to handle the money the way the database lets it be done, by its function
// (the route of root does the same, and a test of another route that needs an admin with the right
// does not depend on that route). The right is a column no statement changes
export async function giveMoneyRight(rootId: number, adminId: number): Promise<void> {
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: rootId, role: 'ROOT' });
    await tx.$executeRaw`select cartlify.money_set_manager(${adminId}::int, true)`;
  });
}

// root takes the right away, the way the database lets it be done
export async function takeMoneyRight(rootId: number, adminId: number): Promise<void> {
  await testTx(async (tx) => {
    await setUserContext(tx, { userId: rootId, role: 'ROOT' });
    await tx.$executeRaw`select cartlify.money_set_manager(${adminId}::int, false)`;
  });
}

// the right as the column keeps it
export const moneyRightOf = (userId: number) =>
  asAdmin(async (tx) => {
    const row = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { canManageMoney: true },
    });
    return row.canManageMoney;
  });

// the lines of the admin log about the right of the money of one account, in the order written
export const moneyManagerLinesOf = (userId: number) =>
  asAdmin(async (tx) =>
    tx.adminAuditLog.findMany({
      where: { entityType: 'user', entityId: userId, action: 'MONEY_MANAGER_CHANGE' },
      orderBy: { id: 'asc' },
      select: {
        actorId: true,
        actorRole: true,
        entityType: true,
        entityId: true,
        action: true,
        event: true,
        meta: true,
      },
    }),
  );

// the root of the tests that allows an admin the money for a step of setup that needs the right (the
// money of a statement given back ahead of its goods: decision 21 of the check of the logic), made once
let granter: Promise<number> | null = null;
const granterId = () => (granter ??= createUser({ role: 'ROOT' }).then((user) => user.id));

const GRANT = Prisma.sql`select cartlify.money_set_manager(u.id, true)
  from cartlify.users as u
  where u.role = 'ADMIN'::cartlify."Role" and u."deletedAt" is null and u.id = `;

// in the transaction of the step: root allows the admin the money, then the context is the admin's
// again. An account that is no live admin (a root) is left as it is
export async function allowMoneyIn(tx: Prisma.TransactionClient, adminId: number): Promise<void> {
  const rootId = await granterId();
  await setUserContext(tx, { userId: rootId, role: 'ROOT' });
  await tx.$executeRaw`${GRANT}${adminId}::int`;
  await setUserContext(tx, { userId: adminId, role: 'ADMIN' });
}

// the same for one step alone: the right is given for the work and taken back after it, in the same
// transaction, so an admin of the test who had no right has none after (a check "an admin without the
// right is refused" of the same admin stays true)
export async function withMoneyIn<T>(
  tx: Prisma.TransactionClient,
  adminId: number,
  work: () => Promise<T>,
): Promise<T> {
  const [had] = await tx.$queryRaw<{ money: boolean }[]>`
    select "canManageMoney" as money from cartlify.users where id = ${adminId}`;
  if (had?.money !== false) return work();

  await allowMoneyIn(tx, adminId);
  const done = await work();
  await setUserContext(tx, { userId: await granterId(), role: 'ROOT' });
  await tx.$executeRaw`select cartlify.money_set_manager(${adminId}::int, false)`;
  await setUserContext(tx, { userId: adminId, role: 'ADMIN' });
  return done;
}

// the same in a session of a database test
export async function allowMoneyInSession(db: DbSession, adminId: number): Promise<void> {
  const rootId = await granterId();
  await db.as({ role: 'ROOT', userId: rootId });
  await db.rows(
    `select cartlify.money_set_manager(u.id, true) from cartlify.users as u
     where u.role = 'ADMIN'::cartlify."Role" and u."deletedAt" is null and u.id = $1`,
    adminId,
  );
  await db.as({ role: 'ADMIN', userId: adminId });
}
