import { FastifyInstance } from 'fastify';
import authGuard from '@middlewares/auth.js';
import requireRole from '@middlewares/requireRole.js';
import validateId from '@middlewares/validateId.js';
import { requestLimits } from '../../../plugins/requestLimits.js';
import { usersSchema } from './users.schemas.js';
import { usersController } from './users.controllers.js';

export default async function usersRouter(app: FastifyInstance) {
  app.get(
    '/',
    {
      config: { personalData: { kind: 'list', place: 'users', itemsAreAccounts: true } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: usersSchema.getUsersSchema,
    },
    usersController.getUsers,
  );
  app.get(
    '/me',
    {
      config: { personalData: { kind: 'none', why: 'the own account' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT', 'USER'])],
      schema: usersSchema.getMeSchema,
    },
    usersController.getMe,
  );
  app.get(
    '/me/export',
    {
      config: { personalData: { kind: 'none', why: 'the own data' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT', 'USER']), ...requestLimits.export],
      onSend: requestLimits.exportDone,
      schema: usersSchema.getMeExportSchema,
    },
    usersController.getMeExport,
  );
  app.patch(
    '/me',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT', 'USER'])],
      preValidation: async (req) => {
        if (req.isMultipart()) (req as any).body = {};
      },
      schema: usersSchema.patchMeSchema,
      // the swagger lists the form with the avatar file next to the json body
      config: { formBodySchema: 'usersUpdateMeFormSchema' },
    },
    usersController.patchMe,
  );
  // only a user deletes their own account: an admin is demoted by root first, a root stays
  app.delete(
    '/me',
    {
      preHandler: [authGuard, requireRole(['USER'])],
      // a delete may come without a body: an oauth account has nothing to send
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) (req as any).body = {};
      },
      schema: usersSchema.deleteMeSchema,
    },
    usersController.deleteMe,
  );
  app.get(
    '/:userId',
    {
      config: { personalData: { kind: 'card', place: 'profile', personParam: 'userId' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT', 'USER']), validateId('userId')],
      schema: usersSchema.getUserByIdSchema,
    },
    usersController.getUserById,
  );
  // root gives the data of another person, a deleted account too; the line goes to the journal
  app.get(
    '/:userId/export',
    {
      config: { personalData: { kind: 'card', place: 'export', personParam: 'userId' } },
      preHandler: [authGuard, requireRole(['ROOT']), validateId('userId')],
      schema: usersSchema.getUserExportSchema,
    },
    usersController.getUserExport,
  );
  // a moderator takes the avatar of another account away; the database decides who may
  app.delete(
    '/:userId/avatar',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('userId')],
      schema: usersSchema.deleteUserAvatarSchema,
    },
    usersController.deleteUserAvatar,
  );
  // a change of the email: the link goes to the new address (decision 16 of the check of the logic)
  app.post(
    '/me/email',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT', 'USER']),
        ...requestLimits.passwordChange,
        ...requestLimits.mail,
      ],
      schema: usersSchema.postMeEmailSchema,
    },
    usersController.postMeEmail,
  );
  // root blocks an account and lets it in again (decision 17 of the check of the logic)
  app.put(
    '/:userId/block',
    {
      preHandler: [authGuard, requireRole(['ROOT']), validateId('userId')],
      schema: usersSchema.putUserBlockSchema,
    },
    usersController.putUserBlock,
  );
  app.delete(
    '/:userId/block',
    {
      preHandler: [authGuard, requireRole(['ROOT']), validateId('userId')],
      schema: usersSchema.deleteUserBlockSchema,
    },
    usersController.deleteUserBlock,
  );
  app.delete(
    '/:userId',
    {
      preHandler: [authGuard, requireRole(['ROOT']), validateId('userId')],
      // a delete may come without a body: the reviews then stay
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) (req as any).body = {};
      },
      schema: usersSchema.deleteUserByIdSchema,
    },
    usersController.deleteUserById,
  );
}
