import type { RawData } from 'ws';

import { isAppError } from '@utils/errors.js';

import { assertChatThreadAccessService } from '../services/assertChatThreadAccess.service.js';
import { markChatThreadReadService } from '../services/markChatThreadRead.service.js';
import { sendChatMessageService } from '../services/sendChatMessage.service.js';
import type { ChatBotLogger } from '../services/bot/chatBotAi.service.js';
import { chatWsBroadcaster } from './chatWs.broadcaster.js';
import { SESSION_CLOSE_CODE, chatWsConnectionManager } from './chatWs.connectionManager.js';
import { ChatWsParseError } from './chatWs.errors.js';
import { parseChatWsEvent, peekChatWsEventType } from './chatWs.parser.js';
import { limitKindOf } from './chatWs.limits.js';
import { readActorRole, staffTokenHolds } from '@db/actorRole.helper.js';
import { writeCardAccess } from '../../../../plugins/personAccess.plugin.js';

// the code a socket closes with over a limit (a session to renew: SESSION_CLOSE_CODE)
const LIMIT_CLOSE_CODE = 1008;

const closeSocket = (socketId: string, code: number, reason: string) =>
    chatWsConnectionManager.getSocket(socketId)?.close(code, reason);

interface HandleWsMessageDto {
    socketId: string;
    raw: RawData;
    log: ChatBotLogger;
}

// handle thread join
async function handleThreadJoin(socketId: string, threadId: string): Promise<void> {
    const context = chatWsConnectionManager.getContext(socketId);

    if (!context) {
        chatWsBroadcaster.sendError(socketId, {
            code: 'SOCKET_CONTEXT_NOT_FOUND',
        });

        return;
    }

    // check thread access
    const thread = await assertChatThreadAccessService({
        actorId: context.actorId,
        actorRole: context.actorRole,
        threadId,
    });

    // an admin or root who joins reads what the customer writes: the card of the chat in the access
    // log, as the route of the chat writes it; the socket joins only once it is written
    if (thread.userId !== null) {
        await writeCardAccess(
            { id: Number(context.actorId), role: context.actorRole },
            thread.userId,
            'chat',
        );
    }

    // attach socket to thread
    chatWsConnectionManager.joinThread(socketId, threadId);

    // confirm join
    chatWsBroadcaster.sendToSocket(socketId, {
        type: 'thread:joined',
        payload: {
            threadId,
        },
    });
}

// the context of a socket that has joined the thread; null, with the error sent to it, otherwise
function joinedContextOf(socketId: string, threadId: string) {
    const context = chatWsConnectionManager.getContext(socketId);

    if (!context) {
        chatWsBroadcaster.sendError(socketId, {
            code: 'SOCKET_CONTEXT_NOT_FOUND',
        });

        return null;
    }

    // require joined thread
    if (!context.joinedThreads.has(threadId)) {
        chatWsBroadcaster.sendError(socketId, {
            code: 'THREAD_NOT_JOINED',
        });

        return null;
    }

    return context;
}

// handle message send
async function handleMessageSend(
    socketId: string,
    threadId: string,
    content: string,
    log: ChatBotLogger,
): Promise<void> {
    const context = joinedContextOf(socketId, threadId);
    if (!context) return;

    // save message; the chat sees it and the admins hear of it once it is written, before the bot
    // has answered it
    const result = await sendChatMessageService({
        actorId: context.actorId,
        actorRole: context.actorRole,
        threadId,
        content,
        log,
        ip: context.ip,
        requestLocale: context.locale,
        onSaved: (saved) => {
            // the chat sees first that an agent joined
            if (saved.joinedMessage) {
                chatWsBroadcaster.broadcastToThread(threadId, {
                    type: 'message:new',
                    payload: saved.joinedMessage,
                });
            }

            // broadcast sender message
            chatWsBroadcaster.broadcastToThread(threadId, {
                type: 'message:new',
                payload: saved.message,
            });

            // notify admins
            if (saved.adminRequested) {
                // only the chat: who it is and what the customer wrote the admin reads on the
                // routes and the socket of the chat, which the access log follows
                chatWsBroadcaster.broadcastToAdmins({
                    type: 'admin:requested',
                    payload: {
                        threadId,
                    },
                });
            }
        },
    });

    // broadcast bot message
    if (result.botMessage) {
        chatWsBroadcaster.broadcastToThread(threadId, {
            type: 'message:new',
            payload: result.botMessage,
        });
    }

    // the button "call an admin" came or went with this turn of the bot
    if (result.adminCall) {
        chatWsBroadcaster.broadcastToThread(threadId, {
            type: 'thread:admin-call',
            payload: { threadId, available: result.adminCall === 'offered' },
        });
    }
}

// handle thread read
async function handleThreadRead(
    socketId: string,
    threadId: string,
    upToMessageId: number | null,
): Promise<void> {
    const context = joinedContextOf(socketId, threadId);
    if (!context) return;

    // mark customer messages as read
    const result = await markChatThreadReadService({
        actorId: context.actorId,
        actorRole: context.actorRole,
        threadId,
        upToMessageId,
    });

    // broadcast read state
    chatWsBroadcaster.broadcastThreadRead(result.thread, context);
}

// handle typing event
async function handleTyping(
    socketId: string,
    threadId: string,
    type: 'typing:start' | 'typing:stop',
): Promise<void> {
    const context = joinedContextOf(socketId, threadId);
    if (!context) return;

    // check thread access
    await assertChatThreadAccessService({
        actorId: context.actorId,
        actorRole: context.actorRole,
        threadId,
    });

    // broadcast typing state
    chatWsBroadcaster.broadcastToThread(threadId, {
        type,
        payload: {
            threadId,
            actorId: context.actorId,
            actorRole: context.actorRole,
        },
    });
}

// handle raw ws message
async function handleMessage({ socketId, raw, log }: HandleWsMessageDto): Promise<void> {
    const context = chatWsConnectionManager.getContext(socketId);

    // every frame counts, a message and a typing event count toward their own limits too, also
    // the ones that turn out to be broken
    const kind = limitKindOf(peekChatWsEventType(raw) ?? '');
    if (
        context &&
        (!context.limits.allow('frames') || (kind !== null && !context.limits.allow(kind)))
    ) {
        closeSocket(socketId, LIMIT_CLOSE_CODE, 'TOO_MANY_MESSAGES');
        return;
    }

    try {
        // a socket of an admin or root is checked again before each step, as each request of the
        // staff is (staffTokenHolds): root may have taken the role away, or the session the socket
        // was opened in was closed since (a logout of every device, a reset of the second step by
        // root); the access token still names them until it runs out
        const staffRole =
            context && (context.actorRole === 'ADMIN' || context.actorRole === 'ROOT')
                ? context.actorRole
                : null;
        if (context && staffRole) {
            const holds =
                context.sessionId !== null &&
                (await staffTokenHolds({
                    userId: Number(context.actorId),
                    role: staffRole,
                    sessionId: context.sessionId,
                }));
            if (!holds) {
                const role = await readActorRole(Number(context.actorId));
                closeSocket(
                    socketId,
                    SESSION_CLOSE_CODE,
                    role === staffRole ? 'SESSION_CLOSED' : 'ROLE_CHANGED',
                );
                return;
            }
        }

        // parse client event
        const event = parseChatWsEvent(raw);

        // route event
        switch (event.type) {
            case 'thread:join':
                await handleThreadJoin(socketId, event.payload.threadId);
                return;

            case 'message:send':
                await handleMessageSend(
                    socketId,
                    event.payload.threadId,
                    event.payload.content,
                    log,
                );
                return;

            case 'thread:read':
                await handleThreadRead(
                    socketId,
                    event.payload.threadId,
                    event.payload.upToMessageId,
                );
                return;

            case 'typing:start':
                await handleTyping(socketId, event.payload.threadId, 'typing:start');
                return;

            case 'typing:stop':
                await handleTyping(socketId, event.payload.threadId, 'typing:stop');
                return;

            default:
                chatWsBroadcaster.sendError(socketId, {
                    code: 'UNKNOWN_EVENT_TYPE',
                });
        }
    } catch (err) {
        // handle parser error
        if (err instanceof ChatWsParseError) {
            chatWsBroadcaster.sendError(socketId, {
                code: err.code,
            });

            return;
        }

        // handle app error; a server error is ours, so it goes to the log as well
        if (isAppError(err)) {
            if (err.statusCode >= 500) log.error({ err, socketId }, 'chat ws message failed');

            chatWsBroadcaster.sendError(socketId, {
                code: err.errorCode,
            });

            return;
        }

        // handle unexpected error
        log.error({ err, socketId }, 'chat ws message failed unexpectedly');
        chatWsBroadcaster.sendError(socketId, {
            code: 'CHAT_WS_UNEXPECTED',
        });
    }
}

export const chatWsHandlers = {
    handleMessage,
};