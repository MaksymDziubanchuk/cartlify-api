import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';

import { ConflictError, InternalError, NotFoundError, isAppError } from '@utils/errors.js';
import { assertAdminActor } from '@helpers/roleGuard.js';
import { normalizeFindProductByIdInput } from './helpers/index.js';
import { waitingOrderIdsOf } from './helpers/waitingOrders.helper.js';

import type { DeleteProductByIdDto, DeleteProductByIdResponseDto } from 'types/dto/products.dto.js';

export async function deleteProductById(
  dto: DeleteProductByIdDto,
): Promise<DeleteProductByIdResponseDto> {
  // validate actor context for rls
  assertAdminActor(dto.actorId, dto.actorRole);

  const { productId } = normalizeFindProductByIdInput(dto);
  const { actorId, actorRole } = dto;

  try {
    const waitingOrderIds = await tx(async (tx) => {
      // set db session context for rls policies
      await setUserContext(tx, { userId: actorId, role: actorRole });

      // load product for 404 and idempotency check
      // two requests at once go one after the other: the second reads what the first wrote
      await tx.$queryRaw`select 1 from cartlify.products where id = ${productId} for update`;
      const before = await tx.product.findUnique({
        where: { id: productId },
        select: { id: true, deletedAt: true },
      });
      if (!before) throw new NotFoundError('PRODUCT_NOT_FOUND');

      // deny double delete
      if (before.deletedAt) throw new ConflictError('PRODUCT_ALREADY_DELETED');

      // soft delete product row
      const after = await tx.product.update({
        where: { id: productId },
        data: { deletedAt: new Date() },
        select: { id: true, deletedAt: true },
      });

      // store deletedAt change in audit log
      const afterIso = after.deletedAt ? after.deletedAt.toISOString() : null;

      // write admin audit log for product delete
      await writeAdminAuditLog(tx, {
        actorId,
        actorRole,
        entityType: 'product',
        entityId: after.id,
        action: 'PRODUCT_DELETE',
        event: 'product.delete',
        changes: [{ field: 'deletedAt', old: null, new: afterIso }],
      });

      return waitingOrderIdsOf(tx, { productId });
    });

    return { message: 'PRODUCT_DELETED', waitingOrderIds };
  } catch (err) {
    // preserve known app errors and map everything else to a generic 500
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'PRODUCTS_DELETE_BY_ID_UNEXPECTED' }, err);
  }
}
