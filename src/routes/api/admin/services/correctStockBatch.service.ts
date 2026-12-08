import { tx, getPgMessage } from '@db/client.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { setUserContext } from '@db/dbContext.service.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '@utils/errors.js';

import { listStockBatches } from './stockBatches.service.js';

import type { GetAdminStockBatchesResponseDto } from 'types/dto/admin.dto.js';
import type { UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';

type CorrectStockBatchArgs = {
  actorId: UserId;
  actorRole: Role;
  batchId: number;
  unitCost?: number | undefined;
  expiresAt?: string | null | undefined;
  note: string;
};

const BAD_REQUEST = new Set([
  'BATCH_UNIT_COST_INVALID',
  'STOCK_BATCH_NOTE_REQUIRED',
  'STOCK_TEXT_TOO_LONG',
  'STOCK_BATCH_CORRECTION_EMPTY',
]);

// what the database says of a correction as the answer of the app
function batchErrorOf(err: unknown): unknown {
  const code = String(getPgMessage(err) ?? '');
  if (code === 'STOCK_BATCH_NOT_FOUND') return new NotFoundError(code);
  if (code === 'STOCK_BATCH_COST_LOCKED') return new ConflictError(code);
  if (code === 'STOCK_BATCH_FORBIDDEN') return new ForbiddenError(code);
  if (BAD_REQUEST.has(code)) return new BadRequestError(code);
  return err;
}

// root corrects the cost of a unit or the last good day of a batch written wrong at its delivery: the
// database checks it and writes the line of the stock log (correct_product_batch), which keeps the old
// and the new values with the reason; the line of the admin log names the batch and that line, nothing
// is told twice. The answer is the batch as the list of the batches shows it
export async function correctStockBatch(
  args: CorrectStockBatchArgs,
): Promise<GetAdminStockBatchesResponseDto> {
  try {
    await tx(async (db) => {
      await setUserContext(db, { userId: args.actorId, role: args.actorRole });

      const before = await db.productBatch.findUnique({
        where: { id: args.batchId },
        select: { variantId: true },
      });

      // the id of the line of the stock log the database wrote
      const [line] = await db.$queryRaw<{ id: number }[]>`
        select cartlify.correct_product_batch(
          ${args.batchId}::int,
          ${args.unitCost ?? null}::numeric,
          ${args.expiresAt !== undefined}::boolean,
          ${args.expiresAt ?? null}::date,
          ${args.note}::text
        ) as id
      `;

      await writeAdminAuditLog(db, {
        actorId: args.actorId,
        actorRole: args.actorRole,
        entityType: 'variant',
        entityId: before!.variantId,
        action: 'STOCK_BATCH_CORRECT',
        event: 'stock.batch_correct',
        changes: [
          { field: 'batchId', old: null, new: args.batchId },
          { field: 'stockLogId', old: null, new: line!.id },
        ],
      });
    });
  } catch (err) {
    throw batchErrorOf(err);
  }

  return listStockBatches({
    actorId: args.actorId,
    actorRole: args.actorRole,
    batchId: args.batchId,
    sortBy: 'createdAt',
    sortOrder: 'desc',
    limit: 1,
  });
}
