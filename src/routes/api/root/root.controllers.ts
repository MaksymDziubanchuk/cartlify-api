import type { ControllerRouter } from 'types/controller.js';
import type { UserEntity } from 'types/user.js';
import type {
  GetAdminsQueryDto,
  FindAdminsDto,
  GetAdminsResponseDto,
  AddAdminBodyDto,
  AddAdminDto,
  AddAdminResponseDto,
  UpdateAdminParamsDto,
  UpdateAdminBodyDto,
  UpdateAdminDto,
  UpdateAdminResponseDto,
  DeleteAdminParamsDto,
  DeleteAdminDto,
  DeleteAdminResponseDto,
  GetAccessLogQueryDto,
  GetAccessLogResponseDto,
  PersonErasureBodyDto,
  PersonErasureDto,
  PersonErasureResponseDto,
} from 'types/dto/root.dto.js';
import pickDefined from '@helpers/parameterNormalize.js';
import { rootServices } from './root.services.js';

// the access log: who saw the data of which person
const getAccessLog: ControllerRouter<
  {},
  {},
  GetAccessLogQueryDto,
  GetAccessLogResponseDto
> = async (req, reply) => {
  const { id: actorId } = req.user as UserEntity;
  return reply.code(200).send(await rootServices.getAccessLog({ actorId, query: req.query }));
};

const getAdmins: ControllerRouter<{}, {}, GetAdminsQueryDto, GetAdminsResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const { limit, cursor, search } = req.query;

  const args = pickDefined<FindAdminsDto>(
    {
      actorId,
      actorRole,
      limit: limit ?? 10,
    },
    { cursor, search },
  );

  const result = await rootServices.findAdmins(args);

  return reply.code(200).send(result);
};

const postAdmin: ControllerRouter<{}, AddAdminBodyDto, {}, AddAdminResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const { userId } = req.body;

  const args = pickDefined<AddAdminDto>({ actorId, userId, actorRole }, {});

  const result = await rootServices.addAdmin(args);
  return reply.code(201).send(result);
};

// root gives an admin the right to run the newsletters or takes it away
const patchAdmin: ControllerRouter<
  UpdateAdminParamsDto,
  UpdateAdminBodyDto,
  {},
  UpdateAdminResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const { adminId: pid } = req.params;
  const adminId = Number(pid);
  const { canManageNewsletters, canManageMoney } = req.body;

  const args = pickDefined<UpdateAdminDto>(
    { actorId, actorRole, adminId },
    { canManageNewsletters, canManageMoney },
  );

  const result = await rootServices.updateAdmin(args);

  return reply.code(200).send(result);
};

const deleteAdmin: ControllerRouter<DeleteAdminParamsDto, {}, {}, DeleteAdminResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const { adminId: pid } = req.params;
  const adminId = Number(pid);

  const args = pickDefined<DeleteAdminDto>({ actorId, actorRole, adminId }, {});

  const result = await rootServices.removeAdmin(args);

  return reply.code(200).send(result);
};

// root resets the second step of the login of an admin
const deleteAdminTwoFactor: ControllerRouter<DeleteAdminParamsDto, {}, {}, void> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  await rootServices.resetAdminTwoFactor({
    actorId: Number(actorId),
    actorRole,
    adminId: Number(req.params.adminId),
    log: req.log,
  });

  return reply.code(204).send();
};

// root erases the data of a person without an account on their word
const postPersonErasure: ControllerRouter<
  {},
  PersonErasureBodyDto,
  {},
  PersonErasureResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { email, returnId, chatId } = req.body;

  const result = await rootServices.erasePerson(
    pickDefined<PersonErasureDto>({ actorId, actorRole }, { email, returnId, chatId }),
  );

  return reply.code(200).send(result);
};

export const rootAdminsController = {
  getAdmins,
  getAccessLog,
  postAdmin,
  patchAdmin,
  deleteAdmin,
  deleteAdminTwoFactor,
  postPersonErasure,
};
