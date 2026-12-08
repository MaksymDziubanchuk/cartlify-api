import type { FastifyRequest } from 'fastify';

import type { ControllerRouter } from 'types/controller.js';
import { chatWsBroadcaster } from './ws/chatWs.broadcaster.js';
import { chatWsConnectionManager } from './ws/chatWs.connectionManager.js';
import type {
    CallAdminChatDto,
    CallAdminChatResponseDto,
    AdminChatThreadResponseDto,
    AdminChatThreadsQueryDto,
    AdminChatThreadsResponseDto,
    ChatThreadIdParamsDto,
    ChatThreadMessagesQueryDto,
    ChatThreadMessagesResponseDto,
    CloseChatThreadBodyDto,
    CloseChatThreadDto,
    CloseChatThreadResponseDto,
    CurrentChatDto,
    CurrentChatResponseDto,
    FindAdminChatThreadDto,
    FindAdminChatThreadsDto,
    GetChatThreadMessagesDto,
    GetChatTranscriptDto,
    MarkChatThreadReadBodyDto,
    MarkChatThreadReadDto,
    MarkChatThreadReadResponseDto,
} from 'types/dto/chats.dto.js';
import type { User } from 'types/user.js';

import { requestLocaleOf } from '@helpers/locale.js';
import pickDefined from '@helpers/parameterNormalize.js';
import { chatsServices } from './chat.services.js';

// the customer, with the language of the page
const currentChatArgsOf = (req: FastifyRequest): CurrentChatDto => {
    const { id: actorId, role: actorRole } = req.user as User;

    return pickDefined<CurrentChatDto>(
        { actorId, actorRole },
        { requestLocale: requestLocaleOf(req.headers['accept-language']) ?? undefined },
    );
};

const getCurrentChat: ControllerRouter<{}, {}, {}, CurrentChatResponseDto> = async (
    req,
    reply,
) => {
    const result = await chatsServices.getCurrentChatService(currentChatArgsOf(req));
    return reply.code(200).send(result);
};

// the customer opens the chat: the open one, a new one with the bot when there is none
const openCurrentChat: ControllerRouter<{}, {}, {}, CurrentChatResponseDto> = async (
    req,
    reply,
) => {
    const result = await chatsServices.openCurrentChatService(currentChatArgsOf(req));
    return reply.code(200).send(result);
};

const getChatThreadMessages: ControllerRouter<
    ChatThreadIdParamsDto,
    {},
    ChatThreadMessagesQueryDto,
    ChatThreadMessagesResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;

    const args = pickDefined<GetChatThreadMessagesDto>(
        { actorId, actorRole, threadId: req.params.threadId },
        { cursor: req.query.cursor },
    );

    const result = await chatsServices.getChatThreadMessagesService(args);
    return reply.code(200).send(result);
};

// the whole conversation of a chat of the support as a text file the browser saves
const getChatTranscript: ControllerRouter<ChatThreadIdParamsDto, {}, {}, string> = async (
    req,
    reply,
) => {
    const { id: actorId, role: actorRole } = req.user as User;

    const args = pickDefined<GetChatTranscriptDto>(
        { actorId, actorRole, threadId: req.params.threadId },
        {},
    );

    const file = await chatsServices.getChatTranscriptService(args);
    return reply
        .code(200)
        .header('content-type', 'text/plain; charset=utf-8')
        .header('content-disposition', `attachment; filename="${file.fileName}"`)
        .send(file.body);
};

const getAdminChatThreads: ControllerRouter<
    {},
    {},
    AdminChatThreadsQueryDto,
    AdminChatThreadsResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;
    const { page, limit, queue, outcome } = req.query;

    const args = pickDefined<FindAdminChatThreadsDto>(
        {
            actorId,
            actorRole,
            page: page ?? 1,
            limit: limit ?? 20,
            queue: queue ?? 'waiting',
        },
        { outcome },
    );

    const result = await chatsServices.getAdminChatThreadsService(args);

    return reply.code(200).send(result);
};

const getAdminChatThread: ControllerRouter<
    ChatThreadIdParamsDto,
    {},
    {},
    AdminChatThreadResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;
    const { threadId } = req.params;

    const args = pickDefined<FindAdminChatThreadDto>(
        {
            actorId,
            actorRole,
            threadId,
        },
        {},
    );

    const result = await chatsServices.getAdminChatThreadService(args);

    return reply.code(200).send(result);
};

// an admin read the chat: nothing in it waits any more
const readAdminChatThread: ControllerRouter<
    ChatThreadIdParamsDto,
    MarkChatThreadReadBodyDto,
    {},
    MarkChatThreadReadResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;

    const args = pickDefined<MarkChatThreadReadDto>(
        {
            actorId,
            actorRole,
            threadId: req.params.threadId,
            upToMessageId: req.body.upToMessageId,
        },
        {},
    );

    const result = await chatsServices.markChatThreadReadService(args);

    // the chat hears it, the same as when the socket marks it
    chatWsBroadcaster.broadcastThreadRead(result.thread, args);

    return reply.code(200).send(result);
};

const closeAdminChatThread: ControllerRouter<
    ChatThreadIdParamsDto,
    CloseChatThreadBodyDto,
    {},
    CloseChatThreadResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;
    const { threadId } = req.params;
    const { outcome, note, orderId, returnId } = req.body;

    const args = pickDefined<CloseChatThreadDto>(
        {
            actorId,
            actorRole,
            threadId,
            outcome,
        },
        { note, orderId, returnId },
    );

    const result = await chatsServices.closeAdminChatThreadService(args);

    // the chat sees that it is closed; the customer starts a new one with the assistant
    // (POST /api/chat/thread/current). How it ended is for the staff: the socket names only the chat
    // and when it closed
    chatWsBroadcaster.broadcastToThread(threadId, {
        type: 'message:new',
        payload: result.message,
    });
    chatWsBroadcaster.broadcastToThread(threadId, {
        type: 'thread:closed',
        payload: { threadId, closedAt: result.thread.closedAt },
    });

    // remove sockets from closed thread room
    chatWsConnectionManager.removeThread(threadId);

    return reply.code(200).send(result);
};

// the customer gives the chat with the bot to the admins by the button
const callAdminChat: ControllerRouter<
    ChatThreadIdParamsDto,
    {},
    {},
    CallAdminChatResponseDto
> = async (req, reply) => {
    const { id: actorId, role: actorRole } = req.user as User;
    const { threadId } = req.params;

    const args = pickDefined<CallAdminChatDto>({ actorId, actorRole, threadId }, {});

    const result = await chatsServices.callAdminChatService(args);

    // the chat sees what the bot wrote and that the button is gone
    chatWsBroadcaster.broadcastToThread(threadId, {
        type: 'message:new',
        payload: result.message,
    });
    chatWsBroadcaster.broadcastToThread(threadId, {
        type: 'thread:admin-call',
        payload: { threadId, available: false },
    });

    return reply.code(200).send(result);
};

export const chatController = {
    callAdminChat,
    getCurrentChat,
    openCurrentChat,
    getChatThreadMessages,
    getChatTranscript,
    getAdminChatThreads,
    getAdminChatThread,
    readAdminChatThread,
    closeAdminChatThread,
};