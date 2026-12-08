import type { ControllerRouter } from 'types/controller.js';
import { getOrderTaxDocumentPdf, getOrderTaxDocuments } from './services/taxDocuments.service.js';
import type {
  OrderTaxDocumentsResponseDto,
  PostReceiptConfirmationBodyDto,
  ParcelsBodyDto,
  ParcelsBulkResultDto,
  ParcelsDraftDto,
  ParcelsResultDto,
  OrderCarriersDto,
  DeliveryOptionsBodyDto,
  DeliveryOptionsResponseDto,
  GetCurrentOrderDto,
  CurrentAddItemBodyDto,
  CurrentAddItemDto,
  CurrentItemIdParamsDto,
  CurrentUpdateItemBodyDto,
  CurrentUpdateItemDto,
  CurrentDeleteItemDto,
  ConfirmCurrentOrderBodyDto,
  ConfirmCurrentOrderDto,
  GetOrdersQueryDto,
  FindOrdersDto,
  GetOrdersResponseDto,
  GetOrderByIdParamsDto,
  FindOrderByIdDto,
  UpdateOrderStatusParamsDto,
  UpdateOrderStatusBodyDto,
  UpdateOrderStatusDto,
  RecordSendBodyDto,
  RecordSendDto,
  StepParcelBodyDto,
  StepParcelDto,
  OrderResponseDto,
  OrderItemParamsDto,
  UpdateShipmentParamsDto,
  UpdateShipmentBodyDto,
  UpdateOrderDeliveryBodyDto,
  UpdateOrdersStatusBodyDto,
  UpdateOrdersStatusResponseDto,
  WithdrawBodyDto,
  ReturnProofBodyDto,
  ReturnProofParamsDto,
  DecideOrderHoldBodyDto,
  DecideOrderHoldParamsDto,
  RecordCarrierMoneyBodyDto,
  OrderMoneyLineParamsDto,
  CorrectCarrierMoneyBodyDto,
} from 'types/dto/orders.dto.js';
import type { UserEntity } from 'types/user.js';
import pickDefined from '@helpers/parameterNormalize.js';
import { ordersServices } from './orders.services.js';
import {
  assertStaff,
  createParcels,
  createParcelsOf,
  orderCarriers,
  parcelCustomsInvoice,
  parcelsDraft,
} from './services/parcels.service.js';
import {
  confirmParcelVoid,
  confirmUnkeptParcel,
  voidOrderParcels,
} from './services/voidParcels.service.js';
import { cancelReserve, type ReserveCancelResult } from './services/reserveCancel.service.js';
import {
  clearBouncedMails,
  listBouncedMails,
  type BouncedMailItem,
} from './services/bouncedMails.service.js';
import { confirmReceiptByHand } from './services/receipts.service.js';

const getCurrentOrder: ControllerRouter<{}, {}, {}, OrderResponseDto> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const args = pickDefined<GetCurrentOrderDto>({ actorId, actorRole }, {});

  const result = await ordersServices.getCurrent(args);
  return reply.code(200).send(result);
};

const postCurrentItems: ControllerRouter<{}, CurrentAddItemBodyDto, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { variantId, quantity } = req.body;

  const args = pickDefined<CurrentAddItemDto>(
    { actorId, actorRole, variantId, quantity },
    { orderId: undefined },
  );

  const result = await ordersServices.addCurrentItem(args);
  return reply.code(200).send(result);
};

const patchCurrentItems: ControllerRouter<
  CurrentItemIdParamsDto,
  CurrentUpdateItemBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const itemId = Number(req.params.itemId);
  const { quantity } = req.body;

  const args = pickDefined<CurrentUpdateItemDto>(
    { actorId, actorRole, itemId, quantity },
    { orderId: undefined },
  );

  const result = await ordersServices.updateCurrentItem(args);
  return reply.code(200).send(result);
};

const deleteCurrentItems: ControllerRouter<
  CurrentItemIdParamsDto,
  {},
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const itemId = Number(req.params.itemId);

  const args = pickDefined<CurrentDeleteItemDto>(
    { actorId, actorRole, itemId },
    { orderId: undefined },
  );

  const result = await ordersServices.deleteCurrentItem(args);
  return reply.code(200).send(result);
};

const postConfirm: ControllerRouter<{}, ConfirmCurrentOrderBodyDto, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { orderId, delivery, expectedItemsTotal, expectedDeliveryPrice, invoice } = req.body;

  const args = pickDefined<ConfirmCurrentOrderDto>(
    { actorId, actorRole, orderId, expectedItemsTotal, expectedDeliveryPrice, log: req.log },
    { delivery, invoice },
  );

  const result = await ordersServices.confirmOrder(args);
  return reply.code(200).send(result);
};

// the parcels of an order of a carrier of the delivery provider
type OrderParams = { orderId: string };

const getParcelsDraft: ControllerRouter<OrderParams, {}, {}, ParcelsDraftDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await parcelsDraft({ actorId, actorRole, orderId: Number(req.params.orderId) });
  return reply.code(200).send(result);
};

const getOrderCarriers: ControllerRouter<OrderParams, {}, {}, OrderCarriersDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await orderCarriers(
    { actorId, actorRole, orderId: Number(req.params.orderId) },
    req.log,
  );
  return reply.code(200).send(result);
};

const postParcels: ControllerRouter<OrderParams, ParcelsBodyDto, {}, ParcelsResultDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await createParcels(
    { actorId, actorRole, orderId: Number(req.params.orderId), body: req.body ?? undefined },
    req.log,
  );
  return reply.code(200).send(result);
};

const postParcelsBulk: ControllerRouter<
  {},
  { orderIds: number[] },
  {},
  ParcelsBulkResultDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await createParcelsOf(
    { actorId, actorRole, orderIds: req.body.orderIds },
    req.log,
  );
  return reply.code(200).send(result);
};

const postParcelsVoid: ControllerRouter<
  OrderParams,
  { shipmentId?: number } | undefined,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await voidOrderParcels(
    {
      actorId,
      actorRole,
      orderId: Number(req.params.orderId),
      ...(req.body?.shipmentId === undefined ? {} : { shipmentId: req.body.shipmentId }),
    },
    req.log,
  );
  return reply.code(200).send(result);
};

const postParcelVoidConfirmation: ControllerRouter<
  { orderId: string; shipmentId: string },
  {},
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await confirmParcelVoid({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    shipmentId: Number(req.params.shipmentId),
  });
  return reply.code(200).send(result);
};

// POST /api/orders/:orderId/unkept-parcels/:parcelId/confirmation
const postUnkeptParcelConfirmation: ControllerRouter<
  { orderId: string; parcelId: string },
  {},
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await confirmUnkeptParcel({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    parcelId: req.params.parcelId,
  });
  return reply.code(200).send(result);
};

// GET /api/orders/bounced-mails: the mails of the buyers that did not arrive
const getBouncedMails: ControllerRouter<
  {},
  {},
  { orderId?: number; from?: string; page?: number; limit?: number },
  { items: BouncedMailItem[]; total: number; page: number; limit: number }
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await listBouncedMails(
    { actorId, actorRole },
    {
      ...(req.query.orderId !== undefined ? { orderId: req.query.orderId } : {}),
      ...(req.query.from !== undefined ? { from: req.query.from } : {}),
      page: req.query.page ?? 1,
      limit: req.query.limit ?? 20,
    },
  );
  return reply.code(200).send(result);
};

// DELETE /api/orders/:orderId/bounced-mails: the admin reached the buyer another way
const deleteBouncedMails: ControllerRouter<{ orderId: string }, {}, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await clearBouncedMails({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
  });
  return reply.code(200).send(result);
};

// POST /api/orders/:orderId/reserve-cancel: the reserve of an order that waits for its payment ends
const postReserveCancel: ControllerRouter<
  { orderId: string },
  {},
  {},
  ReserveCancelResult
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  assertStaff(actorRole);
  const result = await cancelReserve({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    log: req.log,
  });
  return reply.code(200).send(result);
};

// GET /api/orders/:orderId/shipments/:shipmentId/customs-invoice: the commercial invoice of a parcel
// with the tax number of the shop, to print
const getParcelCustomsInvoice: ControllerRouter<
  { orderId: string; shipmentId: string },
  {},
  {},
  Buffer
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { pdf, fileName } = await parcelCustomsInvoice(
    {
      actorId,
      actorRole,
      orderId: Number(req.params.orderId),
      shipmentId: Number(req.params.shipmentId),
    },
    req.log,
  );
  return reply
    .code(200)
    .header('content-type', 'application/pdf')
    .header(
      'content-disposition',
      `attachment; filename="${fileName.replace(/[^A-Za-z0-9_.-]/g, '_')}"`,
    )
    .send(pdf);
};

// the ways the cart goes to an address, with their prices
const postDeliveryOptions: ControllerRouter<
  {},
  DeliveryOptionsBodyDto,
  {},
  DeliveryOptionsResponseDto
> = async (req, reply) => {
  const { id: actorId } = req.user as UserEntity;

  const result = await ordersServices.deliveryOptions({ actorId, body: req.body, log: req.log });
  return reply.code(200).send(result);
};

const getOrders: ControllerRouter<{}, {}, GetOrdersQueryDto, GetOrdersResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const {
    limit,
    cursor,
    status,
    statuses,
    returnStatuses,
    confirmed,
    paidFrom,
    paidTo,
    updatedFrom,
    updatedTo,
    productId,
    variantId,
    userId,
    q,
    format,
    deliveryMethod,
    country,
    carrier,
    shippedWithoutNumber,
    deliveryCharged,
    withoutWeight,
    shippingCostMissing,
    shippedTo,
    holds,
    fraudWarnedFrom,
    receipts,
    receiptsMadeTo,
    parcels,
    parcelsMadeTo,
    pickups,
    sortBy,
    sortDir,
  } = req.query;

  const args = pickDefined<FindOrdersDto>(
    {
      actorId,
      actorRole,
      limit: limit ?? 20,
    },
    {
      // the sort the request names; without one the service takes the one of its filters
      sortBy,
      sortDir,
      cursor,
      status,
      statuses,
      returnStatuses,
      confirmed,
      // the schema let through date-times only
      paidFrom: paidFrom ? new Date(paidFrom) : undefined,
      paidTo: paidTo ? new Date(paidTo) : undefined,
      updatedFrom: updatedFrom ? new Date(updatedFrom) : undefined,
      updatedTo: updatedTo ? new Date(updatedTo) : undefined,
      productId,
      variantId,
      userId,
      q,
      format,
      deliveryMethod,
      country,
      carrier,
      shippedWithoutNumber,
      deliveryCharged,
      withoutWeight,
      shippingCostMissing,
      shippedTo: shippedTo ? new Date(shippedTo) : undefined,
      holds,
      fraudWarnedFrom: fraudWarnedFrom ? new Date(fraudWarnedFrom) : undefined,
      receipts,
      receiptsMadeTo: receiptsMadeTo ? new Date(receiptsMadeTo) : undefined,
      parcels,
      parcelsMadeTo: parcelsMadeTo ? new Date(parcelsMadeTo) : undefined,
      pickups,
    },
  );

  // every order of the filters as a file for the courier
  if (format === 'csv') {
    const file = await ordersServices.findOrdersCsv(args);
    return reply
      .code(200)
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file.fileName}"`)
      .send(file.body as never);
  }

  const result = await ordersServices.findOrders(args);
  return reply.code(200).send(result);
};

// one step of shipping for many orders, each in a transaction of its own
const postOrdersStatus: ControllerRouter<
  {},
  UpdateOrdersStatusBodyDto,
  {},
  UpdateOrdersStatusResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.updateOrdersStatus(
    { actorId, actorRole, orders: req.body.orders, status: req.body.status },
    req.log,
  );
  return reply.code(200).send(result);
};

// GET /api/orders/:orderId/documents: the tax documents of the order
const getDocuments: ControllerRouter<
  GetOrderByIdParamsDto,
  {},
  {},
  OrderTaxDocumentsResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await getOrderTaxDocuments({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
  });
  return reply.code(200).send(result);
};

// POST /api/orders/:orderId/documents/:documentId/receipt-confirmation: a receipt the admin
// registered by hand at the fiscal service
const confirmReceipt: ControllerRouter<
  GetOrderByIdParamsDto & { documentId: string },
  PostReceiptConfirmationBodyDto,
  {},
  OrderTaxDocumentsResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const result = await confirmReceiptByHand({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    documentId: Number(req.params.documentId),
    number: req.body.number.trim(),
    url: req.body.url ?? null,
    log: req.log,
  });
  return reply.code(200).send(result);
};

// GET /api/orders/:orderId/documents/:documentId/pdf: the PDF of an invoice or a credit note
const getDocumentPdf: ControllerRouter<
  GetOrderByIdParamsDto & { documentId: string },
  {},
  {},
  Buffer
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { pdf, fileName } = await getOrderTaxDocumentPdf({
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    documentId: Number(req.params.documentId),
  });
  return reply
    .code(200)
    .header('content-type', 'application/pdf')
    .header(
      'content-disposition',
      `attachment; filename="${fileName.replace(/[^A-Za-z0-9_.-]/g, '_')}"`,
    )
    .send(pdf);
};

const getOrderById: ControllerRouter<GetOrderByIdParamsDto, {}, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);

  const args = pickDefined<FindOrderByIdDto>({ actorId, actorRole, orderId }, {});

  const result = await ordersServices.findById(args);
  return reply.code(200).send(result);
};

const putOrderStatus: ControllerRouter<
  UpdateOrderStatusParamsDto,
  UpdateOrderStatusBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);
  const { status, from, deliveredAt } = req.body;

  const args = pickDefined<UpdateOrderStatusDto>(
    { actorId, actorRole, orderId, status, from },
    { deliveredAt, bulk: undefined },
  );

  const result = await ordersServices.updateOrderStatus(args, req.log);
  return reply.code(200).send(result);
};

// POST /api/orders/:orderId/shipments: the send by hand of a paid manual order
const postSend: ControllerRouter<
  UpdateOrderStatusParamsDto,
  RecordSendBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.recordSend(
    pickDefined<RecordSendDto>(
      { actorId, actorRole, orderId: Number(req.params.orderId) },
      { shipments: req.body?.shipments },
    ),
    req.log,
  );
  return reply.code(200).send(result);
};

// POST /api/orders/:orderId/shipments/:shipmentId/state: a step of a parcel to the buyer
const postParcelState: ControllerRouter<
  UpdateShipmentParamsDto,
  StepParcelBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const { from, state, deliveredAt } = req.body;

  const result = await ordersServices.stepParcel(
    pickDefined<StepParcelDto>(
      {
        actorId,
        actorRole,
        orderId: Number(req.params.orderId),
        shipmentId: Number(req.params.shipmentId),
        from,
        state,
      },
      { deliveredAt },
    ),
    req.log,
  );
  return reply.code(200).send(result);
};

// what the shop pays the carrier and the details of a send
const postCarrierMoney: ControllerRouter<
  UpdateShipmentParamsDto,
  RecordCarrierMoneyBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.recordCarrierMoney({
    ...req.body,
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    shipmentId: Number(req.params.shipmentId),
  });
  return reply.code(200).send(result);
};

const postCarrierMoneyCorrection: ControllerRouter<
  OrderMoneyLineParamsDto,
  CorrectCarrierMoneyBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.correctCarrierMoney({
    ...req.body,
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    moneyLogId: Number(req.params.moneyLogId),
  });
  return reply.code(200).send(result);
};

const patchShipment: ControllerRouter<
  UpdateShipmentParamsDto,
  UpdateShipmentBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.updateShipment(
    {
      actorId,
      actorRole,
      orderId: Number(req.params.orderId),
      shipmentId: Number(req.params.shipmentId),
      changes: req.body,
    },
    req.log,
  );
  return reply.code(200).send(result);
};

// root decides on what holds a paid order
const postHoldDecision: ControllerRouter<
  DecideOrderHoldParamsDto,
  DecideOrderHoldBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.decideOrderHold(
    {
      actorId,
      actorRole,
      orderId: Number(req.params.orderId),
      reason: req.params.reason,
      decision: req.body.decision,
      note: req.body.note,
    },
    req.log,
  );
  return reply.code(200).send(result);
};

// an admin corrects where a paid order goes
const patchOrderDelivery: ControllerRouter<
  GetOrderByIdParamsDto,
  UpdateOrderDeliveryBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.updateOrderDelivery(
    { actorId, actorRole, orderId: Number(req.params.orderId), changes: req.body, log: req.log },
    req.log,
  );
  return reply.code(200).send(result);
};

// items of an own order that lost its reservation (unconfirmed), the same as the cart items
const postOrderItems: ControllerRouter<
  GetOrderByIdParamsDto,
  CurrentAddItemBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);
  const { variantId, quantity } = req.body;

  const args = pickDefined<CurrentAddItemDto>(
    { actorId, actorRole, variantId, quantity },
    { orderId },
  );

  const result = await ordersServices.addCurrentItem(args);
  return reply.code(200).send(result);
};

const patchOrderItems: ControllerRouter<
  OrderItemParamsDto,
  CurrentUpdateItemBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);
  const { quantity } = req.body;

  const args = pickDefined<CurrentUpdateItemDto>(
    { actorId, actorRole, itemId, quantity },
    { orderId },
  );

  const result = await ordersServices.updateCurrentItem(args);
  return reply.code(200).send(result);
};

const deleteOrderItems: ControllerRouter<OrderItemParamsDto, {}, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);
  const itemId = Number(req.params.itemId);

  const args = pickDefined<CurrentDeleteItemDto>({ actorId, actorRole, itemId }, { orderId });

  const result = await ordersServices.deleteCurrentItem(args);
  return reply.code(200).send(result);
};

const postCancelPayment: ControllerRouter<GetOrderByIdParamsDto, {}, {}, OrderResponseDto> = async (
  req,
  reply,
) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;
  const orderId = Number(req.params.orderId);

  const result = await ordersServices.cancelOrderPayment({ actorId, actorRole, orderId }, req.log);
  return reply.code(200).send(result);
};

const postWithdrawal: ControllerRouter<
  GetOrderByIdParamsDto,
  WithdrawBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.withdrawFromOrder({
    ...req.body,
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    log: req.log,
  });
  return reply.code(201).send(result);
};

const postReturnProof: ControllerRouter<
  ReturnProofParamsDto,
  ReturnProofBodyDto,
  {},
  OrderResponseDto
> = async (req, reply) => {
  const { id: actorId, role: actorRole } = req.user as UserEntity;

  const result = await ordersServices.provideReturnProof({
    ...req.body,
    actorId,
    actorRole,
    orderId: Number(req.params.orderId),
    returnId: Number(req.params.returnId),
    log: req.log,
  });
  return reply.code(200).send(result);
};

export const ordersController = {
  getDocuments,
  getDocumentPdf,
  confirmReceipt,
  getCurrentOrder,
  postCurrentItems,
  patchCurrentItems,
  deleteCurrentItems,
  postConfirm,
  postDeliveryOptions,
  getParcelsDraft,
  getOrderCarriers,
  postParcels,
  postParcelsBulk,
  postParcelsVoid,
  postParcelVoidConfirmation,
  postUnkeptParcelConfirmation,
  getBouncedMails,
  deleteBouncedMails,
  postReserveCancel,
  getParcelCustomsInvoice,

  getOrders,
  getOrderById,
  putOrderStatus,
  postOrdersStatus,
  postSend,
  postParcelState,
  patchShipment,
  postCarrierMoney,
  postCarrierMoneyCorrection,
  patchOrderDelivery,
  postHoldDecision,

  postOrderItems,
  patchOrderItems,
  deleteOrderItems,
  postCancelPayment,
  postWithdrawal,
  postReturnProof,
};
