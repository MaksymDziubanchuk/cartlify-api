import { findUsers } from './services/findUsers.service.js';
import { removeUserAvatar } from './services/removeUserAvatar.service.js';
import { exportPerson } from './services/exportPerson.service.js';
import { findMe, beginAvatarUpload, updateMe } from './services/ownProfile.service.js';
import { findById } from './services/findById.service.js';
import { deleteUserById, deleteMe } from './services/deleteUser.service.js';

export const usersServices = {
  findUsers,
  removeUserAvatar,
  findMe,
  beginAvatarUpload,
  updateMe,
  findById,
  deleteUserById,
  deleteMe,
  exportPerson,
};
