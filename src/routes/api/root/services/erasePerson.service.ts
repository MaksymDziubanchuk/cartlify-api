import { getPgMessage, tx } from '@db/client.js';
import { setUserContext } from '@db/dbContext.service.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  isAppError,
} from '@utils/errors.js';

import type { PersonErasureDto, PersonErasureResponseDto } from 'types/dto/root.dto.js';

// the refusals of erase_person_data (db/05) as the answers of the route
const REFUSALS: Record<string, () => Error> = {
  PERSON_ERASE_FORBIDDEN: () => new ForbiddenError('PERSON_ERASE_FORBIDDEN'),
  PERSON_ERASE_KEY_INVALID: () => new BadRequestError('PERSON_ERASE_KEY_INVALID'),
  PERSON_HAS_ACCOUNT: () => new ConflictError('PERSON_HAS_ACCOUNT'),
  RETURN_NOT_FOUND: () => new NotFoundError('RETURN_NOT_FOUND'),
  CHAT_NOT_FOUND: () => new NotFoundError('CHAT_NOT_FOUND'),
};

type Erased = {
  erased_returns: number;
  open_returns: number;
  removed_chats: number;
  removed_favorites: number;
  kept_chats: number;
};

// Root erases, on the word of a person without an account (a guest, a person whose account is
// deleted, a person who wrote the public form from an address of no account), what the shop keeps
// of them before the terms of the privacy policy end: the database makes the closed statements of
// return found anonymous the way the cleanup of the terms does, and removes the chats and the
// favorites of the guest, but a chat handed over to a statement still open (erase_person_data, db/05). What the law keeps stays: the lines of the money
// journal and the tax documents. The line of the admin log is written in the same transaction and
// names the key by its kind, the number of a statement or the id of a chat, never the email: it says
// how much went. No mail goes to the person (the shop answers the request the way it came)
export async function erasePerson(dto: PersonErasureDto): Promise<PersonErasureResponseDto> {
  const keys = [dto.email, dto.returnId, dto.chatId].filter((key) => key !== undefined);
  if (keys.length !== 1) throw new BadRequestError('PERSON_ERASE_KEY_INVALID');
  const key =
    dto.email !== undefined ? 'email' : dto.returnId !== undefined ? 'returnId' : 'chatId';

  try {
    return await tx(async (db) => {
      await setUserContext(db, { userId: dto.actorId, role: dto.actorRole });

      const [row] = await db.$queryRaw<Erased[]>`
        select erased_returns, open_returns, removed_chats, removed_favorites, kept_chats
        from cartlify.erase_person_data(
          ${dto.email ?? null}::text, ${dto.returnId ?? null}::int, ${dto.chatId ?? null}::uuid
        )
      `;
      if (!row) throw new InternalError({ reason: 'PERSON_ERASE_NO_ANSWER' });

      const erased: PersonErasureResponseDto = {
        returns: row.erased_returns,
        openReturns: row.open_returns,
        chats: row.removed_chats,
        favorites: row.removed_favorites,
        openChats: row.kept_chats,
      };

      await writeAdminAuditLog(db, {
        actorId: dto.actorId,
        actorRole: dto.actorRole,
        entityType: 'other',
        entityId: null,
        action: 'OTHER',
        event: 'person.erase',
        changes: [
          { field: 'key', old: null, new: key },
          ...(dto.returnId !== undefined
            ? [{ field: 'returnId', old: null, new: dto.returnId }]
            : []),
          ...(dto.chatId !== undefined ? [{ field: 'chatId', old: null, new: dto.chatId }] : []),
          { field: 'returns', old: null, new: erased.returns },
          { field: 'openReturns', old: null, new: erased.openReturns },
          { field: 'chats', old: null, new: erased.chats },
          { field: 'favorites', old: null, new: erased.favorites },
          { field: 'openChats', old: null, new: erased.openChats },
        ],
      });

      return erased;
    });
  } catch (err) {
    const refusal = REFUSALS[getPgMessage(err) ?? ''];
    if (refusal) throw refusal();
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'ROOT_PERSON_ERASE_UNEXPECTED' }, err);
  }
}
