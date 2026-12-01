import { FastifyInstance } from 'fastify';
import authGuard, { authGuardWithoutRefresh } from '@middlewares/auth.js';
import requireRole from '@middlewares/requireRole.js';
import requireWebOrigin from '@middlewares/requireWebOrigin.js';
import { requestLimits } from '../../../plugins/requestLimits.js';
import { chatsSchemas } from './chat.schemas.js';
import { chatController } from './chat.controllers.js';
import { chatWsController } from './ws/chatWs.controller.js';

export default async function chatRouter(app: FastifyInstance) {
  app.get(
    '/thread/current',
    {
      preHandler: [authGuard, requireRole(['GUEST', 'USER'])],
      schema: chatsSchemas.getCurrentChatSchema,
    },
    chatController.getCurrentChat,
  );

  app.post(
    '/thread/current',
    {
      preHandler: [authGuard, requireRole(['GUEST', 'USER'])],
      schema: chatsSchemas.openCurrentChatSchema,
    },
    chatController.openCurrentChat,
  );

  app.get(
    '/threads/:threadId/messages',
    {
      config: { personalData: { kind: 'card', place: 'chat' } },
      preHandler: [authGuard, requireRole(['GUEST', 'USER', 'ADMIN', 'ROOT'])],
      schema: chatsSchemas.getChatThreadMessagesSchema,
    },
    chatController.getChatThreadMessages,
  );

  app.get(
    '/threads/:threadId/transcript',
    {
      preHandler: [authGuard, requireRole(['USER'])],
      schema: chatsSchemas.getChatTranscriptSchema,
    },
    chatController.getChatTranscript,
  );

  app.post(
    '/threads/:threadId/call-admin',
    {
      preHandler: [authGuard, requireRole(['USER']), ...requestLimits.chatCallAdmin],
      schema: chatsSchemas.callAdminChatSchema,
    },
    chatController.callAdminChat,
  );

  app.get(
    '/admin/threads',
    {
      config: { personalData: { kind: 'list', place: 'chats' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: chatsSchemas.getAdminChatThreadsSchema,
    },
    chatController.getAdminChatThreads,
  );

  app.get(
    '/admin/threads/:threadId',
    {
      config: { personalData: { kind: 'card', place: 'chat' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: chatsSchemas.getAdminChatThreadSchema,
    },
    chatController.getAdminChatThread,
  );

  app.post(
    '/admin/threads/:threadId/read',
    {
      // the answer is the chat, so it is a view of it too
      config: { personalData: { kind: 'card', place: 'chat' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: chatsSchemas.readAdminChatThreadSchema,
    },
    chatController.readAdminChatThread,
  );

  app.patch(
    '/admin/threads/:threadId/close',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: chatsSchemas.closeAdminChatThreadSchema,
    },
    chatController.closeAdminChatThread,
  );

  app.get(
    '/ws',
    {
      websocket: true,
      // the origin check goes first: nothing is issued to a foreign page
      preHandler: [
        requireWebOrigin,
        authGuardWithoutRefresh,
        requireRole(['GUEST', 'USER', 'ADMIN', 'ROOT']),
      ],
    },
    chatWsController.connectChatWs,
  );
}
