import { FastifyInstance } from 'fastify';
import authGuard from '@middlewares/auth.js';
import requireMoneyManager, {
  namesAnyOf,
  requireMoneyManagerWhen,
} from '@middlewares/requireMoneyManager.js';
import requireRole from '@middlewares/requireRole.js';
import validateId from '@middlewares/validateId.js';
import { requestLimits } from '../../../plugins/requestLimits.js';
import { ordersSchema } from './orders.schemas.js';
import { ordersController } from './orders.controllers.js';

// what a send cost is money of the shop: a request that writes it is for root and an admin with the
// right of the money (decision 1 of the fourth check); the details of the send are any admin's
const sendCost = requireMoneyManagerWhen(namesAnyOf(['cost']));
// a send by hand that writes what the shop pays the carrier (the cost of a parcel, a line of the
// money journal when it is above 0) changes what the shop owes the carrier: money of the shop too; a
// send without a cost is any admin's
const sendCostRecorded = requireMoneyManagerWhen(
  namesAnyOf(['cost'], (_key, value) => value !== null && value !== 0),
);

export default async function ordersRouter(app: FastifyInstance) {
  app.get(
    '/current',
    {
      preHandler: [authGuard, requireRole(['USER'])],
      schema: ordersSchema.getCurrentOrderSchema,
    },
    ordersController.getCurrentOrder,
  );

  app.post(
    '/current/items',
    {
      preHandler: [authGuard, requireRole(['USER'])],
      schema: ordersSchema.postCurrentItemsSchema,
    },
    ordersController.postCurrentItems,
  );

  app.patch(
    '/current/items/:itemId',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('itemId')],
      schema: ordersSchema.patchCurrentItemsSchema,
    },
    ordersController.patchCurrentItems,
  );

  app.delete(
    '/current/items/:itemId',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('itemId')],
      schema: ordersSchema.deleteCurrentItemsSchema,
    },
    ordersController.deleteCurrentItems,
  );

  app.post(
    '/current/delivery-options',
    {
      preHandler: [authGuard, requireRole(['USER']), ...requestLimits.deliveryPrices],
      schema: ordersSchema.postDeliveryOptionsSchema,
    },
    ordersController.postDeliveryOptions,
  );

  // the parcels of an order of a carrier of the delivery provider: the staff
  app.get(
    '/:orderId/parcels/draft',
    {
      config: { personalData: { kind: 'card', place: 'parcel_draft' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.getParcelsDraftSchema,
    },
    ordersController.getParcelsDraft,
  );

  app.get(
    '/:orderId/carriers',
    {
      config: { personalData: { kind: 'none', why: 'the carriers for the order, no address' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.getOrderCarriersSchema,
    },
    ordersController.getOrderCarriers,
  );

  app.post(
    '/:orderId/parcels',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.postParcelsSchema,
    },
    ordersController.postParcels,
  );

  app.post(
    '/parcels',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: ordersSchema.postParcelsBulkSchema,
    },
    ordersController.postParcelsBulk,
  );

  app.post(
    '/:orderId/parcels/void',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.postParcelsVoidSchema,
    },
    ordersController.postParcelsVoid,
  );

  app.post(
    '/:orderId/shipments/:shipmentId/void-confirmation',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('orderId'),
        validateId('shipmentId'),
      ],
      schema: ordersSchema.postParcelVoidConfirmationSchema,
    },
    ordersController.postParcelVoidConfirmation,
  );

  // an admin cancels the reserve of an order that waits for its payment (a variant of it was taken
  // out of sale): the order goes back to the cart, its payment page closes
  app.post(
    '/:orderId/reserve-cancel',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.postReserveCancelSchema,
    },
    ordersController.postReserveCancel,
  );

  // the mails of the buyers that did not arrive, each apart (the list of the alert
  // buyer_mails_bounced), and the admin who reached a buyer another way
  app.get(
    '/bounced-mails',
    {
      config: {
        personalData: {
          kind: 'none',
          why: 'the kinds of the mails that did not arrive and the text of the provider, no address',
        },
      },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: ordersSchema.getBouncedMailsSchema,
    },
    ordersController.getBouncedMails,
  );

  app.delete(
    '/:orderId/bounced-mails',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.deleteBouncedMailsSchema,
    },
    ordersController.deleteBouncedMails,
  );

  // a label the shop could not keep, cancelled by the admin in the dashboard of its carrier
  app.post(
    '/:orderId/unkept-parcels/:parcelId/confirmation',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.postUnkeptParcelConfirmationSchema,
    },
    ordersController.postUnkeptParcelConfirmation,
  );

  // the commercial invoice of a parcel with the tax number of the shop, to print (docs/taxes.md)
  app.get(
    '/:orderId/shipments/:shipmentId/customs-invoice',
    {
      config: { personalData: { kind: 'card', place: 'customs_invoice' } },
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('orderId'),
        validateId('shipmentId'),
      ],
      schema: ordersSchema.getParcelCustomsInvoiceSchema,
    },
    ordersController.getParcelCustomsInvoice,
  );

  app.post(
    '/current/confirm',
    {
      preHandler: [authGuard, requireRole(['USER']), ...requestLimits.deliveryPrices],
      schema: ordersSchema.postCurrentConfirmSchema,
    },
    ordersController.postConfirm,
  );

  app.get(
    '/',
    {
      config: { personalData: { kind: 'list', place: 'orders' }, moneyList: true },
      preHandler: [authGuard, requireRole(['USER', 'ADMIN', 'ROOT'])],
      schema: ordersSchema.getOrdersSchema,
    },
    ordersController.getOrders,
  );

  app.get(
    '/:orderId',
    {
      config: { personalData: { kind: 'card', place: 'order' } },
      preHandler: [authGuard, requireRole(['USER', 'ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.getOrderByIdSchema,
    },
    ordersController.getOrderById,
  );

  // the tax documents of the order and the PDF of an invoice or a credit note (docs/taxes.md)
  app.get(
    '/:orderId/documents',
    {
      config: { personalData: { kind: 'card', place: 'tax_documents' } },
      preHandler: [authGuard, requireRole(['USER', 'ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.getOrderDocumentsSchema,
    },
    ordersController.getDocuments,
  );
  app.get(
    '/:orderId/documents/:documentId/pdf',
    {
      config: { personalData: { kind: 'card', place: 'tax_document' } },
      preHandler: [
        authGuard,
        requireRole(['USER', 'ADMIN', 'ROOT']),
        validateId('orderId'),
        validateId('documentId'),
      ],
      schema: ordersSchema.getOrderDocumentPdfSchema,
    },
    ordersController.getDocumentPdf,
  );
  // a fiscal receipt root or a money admin registered by hand at the fiscal service
  app.post(
    '/:orderId/documents/:documentId/receipt-confirmation',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('orderId'),
        validateId('documentId'),
      ],
      schema: ordersSchema.postReceiptConfirmationSchema,
    },
    ordersController.confirmReceipt,
  );

  // the steps of a pickup: ready, collected, and one step back of each
  app.post(
    '/status',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: ordersSchema.postOrdersStatusSchema,
    },
    ordersController.postOrdersStatus,
  );

  app.patch(
    '/:orderId/status',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.patchOrderStatusSchema,
    },
    ordersController.putOrderStatus,
  );

  // the send by hand of a paid manual order: its parcels, the order follows them to shipped
  app.post(
    '/:orderId/shipments',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('orderId'),
        sendCostRecorded,
      ],
      schema: ordersSchema.postSendSchema,
    },
    ordersController.postSend,
  );

  // a step of a parcel to the buyer: delivered by hand, and back; the order follows its parcels
  app.post(
    '/:orderId/shipments/:shipmentId/state',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('orderId'),
        validateId('shipmentId'),
      ],
      schema: ordersSchema.postParcelStateSchema,
    },
    ordersController.postParcelState,
  );

  // what the shop pays the carrier, the details of a send
  app.patch(
    '/:orderId/shipments/:shipmentId',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('orderId'),
        validateId('shipmentId'),
        sendCost,
      ],
      schema: ordersSchema.patchShipmentSchema,
    },
    ordersController.patchShipment,
  );

  // money a carrier paid the shop for a send it lost or damaged
  app.post(
    '/:orderId/shipments/:shipmentId/carrier-money',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('orderId'),
        validateId('shipmentId'),
      ],
      schema: ordersSchema.postCarrierMoneySchema,
    },
    ordersController.postCarrierMoney,
  );
  // a sum of money a carrier paid written wrong, corrected
  app.post(
    '/:orderId/carrier-money/:moneyLogId/correction',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('orderId'),
        validateId('moneyLogId'),
      ],
      schema: ordersSchema.postCarrierMoneyCorrectionSchema,
    },
    ordersController.postCarrierMoneyCorrection,
  );

  // root decides on what holds a paid order from its sending and is root's to let go
  app.post(
    '/:orderId/holds/:reason/decision',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('orderId'),
      ],
      schema: ordersSchema.postHoldDecisionSchema,
    },
    ordersController.postHoldDecision,
  );

  // where a paid order goes, corrected by an admin until it is sent
  app.patch(
    '/:orderId/delivery',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('orderId')],
      schema: ordersSchema.patchOrderDeliverySchema,
    },
    ordersController.patchOrderDelivery,
  );

  // items of an own order that lost its reservation (unconfirmed)
  app.post(
    '/:orderId/items',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('orderId')],
      schema: ordersSchema.postOrderItemsSchema,
    },
    ordersController.postOrderItems,
  );

  app.patch(
    '/:orderId/items/:itemId',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('orderId'), validateId('itemId')],
      schema: ordersSchema.patchOrderItemsSchema,
    },
    ordersController.patchOrderItems,
  );

  app.delete(
    '/:orderId/items/:itemId',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('orderId'), validateId('itemId')],
      schema: ordersSchema.deleteOrderItemsSchema,
    },
    ordersController.deleteOrderItems,
  );

  // the buyer withdraws from the contract, and tells how they sent the goods back
  app.post(
    '/:orderId/withdrawal',
    {
      preHandler: [
        authGuard,
        requireRole(['USER']),
        validateId('orderId'),
        ...requestLimits.withdrawal,
      ],
      // a withdrawal from the whole order may come without a body
      preValidation: async (req) => {
        if (req.body === undefined || req.body === null) (req as any).body = {};
      },
      schema: ordersSchema.postWithdrawalSchema,
    },
    ordersController.postWithdrawal,
  );

  app.post(
    '/:orderId/returns/:returnId/proof',
    {
      preHandler: [
        authGuard,
        requireRole(['USER']),
        validateId('orderId'),
        validateId('returnId'),
        ...requestLimits.proof,
      ],
      schema: ordersSchema.postReturnProofSchema,
    },
    ordersController.postReturnProof,
  );

  app.post(
    '/:orderId/cancel-payment',
    {
      preHandler: [authGuard, requireRole(['USER']), validateId('orderId')],
      schema: ordersSchema.postCancelPaymentSchema,
    },
    ordersController.postCancelPayment,
  );
}
