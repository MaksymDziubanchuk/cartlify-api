import type { ControllerRouter } from 'types/controller.js';
import type { UserEntity } from 'types/user.js';
import type {
  GetUserByIdParamsDto,
  GetUserByIdQueryDto,
  UserResponseDto,
  FindUserByIdDto,
  FindMeByIdDto,
  UpdateMeBodyDto,
  UpdateMeDto,
  UserByIdResponseDto,
  DeleteUserByIdDto,
  DeleteUserByIdBodyDto,
  DeleteMeBodyDto,
  DeleteMeDto,
  FindUsersDto,
  GetUsersQueryDto,
  UsersListResponseDto,
  RemoveUserAvatarDto,
  RemoveUserAvatarResponseDto,
} from 'types/dto/users.dto.js';
import type { MessageResponseDto } from 'types/common.js';
import { discardUploads, type UploadImageResult } from '@providers/files/index.js';
import { BadRequestError } from '@utils/errors.js';

import pickDefined from '@helpers/parameterNormalize.js';
import { formParts } from '@helpers/formParts.js';
import { clearAuthCookies } from '@routes/api/auth/services/helpers/authCookies.helper.js';
import { usersServices } from './users.services.js';
import { requestEmailChange } from './services/emailChange.service.js';
import { blockUser, unblockUser } from './services/blockUser.service.js';
import type { BlockReason } from '@services/email/templates/users/accountBlocked.template.js';
import type { ExportPersonResponseDto } from './services/exportPerson.service.js';
import { UserId } from 'types/ids.js';

const getUsers: ControllerRouter<{}, {}, GetUsersQueryDto, UsersListResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { limit, cursor, email, role, authProvider, isVerified, deleted, sortBy, sortOrder } =
    req.query;

  const args = pickDefined<FindUsersDto>(
    { actorId, actorRole },
    { limit, cursor, email, role, authProvider, isVerified, deleted, sortBy, sortOrder },
  );
  const result = await usersServices.findUsers(args);
  return reply.code(200).send(result);
};

const getMe: ControllerRouter<{}, {}, {}, UserResponseDto> = async (req, reply) => {
  const { id } = req.user as UserEntity;

  const args = pickDefined<FindMeByIdDto>({ userId: id }, {});
  const result = await usersServices.findMe(args);
  return reply.code(200).send(result);
};

// the data of the person as a file the browser saves
const getMeExport: ControllerRouter<{}, {}, {}, ExportPersonResponseDto> = async (req, reply) => {
  const { id, role } = req.user as UserEntity;

  const result = await usersServices.exportPerson({
    subjectId: Number(id),
    actorId: Number(id),
    actorRole: role,
    audit: false,
  });

  reply.header('content-disposition', `attachment; filename="cartlify-data-${Number(id)}.json"`);
  return reply.code(200).send(result);
};

// the data of another person for root: the same set as /me/export, also for an account that was
// deleted (a request that came by mail, the person checked outside the app)
const getUserExport: ControllerRouter<
  GetUserByIdParamsDto,
  {},
  {},
  ExportPersonResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const subjectId = Number(req.params.userId);

  const result = await usersServices.exportPerson({
    subjectId,
    actorId: Number(actorId),
    actorRole,
    audit: true,
  });

  reply.header('content-disposition', `attachment; filename="cartlify-data-${subjectId}.json"`);
  return reply.code(200).send(result);
};

const patchMe: ControllerRouter<{}, UpdateMeBodyDto, {}, UserResponseDto> = async (req, reply) => {
  // actor identity comes from authGuard
  const { id, role } = req.user as UserEntity;

  // collect optional scalar fields from multipart or json
  let name: string | undefined;
  let locale: string | undefined;
  let phone: string | undefined;

  // start avatar upload as soon as we see the file part to avoid hanging multipart parsing
  let avatarUpload: Promise<UploadImageResult> | null = null;
  // an empty avatar field removes the avatar, the way an empty value removes any field
  let removeAvatar = false;

  try {
    if (req.isMultipart()) {
      // parse multipart parts manually because file streams must be consumed during parsing
      for await (const part of formParts(req)) {
        if (part.type === 'file') {
          // a file input left empty: the browser sends the part without a file name and without
          // bytes. No file was chosen, the other fields of the form are saved
          if (part.filename === '') {
            part.file.resume();
            continue;
          }

          if (part.fieldname === 'avatar') {
            // prevent sending multiple avatar files in one request, or a file and a removal
            if (avatarUpload || removeAvatar) {
              // always drain extra streams to avoid request hanging
              part.file.resume();
              throw new BadRequestError('AVATAR_MULTIPLE');
            }

            // delegate the upload of the file to a dedicated service
            // this call must start consuming the stream immediately
            avatarUpload = usersServices.beginAvatarUpload({
              userId: id as UserId,
              avatar: { file: part.file, mimetype: part.mimetype, filename: part.filename },
            });
            // the upload is awaited after the loop; if it fails sooner (a second avatar, a broken
            // form) nobody listens yet, and a rejection without a listener stops the process.
            // This marks the failure as seen, the await below still throws it
            avatarUpload.catch(() => undefined);
          } else {
            // ignore unexpected file fields but drain their streams
            part.file.resume();
          }
          continue;
        }

        // multipart field values are typed loosely, normalize to string
        const v = typeof part.value === 'string' ? part.value : String(part.value ?? '');

        // a NUL sign is no text postgres keeps, the same refusal as for a json body
        if (v.includes('\u0000')) throw new BadRequestError('TEXT_NUL_FORBIDDEN');

        // an avatar of text can only be the empty value that removes it; a picture is a file
        if (part.fieldname === 'avatar') {
          if (v !== '') throw new BadRequestError('AVATAR_NOT_A_FILE');
          if (avatarUpload || removeAvatar) throw new BadRequestError('AVATAR_MULTIPLE');
          removeAvatar = true;
          continue;
        }

        // map allowed fields only
        if (part.fieldname === 'name') name = v;
        else if (part.fieldname === 'locale') locale = v;
        else if (part.fieldname === 'phone') phone = v;
      }
    } else {
      // allow json updates when client sends no files
      const b = req.body ?? {};
      name = b.name;
      locale = b.locale;
      phone = b.phone;
      // the schema lets only the empty value through: json cannot carry a picture
      removeAvatar = b.avatar === '';
    }

    // wait for avatar upload if it was requested, otherwise keep it null
    const uploaded = avatarUpload ? await avatarUpload : null;

    // build service dto with only provided fields
    const args = pickDefined<UpdateMeDto>(
      { userId: id, userRole: role },
      { name, locale, phone, avatarUploaded: uploaded, removeAvatar, log: req.log },
    );

    // persist changes and return the updated user dto
    const result = await usersServices.updateMe(args);
    return reply.code(200).send(result);
  } catch (err) {
    // a refused request changes nothing: the avatar it uploaded is deleted, the one of the account
    // stays (updateMe moves an upload to its place only after the profile is written)
    if (avatarUpload) await discardUploads([avatarUpload], req.log);
    throw err;
  }
};

const getUserById: ControllerRouter<
  GetUserByIdParamsDto,
  {},
  GetUserByIdQueryDto,
  UserByIdResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const userId = Number(req.params.userId);
  const { include, from, to } = req.query;

  const args = pickDefined<FindUserByIdDto>({ actorId, actorRole, userId }, { include, from, to });
  const result = await usersServices.findById(args);
  return reply.code(200).send(result);
};

const deleteUserById: ControllerRouter<
  GetUserByIdParamsDto,
  DeleteUserByIdBodyDto,
  {},
  MessageResponseDto
> = async (req, reply) => {
  const { id: actorId } = req.user as UserEntity;
  const userId = Number(req.params.userId);

  const args = pickDefined<DeleteUserByIdDto>(
    { actorId, userId, log: req.log },
    { deleteReviews: req.body?.deleteReviews },
  );
  const result = await usersServices.deleteUserById(args);
  return reply.code(200).send(result);
};

// a moderator takes the avatar of another account away; the answer counts the removals of the
// account against the limit the rules set
const deleteUserAvatar: ControllerRouter<
  GetUserByIdParamsDto,
  {},
  {},
  RemoveUserAvatarResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const userId = Number(req.params.userId);

  const args = pickDefined<RemoveUserAvatarDto>({ actorId, actorRole, userId, log: req.log }, {});
  const result = await usersServices.removeUserAvatar(args);
  return reply.code(200).send(result);
};

// the account is gone with this answer: the cookies of this browser go with it, other devices
// keep their access only until their access token runs out
const deleteMe: ControllerRouter<{}, DeleteMeBodyDto, {}, void> = async (req, reply) => {
  const { id } = req.user as UserEntity;
  const { password, confirmOpenOrders, deleteReviews } = req.body ?? {};

  const args = pickDefined<DeleteMeDto>(
    { userId: id, log: req.log },
    { password, confirmOpenOrders, deleteReviews, sessionId: req.sessionId },
  );
  await usersServices.deleteMe(args);

  clearAuthCookies(reply);
  return reply.code(204).send();
};

// root blocks an account, and lets it in again
const putUserBlock: ControllerRouter<
  GetUserByIdParamsDto,
  { reason: BlockReason; note?: string },
  {},
  MessageResponseDto
> = async (req, reply) => {
  const { id: actorId } = req.user as UserEntity;
  const result = await blockUser({
    actorId,
    userId: Number(req.params.userId),
    reason: req.body.reason,
    note: req.body.note ?? null,
    log: req.log,
  });
  return reply.code(200).send(result);
};

const deleteUserBlock: ControllerRouter<GetUserByIdParamsDto, {}, {}, MessageResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId } = req.user as UserEntity;
  return reply.code(200).send(await unblockUser({ actorId, userId: Number(req.params.userId) }));
};

// the change of the email: the link goes to the new address
const postMeEmail: ControllerRouter<
  {},
  { newEmail: string; code?: string },
  {},
  MessageResponseDto
> = async (req, reply) => {
  const { id, role } = req.user as UserEntity;
  const result = await requestEmailChange({
    userId: Number(id),
    role,
    sessionId: req.sessionId,
    newEmail: req.body.newEmail,
    code: req.body.code,
    log: req.log,
  });
  return reply.code(200).send(result);
};

export const usersController = {
  postMeEmail,
  putUserBlock,
  deleteUserBlock,
  getUsers,
  getMe,
  getMeExport,
  patchMe,
  getUserById,
  getUserExport,
  deleteUserById,
  deleteUserAvatar,
  deleteMe,
};
