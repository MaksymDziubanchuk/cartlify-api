import type { IdParam, UserId } from 'types/ids.js';
import type { UserResponseDto } from 'types/dto/users.dto.js';
import type { Role } from 'types/user.js';

export interface GetAdminsQueryDto {
  cursor?: string;
  limit?: number;
  search?: string;
}

export interface FindAdminsDto {
  actorId: UserId;
  actorRole: Role;

  limit: number;
  cursor?: string;
  search?: string;
}

// a deleted admin keeps the role, its deletedAt tells it apart
export type AdminItemDto = UserResponseDto & { deletedAt: Date | null };

export interface GetAdminsResponseDto {
  items: AdminItemDto[];
  limit?: number;
  nextCursor?: string | null;
  total?: number;
}

export interface AddAdminBodyDto {
  userId: UserId;
}

export interface AddAdminDto {
  actorId: UserId;
  actorRole: Role;
  userId: UserId;
}

export type AddAdminResponseDto = UserResponseDto;

export interface UpdateAdminParamsDto {
  adminId: IdParam;
}

// what root changes in an admin: the right to run the newsletters, the right to handle the money
// (one or both)
export interface UpdateAdminBodyDto {
  canManageNewsletters?: boolean;
  canManageMoney?: boolean;
}

export interface UpdateAdminDto {
  actorId: UserId;
  actorRole: Role;
  adminId: UserId;
  canManageNewsletters?: boolean;
  canManageMoney?: boolean;
}

export type UpdateAdminResponseDto = AdminItemDto;

export interface DeleteAdminParamsDto {
  adminId: IdParam;
}

export interface DeleteAdminDto {
  actorId: UserId;
  actorRole: Role;
  adminId: UserId;
}

export interface DeleteAdminResponseDto {
  message: string;
}

// THE ACCESS LOG: who of the admins and root saw the data of which person, and where
export interface GetAccessLogQueryDto {
  // the person: their cards and every list whose pages showed them
  personId?: number;
  actorId?: number;
  kind?: 'card' | 'list';
  // the days, both taken in (yyyy-mm-dd)
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export interface AccessLogItemDto {
  id: number;
  day: string;
  createdAt: string;
  kind: 'card' | 'list';
  actor: { id: UserId; name: string | null; email: string; role: string };
  person: { id: UserId; name: string | null; email: string | null } | null;
  // a card: what was seen, with the time of each
  items: { place: string; id: number | null; at: string }[];
  // a list: where, its filter, the text searched, the people of its pages
  place: string | null;
  filter: Record<string, unknown> | null;
  search: string | null;
  personIds: number[];
}

export interface GetAccessLogResponseDto {
  items: AccessLogItemDto[];
  limit: number;
  nextCursor: string | null;
}

// THE ERASURE of the data of a person without an account, on their word: one key finds the data
export interface PersonErasureBodyDto {
  email?: string;
  returnId?: number;
  chatId?: string;
}

export interface PersonErasureDto extends PersonErasureBodyDto {
  actorId: UserId;
  actorRole: Role;
}

export interface PersonErasureResponseDto {
  returns: number;
  openReturns: number;
  chats: number;
  favorites: number;
  openChats: number;
}
