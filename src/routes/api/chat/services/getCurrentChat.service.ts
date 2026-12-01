import { prisma } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import { InternalError, isAppError, NotFoundError } from '@utils/errors.js';

import {
  assertCurrentChatActor,
  currentChatOf,
  findOpenChat,
} from './helpers/currentChat.helper.js';

import type { CurrentChatDto, CurrentChatResponseDto } from 'types/dto/chats.dto.js';

// GET /api/chat/thread/current: the open chat of the customer with its newest messages. It only
// reads: a chat is made by POST (openCurrentChat.service.ts)
export async function getCurrentChatService(dto: CurrentChatDto): Promise<CurrentChatResponseDto> {
  assertCurrentChatActor(dto.actorRole);

  try {
    return await prisma.$transaction(async (tx) => {
      // set rls session context
      await setActorContext(tx, { actorId: dto.actorId, role: dto.actorRole });

      const thread = await findOpenChat(tx, dto);
      if (!thread) throw new NotFoundError('CHAT_THREAD_NOT_FOUND');

      return currentChatOf(tx, thread, dto);
    });
  } catch (err) {
    if (isAppError(err)) throw err;

    throw new InternalError({ reason: 'CHAT_CURRENT_GET_UNEXPECTED' }, err);
  }
}
