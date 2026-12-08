import { ChatMessageSenderType, Prisma } from '@prisma/client';

import { isRetryableTxError, tx } from '@db/client.js';
import { setActorContext } from '@db/dbContext.service.js';
import {
    BadRequestError,
    ConflictError,
    ForbiddenError,
    InternalError,
    isAppError,
    NotFoundError,
    ResourceBusyError,
} from '@utils/errors.js';

import type {
    MarkChatThreadReadDto,
    MarkChatThreadReadResponseDto,
} from 'types/dto/chats.dto.js';

interface LockedChatThreadDto {
    id: string;
    userId: number | null;
    guestId: string | null;
    type: 'bot' | 'admin';
    status: 'open' | 'closed';
}

// normalize user id
function toUserId(actorId: string | number): number {
    const id = typeof actorId === 'number' ? actorId : Number(actorId);

    if (!Number.isInteger(id) || id <= 0) {
        throw new BadRequestError('USER_ID_INVALID');
    }

    return id;
}

// The reader read the chat up to the last message the page showed (upToMessageId, a message of the
// chat): the messages for the reader up to it become read, a message that came after it stays
// unread, from the oldest such message. A read is no answer: the chat waits for an admin until one
// answers it (sendChatMessage takes adminRequestedAt away)
export async function markChatThreadReadService({
    actorId,
    actorRole,
    threadId,
    upToMessageId,
}: MarkChatThreadReadDto): Promise<MarkChatThreadReadResponseDto> {
    try {
        return await tx(
            async (db) => {
                // prepare transaction context
                await setActorContext(db, {
                    actorId,
                    role: actorRole,
                });

                await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

                // lock target thread
                const lockedThreads = await db.$queryRaw<LockedChatThreadDto[]>`
                    SELECT id, "userId", "guestId", type, status
                    FROM cartlify.chat_threads
                    WHERE id = ${threadId}::uuid
                    FOR UPDATE
                `;

                const lockedThread = lockedThreads[0];

                if (!lockedThread) {
                    throw new NotFoundError('CHAT_THREAD_NOT_FOUND');
                }

                if (lockedThread.status === 'closed') {
                    throw new ConflictError('CHAT_THREAD_CLOSED');
                }

                let senderTypesToRead: ChatMessageSenderType[];
                let shouldClearAdminUnreadState = false;

                // admin reads customer messages
                if (actorRole === 'ADMIN' || actorRole === 'ROOT') {
                    if (lockedThread.type !== 'admin') {
                        throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
                    }

                    senderTypesToRead = [
                        ChatMessageSenderType.user,
                        ChatMessageSenderType.guest,
                    ];

                    shouldClearAdminUnreadState = true;
                }

                // user reads the messages of the bot, of the admins and of the server in own thread
                else if (actorRole === 'USER') {
                    if (lockedThread.userId !== toUserId(actorId)) {
                        throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
                    }

                    senderTypesToRead = [
                        ChatMessageSenderType.bot,
                        ChatMessageSenderType.admin,
                        ChatMessageSenderType.system,
                    ];
                }

                // guest reads only bot messages in own bot thread
                else if (actorRole === 'GUEST') {
                    if (lockedThread.guestId !== String(actorId)) {
                        throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
                    }

                    if (lockedThread.type !== 'bot') {
                        throw new ForbiddenError('CHAT_GUEST_ADMIN_FORBIDDEN');
                    }

                    senderTypesToRead = [ChatMessageSenderType.bot];
                }

                // block unknown roles
                else {
                    throw new ForbiddenError('CHAT_MARK_READ_FORBIDDEN');
                }

                // the last message shown is a message of this chat; a page that showed none reads
                // none
                if (upToMessageId !== null) {
                    const shown = await db.chatMessage.findFirst({
                        where: { id: upToMessageId, threadId },
                        select: { id: true },
                    });
                    if (!shown) {
                        throw new NotFoundError('CHAT_MESSAGE_NOT_FOUND', { upToMessageId });
                    }
                }

                // mark the incoming messages shown as read
                await db.chatMessage.updateMany({
                    where: {
                        threadId,
                        senderType: {
                            in: senderTypesToRead,
                        },
                        isRead: false,
                        id: { lte: upToMessageId ?? 0 },
                    },
                    data: {
                        isRead: true,
                    },
                });

                // what came after the message shown stays unread for the admins; the chat stays in
                // the waiting queue until an admin answers
                if (shouldClearAdminUnreadState) {
                    const left = await db.chatMessage.findMany({
                        where: { threadId, senderType: { in: senderTypesToRead }, isRead: false },
                        orderBy: { id: 'asc' },
                        select: { createdAt: true },
                    });
                    const thread = await db.chatThread.update({
                        where: {
                            id: threadId,
                        },
                        data: {
                            unreadCount: left.length,
                            adminUnreadSince: left[0]?.createdAt ?? null,
                        },
                    });

                    return {
                        thread,
                    };
                }

                // return unchanged thread for customer read state
                const thread = await db.chatThread.findUnique({
                    where: {
                        id: threadId,
                    },
                });

                if (!thread) {
                    throw new NotFoundError('CHAT_THREAD_NOT_FOUND');
                }

                return {
                    thread,
                };
            },
            {
                maxRetries: 3,
                isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
                maxWait: 1500,
                timeout: 10_000,
            },
        );
    } catch (err) {
        if (isAppError(err)) throw err;

        if (isRetryableTxError(err)) {
            throw new ResourceBusyError();
        }

        throw new InternalError({ reason: 'CHAT_MARK_READ_UNEXPECTED' }, err);
    }
}