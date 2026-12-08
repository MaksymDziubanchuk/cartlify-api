import { shopSettings } from '@config/shopSettings.js';
import type { Prisma } from '@prisma/client';

import { sendEmail } from '@routes/api/auth/services/helpers/sendEmail.helper.js';
import { buildAvatarRemovedTemplate } from '@services/email/templates/users/avatarRemoved.template.js';
import { fileStorage, isOwnFile } from '@providers/files/index.js';

// the avatar of an account taken away: by its owner through PATCH /api/users/me, or by a moderator
// through DELETE /api/users/:userId/avatar. A removal by a moderator is counted by the database with
// the removal itself (users.avatarRemovals, remove_user_avatar in db/05) and written to the journal
// of the admins (the action OTHER, the change of the field avatar to null); the journal goes after
// its term and is no count

export type AvatarLogger = { warn: (obj: unknown, msg?: string) => void };

// the change a removal by a moderator writes to the journal
export const avatarRemovalChange = (old: string | null) => ({
  field: 'avatar',
  old,
  new: null,
});

export async function countAvatarRemovals(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<number> {
  const row = await tx.user.findUnique({ where: { id: userId }, select: { avatarRemovals: true } });

  return row?.avatarRemovals ?? 0;
}

// the file of the avatar goes once the row is written; only a file of the folder of this
// environment (dev is restored from a copy of prod, its rows can point to the files of prod).
// It never throws: the avatar is gone from the profile already, a file left goes to the log
export async function deleteAvatarFile(publicId: string | null, log: AvatarLogger): Promise<void> {
  if (!isOwnFile(publicId)) return;

  try {
    await fileStorage.deleteImage(publicId);
  } catch (err) {
    log.warn({ err, publicId }, 'avatar file was not deleted');
  }
}

// tells the person which removal by a moderator this is; the avatar is gone already, so a mail
// that fails is only logged, with the id of the account and never its address
export async function sendAvatarRemovedEmail(
  args: {
    userId: number;
    to: string;
    userName: string | null;
    locale: string;
    removals: number;
    limit: number;
  },
  log: AvatarLogger,
): Promise<void> {
  try {
    const { subject, text, html } = buildAvatarRemovedTemplate({
      // the name of the shop the mail is from
      appName: shopSettings().shopName,
      removals: args.removals,
      limit: args.limit,
      userName: args.userName,
      locale: args.locale,
      logoUrl: shopSettings().logoUrl,
    });

    await sendEmail({
      mail: 'avatarRemoved',
      to: args.to,
      subject,
      text,
      html,
    });
  } catch (err) {
    log.warn({ err, userId: args.userId }, 'avatar removed mail was not sent');
  }
}
