import { FastifyInstance } from 'fastify';
import authGuard from '@middlewares/auth.js';
import requireMoneyManager, {
  namesAnyOf,
  requireMoneyManagerWhen,
} from '@middlewares/requireMoneyManager.js';
import requireRole from '@middlewares/requireRole.js';
import validateId from '@middlewares/validateId.js';
import { returnsSchema } from './returns.schemas.js';
import { returnsController } from './returns.controllers.js';

// what a parcel of a statement cost is money of the shop: a request that writes it is for root and an
// admin with the right of the money (decision 1 of the fourth check), whether it is written with the
// parcel, when the parcel is confirmed or when its goods are taken in. So is what the buyer paid the
// carrier, set from the receipt when the parcel is confirmed: the shop that pays the way back gives
// that sum back (PATCH /:returnId/shipments/:shipmentId has the whole guard already), so a parcel
// whose way back the shop pays is confirmed by root or an admin with the right
const parcelCost = requireMoneyManagerWhen(namesAnyOf(['cost', 'buyerPaid']));

// the statements of withdrawal and of return, for an admin or a root: make one, read it, take its
// goods in, confirm the proof of the buyer, give the money back; a root also records money sent
// outside the app and closes rows without a refund
export default async function returnsRouter(app: FastifyInstance) {
  app.get(
    '/',
    {
      config: { personalData: { kind: 'list', place: 'returns' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: returnsSchema.getReturnsSchema,
    },
    returnsController.getReturns,
  );
  app.post(
    '/',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT'])],
      schema: returnsSchema.postReturnSchema,
    },
    returnsController.postReturn,
  );
  app.get(
    '/:returnId',
    {
      config: { personalData: { kind: 'card', place: 'return' } },
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId')],
      schema: returnsSchema.getReturnSchema,
    },
    returnsController.getReturn,
  );
  app.post(
    '/:returnId/receive',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId'), parcelCost],
      schema: returnsSchema.postReceiveItemsSchema,
    },
    returnsController.postReceiveItems,
  );
  app.post(
    '/:returnId/refund',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('returnId'),
        requireMoneyManager,
      ],
      schema: returnsSchema.postRefundSchema,
    },
    returnsController.postRefund,
  );
  app.post(
    '/:returnId/refund/outside',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('returnId'),
      ],
      schema: returnsSchema.postRefundOutsideSchema,
    },
    returnsController.postRefundOutside,
  );
  // money the buyer gave the shop back outside the app for rows of the statement
  app.post(
    '/:returnId/money-received',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('returnId'),
      ],
      schema: returnsSchema.postMoneyReceivedSchema,
    },
    returnsController.postMoneyReceived,
  );
  // a sum of money the buyer gave back written wrong, corrected
  app.post(
    '/:returnId/money-received/:moneyLogId/correction',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('returnId'),
        validateId('moneyLogId'),
      ],
      schema: returnsSchema.postMoneyReceivedCorrectionSchema,
    },
    returnsController.postMoneyReceivedCorrection,
  );
  app.post(
    '/:returnId/close',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        requireMoneyManager,
        validateId('returnId'),
      ],
      schema: returnsSchema.postCloseSchema,
    },
    returnsController.postClose,
  );
  app.post(
    '/:returnId/shipments',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId'), parcelCost],
      schema: returnsSchema.postShipmentSchema,
    },
    returnsController.postShipment,
  );
  app.patch(
    '/:returnId/shipments/:shipmentId',
    {
      preHandler: [
        authGuard,
        requireRole(['ADMIN', 'ROOT']),
        validateId('returnId'),
        validateId('shipmentId'),
        requireMoneyManager,
      ],
      schema: returnsSchema.patchShipmentCostSchema,
    },
    returnsController.patchShipmentCost,
  );
  app.post(
    '/:returnId/proof/confirm',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId'), parcelCost],
      schema: returnsSchema.postConfirmProofSchema,
    },
    returnsController.postConfirmProof,
  );
  app.post(
    '/:returnId/accept',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId')],
      schema: returnsSchema.postAcceptSchema,
    },
    returnsController.postAccept,
  );
  app.post(
    '/:returnId/split',
    {
      preHandler: [authGuard, requireRole(['ADMIN', 'ROOT']), validateId('returnId')],
      schema: returnsSchema.postSplitSchema,
    },
    returnsController.postSplit,
  );
  // root takes back a result of the goods of a row set by mistake
  app.post(
    '/:returnId/items/:itemId/result-undo',
    {
      preHandler: [authGuard, requireRole(['ROOT']), validateId('returnId'), validateId('itemId')],
      schema: returnsSchema.postResultUndoSchema,
    },
    returnsController.postResultUndo,
  );
}
