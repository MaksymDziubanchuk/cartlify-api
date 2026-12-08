import type { IdParam, UserId } from 'types/ids.js';
import type { Role } from 'types/user.js';
import type { Email } from 'types/common.js';
import type { ReviewResponseDto } from './products.dto.js';
import type { VoteReviewResponseDto } from './reviews.dto.js';
import type { MultipartFile } from '@fastify/multipart';
import type { UploadImageResult } from '@providers/files/index.js';
import type { AccountDeletionLogger } from '@routes/api/users/services/helpers/accountDeletedEmail.helper.js';
import type { ProfileList } from '@routes/api/users/services/helpers/adminProfile.helper.js';
import type { AvatarLogger } from '@routes/api/users/services/helpers/avatarRemovals.helper.js';
import type { AuthProvider, OrderStatus, ReturnStatus } from '@prisma/client';

export type AvatarUrls = {
  url32: string;
  url64: string;
  url128: string;
  url256: string;
};

export type AvatarPart = {
  file: NodeJS.ReadableStream;
  mimetype: string;
  filename?: string;
};

export interface GetUserByIdParamsDto {
  userId: IdParam;
}

// for an admin or root: the lists the checkboxes ask for and their period; a user's are ignored
export interface GetUserByIdQueryDto {
  include?: string;
  from?: string;
  to?: string;
}

export interface FindUserByIdDto {
  actorId: UserId;
  actorRole: Role;
  userId: UserId;
  include?: string;
  from?: string;
  to?: string;
}

export interface FindMeByIdDto {
  userId: UserId;
}

export type UsersListSortBy = 'createdAt' | 'lastLoginAt';
export type UsersListSortOrder = 'desc' | 'asc';

// the filters, the email search and the order of the admin table of users
export interface GetUsersQueryDto {
  limit?: number;
  cursor?: string;
  email?: string;
  role?: string;
  authProvider?: string;
  isVerified?: boolean;
  deleted?: boolean;
  sortBy?: UsersListSortBy;
  sortOrder?: UsersListSortOrder;
}

export interface FindUsersDto extends GetUsersQueryDto {
  actorId: UserId;
  actorRole: Role;
}

// a row of the admin table: every field is there, null when the account has none
export interface UsersListItemDto {
  id: UserId;
  email: Email;
  name: string | null;
  role: Exclude<Role, 'GUEST'>;
  authProvider: AuthProvider;
  isVerified: boolean;
  locale: string | null;
  avatarUrls: AvatarUrls;
  avatarIsDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt: Date | null;
  deletedAt: Date | null;
}

export interface UsersListResponseDto {
  items: UsersListItemDto[];
  limit: number;
  nextCursor: string | null;
  total: number;
}

export type UserReviewResponseDto = Omit<ReviewResponseDto, 'comment' | 'rating'> & {
  comment: string;
  rating: number;
} & Pick<VoteReviewResponseDto, 'upVotes' | 'downVotes' | 'userVote' | 'updatedAt'>;

export interface UserResponseDto {
  id: UserId;
  email: Email;
  role: Role;
  isVerified: boolean;
  createdAt: Date;
  updatedAt: Date;

  name?: string;
  // the own picture, or the drawn letter of an account without one
  avatarUrls: AvatarUrls;
  avatarIsDefault: boolean;
  // may the account run the newsletters: always true for root, the right root gave for an admin,
  // false for a user (canManageNewslettersOf)
  canManageNewsletters: boolean;
  // may the account handle the money the way root does: always true for root, the right root gave
  // for an admin, false for a user (canManageMoneyOf)
  canManageMoney: boolean;
  locale?: string;
  phone?: string;
  reviews?: UserReviewResponseDto[];
  // GET /api/users/me: the chats of the support of the account, the latest first
  supportChats?: { id: string; createdAt: Date; closedAt: Date | null }[];
}

// public profile of any user: no email, role, verification, phone, rights of an admin or reviews
export type PublicUserProfileDto = Omit<
  UserResponseDto,
  | 'email'
  | 'isVerified'
  | 'reviews'
  | 'role'
  | 'phone'
  | 'locale'
  | 'canManageNewsletters'
  | 'canManageMoney'
>;

export interface AdminProfileOrderDto {
  id: number;
  status: OrderStatus;
  // where the order stands as to its statements: a delivered order may be fully returned
  returnStatus: ReturnStatus;
  // null for an admin without the right of the money
  total: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminProfileReviewDto {
  id: number;
  productId: number;
  rating: number | null;
  comment: string | null;
  upVotes: number;
  downVotes: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface AdminProfileFavoriteDto {
  id: number;
  productId: number;
  variantId: number;
  createdAt: Date;
}

export interface AdminProfileVoteDto {
  id: number;
  reviewId: number;
  action: 'up' | 'down';
  createdAt: Date;
}

export interface AdminProfileAccountLogDto {
  id: number;
  createdAt: Date;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AdminProfileConsentDto {
  id: number;
  documentId: number;
  kind: 'terms' | 'contract';
  version: number;
  title: string;
  // the order confirmed with this version; null for a consent of the user
  orderId: number | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
}

export type AdminProfileListsDto = {
  orders: AdminProfileOrderDto[];
  reviews: AdminProfileReviewDto[];
  favorites: AdminProfileFavoriteDto[];
  votes: AdminProfileVoteDto[];
  accountLog: AdminProfileAccountLogDto[];
  consents: AdminProfileConsentDto[];
};

// the profile an admin or root reads: everything but the password, the provider id and the id of
// the avatar file, the open chat of the user with an admin, and the lists asked for of the period
export type AdminUserProfileDto = PublicUserProfileDto &
  Pick<UserResponseDto, 'email' | 'role' | 'isVerified' | 'locale' | 'phone'> & {
    authProvider: AuthProvider;
    // only for a deleted account
    deletedAt?: Date;
    // root blocked the account: when, the reason of the list and the note of root
    blockedAt: Date | null;
    blockReason: string | null;
    blockNote: string | null;
    openChatThreadId: string | null;
    // the removals of the avatar by a moderator and the limit the rules set for them
    avatarRemovals: number;
    avatarRemovalsLimit: number;
    // the removals of the reviews of the account by a moderator and the limit for them
    reviewRemovals: number;
    reviewRemovalsLimit: number;
    // the statements of withdrawal and of return of the orders of the user, and the list that shows
    // them (GET /api/returns with the query)
    returns: {
      total: number;
      open: number;
      list: { path: '/api/returns'; query: { userId: string } };
    };
    period: { from: Date; to: Date };
  } & Partial<Pick<AdminProfileListsDto, ProfileList>>;

export type UserByIdResponseDto = PublicUserProfileDto | AdminUserProfileDto;

export interface UpdateMeBodyDto {
  name?: string;
  locale?: string;
  phone?: string;
  // a file in a form; in json only the empty value, which removes the avatar
  avatar?: MultipartFile | string;
}

export interface UpdateMeDto {
  userId: UserId;
  userRole: Role;

  name?: string;
  locale?: string;
  phone?: string;

  avatarUploaded?: UploadImageResult | null;
  // an empty avatar came: the avatar goes, its file after the commit
  removeAvatar?: boolean;
  log?: AvatarLogger;
}

// a moderator takes the avatar of another account away
export interface RemoveUserAvatarDto {
  actorId: UserId;
  actorRole: Role;
  userId: UserId;
  log: AvatarLogger;
}

export interface RemoveUserAvatarResponseDto {
  // false when the account had no avatar
  removed: boolean;
  // the removals by a moderator the account has, this one counted
  avatarRemovals: number;
  avatarRemovalsLimit: number;
}

// DELETE /api/users/:userId: root deletes the reviews of the account too, when the person asks
export interface DeleteUserByIdBodyDto {
  deleteReviews?: boolean;
}

export interface DeleteUserByIdDto {
  actorId: UserId;
  userId: UserId;
  deleteReviews?: boolean;
  // the steps after the database (the payment page, the avatar file, the mail) only log their failures
  log: AccountDeletionLogger;
}

export interface DeleteMeBodyDto {
  // a local account confirms the deletion with its password
  password?: string;
  // true goes on although the account has an order waiting for payment, paid or shipped
  confirmOpenOrders?: boolean;
  // true deletes the reviews of the account with it; without it they stay under the name Guest
  deleteReviews?: boolean;
}

export interface DeleteMeDto {
  userId: UserId;
  password?: string;
  confirmOpenOrders?: boolean;
  deleteReviews?: boolean;
  // the session of the request: an oauth account is confirmed by a login of this browser
  sessionId?: string;
  log: AccountDeletionLogger;
}
