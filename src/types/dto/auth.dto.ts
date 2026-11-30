import type { ProviderAvatarLogger } from '@routes/api/auth/services/helpers/providerAvatar.helper.js';
import type { Email } from 'types/common.js';
import type { UserId } from 'types/ids.js';
import type { UserResponseDto } from './users.dto.js';
import type { Role } from 'types/user.js';

export interface LoginBodyDto {
  email: Email;
  password: string;
  rememberMe?: boolean;
  acceptedDocumentIds?: number[];
}

export interface LoginDto {
  email: Email;
  password: string;
  userId: UserId;
  role: Role;
  rememberMe?: boolean;
  ip?: string;
  userAgent?: string;
  // the versions in force the customer accepts at this login
  acceptedDocumentIds?: number[];
}

export type LoginResponseDto = UserResponseDto;

// the login with an account at a provider (src/providers/identity), the same for every provider:
// GET /oauth/<provider> starts it, GET /<provider>/callback finishes it
export interface OAuthStartDto {
  guestId: UserId;
  role: Role;
  // the versions of the terms and of the contract the page sent with the start of the login
  acceptedDocumentIds?: number[];
  // the box of the newsletter the page ticked: a new account the login makes is subscribed
  newsletter?: boolean;
  ip?: string;
  userAgent?: string;
}

export interface OAuthStartQueryDto {
  acceptedDocumentIds?: string;
  newsletter?: boolean;
}

export interface OAuthStartResponseDto {
  url: string;
}

export interface OAuthCallbackSuccessQueryDto {
  code: string;
  state: string;
}

export interface OAuthCallbackErrorQueryDto {
  error: string;
  error_description?: string;
  error_uri?: string;
  state?: string;
}

export type OAuthCallbackQueryDto = OAuthCallbackSuccessQueryDto | OAuthCallbackErrorQueryDto;

export interface OAuthCallbackDto {
  code: string;
  state: string;
  // who finishes the login: it must be the guest who started it
  guestId: UserId;
  role: Role;
  ip?: string;
  userAgent?: string;
  // the copy of the picture of a new account logs what it could not take
  log: ProviderAvatarLogger;
  // the language of the request (Accept-Language, src/helpers/locale.ts): a new account takes it
  // when the provider gives none the shop answers in
  requestLocale?: string;
}

export interface RegisterBodyDto {
  email: Email;
  password: string;
  userId: UserId;
  role: Role;
  name?: string;
  // a language the shop does not answer in, or the wrong shape, is dropped, not refused: the
  // account takes the language of the request instead, and with none the confirmation mail goes in
  // the language of the shop (src/helpers/locale.js)
  locale?: string;
  // the versions of the terms and of the contract in force the person accepts
  acceptedDocumentIds?: number[];
  // the box of the newsletter the form ticked: stored nowhere, it only puts a hint in the link of
  // the confirmation mail
  newsletter?: boolean;
  // the answer of the captcha, checked before the route runs (src/middlewares/requireCaptcha.ts)
  captchaToken: string;
}
export type RegisterDto = Omit<RegisterBodyDto, 'captchaToken'> & {
  // the language of the request (Accept-Language), for an account the body gives no language of
  requestLocale?: string;
};

export type RegisterResponseDto = UserResponseDto;

export interface ResendVerifyBodyDto {
  email: Email;
  // the answer of the captcha, checked before the route runs (src/middlewares/requireCaptcha.ts)
  captchaToken: string;
}

export type ResendVerifyDto = Omit<ResendVerifyBodyDto, 'captchaToken'>;

export interface VerifyEmailBodyDto {
  token: string;
  // the choice of the person on the page: subscribe the account once the email is confirmed
  newsletter?: boolean;
}

export interface VerifyEmailDto extends VerifyEmailBodyDto {
  // the guest of the browser that opens the link
  guestId?: string;
  // the address and the browser of the request, which the journal of a subscription keeps
  ip?: string | null;
  userAgent?: string | null;
}

export interface PasswordForgotBodyDto {
  email: Email;
  // the answer of the captcha, checked before the route runs (src/middlewares/requireCaptcha.ts)
  captchaToken: string;
}

export type PasswordForgotDto = Omit<PasswordForgotBodyDto, 'captchaToken'>;

export interface PasswordResetBodyDto {
  // the token of the link of the mail, which the page of the link reads after the # of the address
  token: string;
  newPassword: string;
}

export type PasswordResetDto = PasswordResetBodyDto;

export interface LogoutBodyDto {
  allDevices?: boolean;
}

export interface LogoutDto {
  // the signed-in user who logs out, the only one whose sessions may end
  userId: number;
  role: Role;
  refreshToken?: string;
  allDevices?: boolean;
}

export interface RefreshDto {
  refreshToken: string;
}

// GET /sessions, DELETE /sessions/:sessionId

export interface SessionItemDto {
  // the session, the same across its renewals
  id: string;
  // the user agent of the browser that opened it
  device: string | null;
  // when it was renewed last (or opened)
  lastUsedAt: Date;
  expiresAt: Date;
  // the session of this browser
  current: boolean;
}

export interface SessionsResponseDto {
  items: SessionItemDto[];
}

export interface SessionIdParamsDto {
  sessionId: string;
}

// POST /password/change

export interface PasswordChangeBodyDto {
  currentPassword: string;
  newPassword: string;
}

export interface CsrfTokenResponseDto {
  csrfToken: string;
}

// THE SECOND STEP OF THE LOGIN OF AN ADMIN OR ROOT

// 202 of a login: the password or the provider let an admin or root in, the second step is next
export interface TwoFactorRequiredResponseDto {
  // setup: the account has no authenticator app yet; code: a code of the app or a recovery code
  twoFactor: 'setup' | 'code';
  // an admin may trust the browser for 30 days, root may not
  canTrustDevice: boolean;
}

// the secret of a new app: the link of the QR code, and the secret to type by hand
export interface TwoFactorSecretResponseDto {
  otpauthUrl: string;
  secret: string;
}

export interface TwoFactorConfirmBodyDto {
  code: string;
  trustDevice?: boolean;
}

export interface TwoFactorVerifyBodyDto {
  code?: string;
  recoveryCode?: string;
  trustDevice?: boolean;
}

// the setup opened the session: the profile and the recovery codes, shown this once
export type TwoFactorSetupResponseDto = LoginResponseDto & { recoveryCodes: string[] };

export interface TwoFactorCodeBodyDto {
  code: string;
}

export interface TwoFactorProofBodyDto {
  code?: string;
  recoveryCode?: string;
}

export interface TwoFactorRecoveryCodesResponseDto {
  recoveryCodes: string[];
}

export interface TrustedDeviceDto {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  // the browser of this request
  current: boolean;
}

export interface TwoFactorStatusResponseDto {
  enabledAt: Date;
  recoveryCodesLeft: number;
  devices: TrustedDeviceDto[];
}

export interface TrustedDeviceParamsDto {
  deviceId: string;
}
