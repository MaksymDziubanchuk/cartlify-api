import { tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import { closeAllSessions } from '@routes/api/auth/services/helpers/tokenRotation.helper.js';
import { chatWsConnectionManager } from '@routes/api/chat/ws/chatWs.connectionManager.js';

import {
  BadRequestError,
  ConflictError,
  InternalError,
  NotFoundError,
  isAppError,
} from '@utils/errors.js';

import type { DeleteAdminDto, DeleteAdminResponseDto } from 'types/dto/root.dto.js';

export async function removeAdmin(dto: DeleteAdminDto): Promise<DeleteAdminResponseDto> {
  // normalize ids
  const adminId = typeof dto.adminId === 'string' ? Number(dto.adminId) : dto.adminId;

  if (!Number.isInteger(adminId) || adminId <= 0) {
    throw new BadRequestError('USER_ID_INVALID');
  }

  try {
    await tx(async (tx) => {
      // set db session context for rls policies
      await setUserContext(tx, {
        userId: dto.actorId,
        role: dto.actorRole,
      });

      // load target for 404 and role guard
      const before = await tx.user.findUnique({
        where: { id: adminId },
        select: { id: true, role: true },
      });

      if (!before) throw new NotFoundError('USER_NOT_FOUND');

      // demote only admins
      if (before.role === 'USER') {
        throw new ConflictError('USER_NOT_ADMIN');
      }

      // never demote root
      if (before.role === 'ROOT') {
        throw new ConflictError('ROOT_CANNOT_BE_DEMOTED');
      }

      // apply role change
      await tx.user.update({
        where: { id: adminId },
        data: { role: 'USER' },
        select: { id: true, role: true },
      });

      // a session holds the role it was opened with: the admin rights end with the sessions
      await closeAllSessions(tx, { userId: adminId, at: new Date() });

      // write admin audit log for role change
      await writeAdminAuditLog(tx, {
        actorId: dto.actorId,
        actorRole: dto.actorRole,
        entityType: 'user',
        entityId: before.id,
        action: 'USER_ROLE_CHANGE',
        event: 'user.role_revoke',
        changes: [{ field: 'role', old: before.role, new: 'USER' }],
      });
    });

    // after the commit: the chat socket of the admin hears no chat of a customer from now on (a
    // socket closed before the commit could connect again while the session still held)
    chatWsConnectionManager.closeActor(adminId, 'ROLE_CHANGED');

    return { message: 'admin removed' };
  } catch (err) {
    if (isAppError(err)) throw err;
    throw new InternalError({ reason: 'ROOT_ADMINS_DELETE_UNEXPECTED' }, err);
  }
}
