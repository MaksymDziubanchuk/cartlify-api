import { Prisma } from '@prisma/client';
import { prisma } from '@db/client.js';
import { setAdminContext } from '@db/dbContext.service.js';
import type { AuditChange } from '@db/adminAudit.helper.js';
import type { AccountEvent, WrittenEvent } from '@config/journalEvents.js';
import type { UserId } from 'types/ids.js';

type Tx = Prisma.TransactionClient;

// A line of the account log (db/05, log_account_event): what happened to the access of an account,
// with the address and the browser of the request. The database takes the email and the role the
// account has now; the account itself, a guest in the steps of a login and the system may write
// it, nobody the line of another account
export async function insertAccountLog(
  tx: Tx,
  args: {
    userId: UserId | number;
    // what happened (src/config/journalEvents.ts)
    event: WrittenEvent<AccountEvent>;
    // what changed, for the lines of the second step of the login
    changes?: AuditChange[];
    ip?: string | null | undefined;
    userAgent?: string | null | undefined;
  },
): Promise<void> {
  const meta = args.changes?.length ? JSON.stringify(args.changes) : null;

  await tx.$executeRaw`
    select cartlify.log_account_event(
      ${args.userId}::int,
      ${args.event},
      ${meta}::jsonb,
      ${args.ip ?? null},
      ${args.userAgent ?? null}
    )
  `;
}

// A failed login, written apart from the transaction of the login, which is refused and rolls back:
// a wrong password or code of an account is a line of that account, a login on an email no account
// has counts on the line of its hour (log_failed_login_unknown), without the email
export async function writeFailedLogin(
  failed: { userId: number; event: 'login.failed_password' | 'two_factor.failed_code' } | 'unknown',
  request: { ip?: string | null | undefined; userAgent?: string | null | undefined },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // the system writes it: nobody is signed in, and the guest may have no id
    await setAdminContext(tx);

    if (failed === 'unknown') {
      await tx.$executeRaw`select cartlify.log_failed_login_unknown()`;
      return;
    }

    await insertAccountLog(tx, { userId: failed.userId, event: failed.event, ...request });
  });
}
