import { Prisma } from '@prisma/client';

import { tx, isRetryableTxError } from '@db/client.js';
import { writeAdminAuditLog } from '@db/adminAudit.helper.js';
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

import { closeChangesOf, closeSupportChat, type ChatClose } from './helpers/chatSupport.helper.js';

import type {
    CloseChatThreadDto,
    CloseChatThreadResponseDto,
} from 'types/dto/chats.dto.js';

// the note of the staff: trimmed, an empty one is none
function noteOf(note: string | undefined): string | null {
    const trimmed = note?.trim() ?? '';
    if (!trimmed) return null;

    // a NUL sign is no text postgres keeps
    if (trimmed.includes('\u0000')) throw new BadRequestError('TEXT_NUL_FORBIDDEN');

    return trimmed;
}

// how an admin may close a chat: a note unless it is solved, an order or a statement only when it
// went on with one, and one at least then
function closeOf({ outcome, note, orderId, returnId }: CloseChatThreadDto, actorId: number): ChatClose {
    const close: ChatClose = {
        outcome,
        note: noteOf(note),
        orderId: orderId ?? null,
        returnId: returnId ?? null,
        closedById: actorId,
    };

    if (close.outcome !== 'resolved' && close.note === null) {
        throw new BadRequestError('CHAT_CLOSE_NOTE_REQUIRED');
    }

    const linked = close.orderId !== null || close.returnId !== null;
    if (close.outcome !== 'handed_over' && linked) {
        throw new BadRequestError('CHAT_CLOSE_LINK_FORBIDDEN');
    }
    if (close.outcome === 'handed_over' && !linked) {
        throw new BadRequestError('CHAT_CLOSE_LINK_REQUIRED');
    }

    return close;
}

export async function closeAdminChatThreadService(
    dto: CloseChatThreadDto,
): Promise<CloseChatThreadResponseDto> {
    const { actorId, actorRole, threadId } = dto;

    if (actorRole !== 'ADMIN' && actorRole !== 'ROOT') {
        throw new ForbiddenError('CHAT_ADMIN_FORBIDDEN');
    }

    const close = closeOf(dto, Number(actorId));

    try {
        return await tx(
            async (db) => {
                // set rls session context
                await setActorContext(db, { actorId, role: actorRole });

                // bound lock wait
                await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '1500ms'`);

                // lock thread row before closing
                const lockedThreads = await db.$queryRaw<
                    {
                        id: string;
                        userId: number | null;
                        type: 'bot' | 'admin';
                        status: 'open' | 'closed';
                    }[]
                >`
                    SELECT id, "userId", type, status
                    FROM cartlify.chat_threads
                    WHERE id = ${threadId}::uuid
                    FOR UPDATE
                `;
                const lockedThread = lockedThreads[0];

                if (!lockedThread) {
                    throw new NotFoundError('CHAT_THREAD_NOT_FOUND');
                }

                if (lockedThread.status === 'closed') {
                    throw new ConflictError('CHAT_THREAD_ALREADY_CLOSED');
                }

                // a chat with the bot is the customer's alone; only a user talks to the admins
                if (lockedThread.type !== 'admin' || lockedThread.userId === null) {
                    throw new ForbiddenError('CHAT_THREAD_FORBIDDEN');
                }
                const userId = lockedThread.userId;

                // the order and the statement are of this customer, the statement of the order
                // named with it
                if (close.orderId !== null) {
                    const order = await db.order.findFirst({
                        where: { id: close.orderId, userId, confirmed: true },
                        select: { id: true },
                    });
                    if (!order) throw new NotFoundError('CHAT_CLOSE_ORDER_NOT_FOUND');
                }
                if (close.returnId !== null) {
                    const statement = await db.orderReturn.findFirst({
                        where: { id: close.returnId, order: { userId } },
                        select: { orderId: true },
                    });
                    if (!statement) throw new NotFoundError('CHAT_CLOSE_RETURN_NOT_FOUND');
                    if (close.orderId !== null && statement.orderId !== close.orderId) {
                        throw new BadRequestError('CHAT_CLOSE_RETURN_OF_OTHER_ORDER');
                    }
                }

                const closed = await closeSupportChat(db, { id: threadId, userId }, close);

                await writeAdminAuditLog(db, {
                    actorId,
                    actorRole,
                    entityType: 'chat',
                    entityId: null,
                    action: 'CHAT_CLOSE',
                    event: 'chat.close',
                    changes: closeChangesOf(threadId, userId, close),
                });

                return closed;
            },
            {
                // keep default isolation and retry only transient lock/conflict errors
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

        throw new InternalError({ reason: 'CHAT_THREAD_CLOSE_UNEXPECTED' }, err);
    }
}
