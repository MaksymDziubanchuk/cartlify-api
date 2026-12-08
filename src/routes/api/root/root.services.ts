import { findAdmins } from './services/getAdmins.service.js';

import { addAdmin } from './services/addAdmin.service.js';

import { removeAdmin } from './services/deleteAdmin.service.js';

import { updateAdmin } from './services/updateAdmin.service.js';

import { resetAdminTwoFactor } from './services/resetTwoFactor.service.js';

import { getAccessLog } from './services/accessLog.service.js';

import { erasePerson } from './services/erasePerson.service.js';

export const rootServices = {
  findAdmins,
  addAdmin,
  updateAdmin,
  removeAdmin,
  resetAdminTwoFactor,
  getAccessLog,
  erasePerson,
};
