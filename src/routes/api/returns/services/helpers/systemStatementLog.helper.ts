import type { Prisma } from '@prisma/client';

import { returnLogIds, takeReturnSteps } from '@db/returnLog.helper.js';
import { writeSystemLog } from '@db/systemLog.helper.js';

// The line of the system log of a statement the system made by itself, in the transaction that made
// it, once its other steps there are done (its money paid or sent): the order, the statement and the
// lines of all the steps in the journal of the statements, which say the rest (the reason, the
// items, the order it cancelled)
export async function writeSystemStatementLog(
  db: Prisma.TransactionClient,
  orderId: number,
  returnId: number,
): Promise<void> {
  await writeSystemLog(db, {
    entityType: 'order',
    entityId: orderId,
    action: 'OTHER',
    event: 'return.system_create',
    changes: [
      { field: 'returnId', old: null, new: returnId },
      ...returnLogIds(await takeReturnSteps(db)),
    ],
  });
}
