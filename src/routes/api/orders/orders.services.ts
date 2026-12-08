import { getCurrent } from './services/getCurrent.service.js';

import { addCurrentItem } from './services/addCurrentItem.service.js';

import { updateCurrentItem } from './services/updateCurrentItem.service.js';

import { deleteCurrentItem } from './services/deleteCurrentItem.service.js';

import { confirmOrder } from './services/confirmOrder.service.js';
import { deliveryOptions } from './services/deliveryOptions.service.js';

import { findOrders, findOrdersCsv } from './services/findOrders.service.js';

import { findById } from './services/findById.service.js';

import { updateOrderStatus } from './services/updateOrderStatus.service.js';

import { updateOrdersStatus } from './services/updateOrdersStatus.service.js';

import { recordSend } from './services/recordSend.service.js';
import { stepParcel } from './services/stepParcel.service.js';

import { updateShipment } from './services/updateShipment.service.js';
import { recordCarrierMoney } from './services/recordCarrierMoney.service.js';
import { correctCarrierMoney } from './services/correctCarrierMoney.service.js';

import { updateOrderDelivery } from './services/updateOrderDelivery.service.js';

import { cancelOrderPayment } from './services/cancelOrderPayment.service.js';

import { withdrawFromOrder } from './services/withdrawFromOrder.service.js';

import { provideReturnProof } from './services/provideReturnProof.service.js';

import { decideOrderHold } from './services/decideOrderHold.service.js';

export const ordersServices = {
  getCurrent,
  addCurrentItem,
  updateCurrentItem,
  deleteCurrentItem,
  confirmOrder,
  deliveryOptions,

  findOrders,
  findOrdersCsv,
  findById,
  updateOrderStatus,
  updateOrdersStatus,
  recordSend,
  stepParcel,
  updateShipment,
  recordCarrierMoney,
  correctCarrierMoney,
  updateOrderDelivery,

  cancelOrderPayment,
  withdrawFromOrder,
  provideReturnProof,
  decideOrderHold,
};
