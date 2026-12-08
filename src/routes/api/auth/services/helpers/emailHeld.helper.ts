import type { Prisma } from '@prisma/client';

import { blockedEmailHashOf } from '@helpers/blockedEmail.js';

// Whether an address no account has now is still kept from a registration and from a change of an
// email (cartlify.email_held): the address before a change of another account while its link "this
// is not me" is open, or the mailbox of a blocked account, deleted or not. The system asks: the
// caller has set its context. exceptUserId is the account that asks
export async function isEmailHeld(
  db: Prisma.TransactionClient,
  email: string,
  exceptUserId: number | null = null,
): Promise<boolean> {
  const [row] = await db.$queryRaw<{ held: boolean }[]>`
    select cartlify.email_held(
      ${email}::text, ${blockedEmailHashOf(email)}::text, ${exceptUserId}::int
    ) as held
  `;
  return row?.held === true;
}
