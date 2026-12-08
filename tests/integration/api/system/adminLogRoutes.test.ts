import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { declaredRoutes } from '../../../../src/plugins/personAccess.plugin.js';

import { startApp, stopApp } from '../../../helpers/app.js';

// Every route an admin or root changes data with writes a line of the admin log (docs/journals.md),
// or is named here with why it writes none. A new route of the staff that changes data is not in
// the list and fails here: whoever adds it decides, and the tests of its module check its line. The
// routes of the characteristics and of the newsletters an admin runs have their guards on the
// plugin of the module, so they are named by their path

const WRITES: Record<string, string> = {
  'PUT /api/admin/alerts/subscriptions/:kind': 'none: the own settings of the alerts of the person',
  'DELETE /api/admin/alerts/subscriptions/:kind':
    'none: the own settings of the alerts of the person',
  'PUT /api/admin/alerts/subscriptions/:kind/threshold':
    'none: the own settings of the alerts of the person',
  'DELETE /api/admin/alerts/subscriptions/:kind/threshold':
    'none: the own settings of the alerts of the person',
  'PUT /api/admin/alerts/subscriptions/:kind/mail':
    'none: the own settings of the alerts of the person',
  'PUT /api/admin/alerts/digest': 'none: the own settings of the alerts of the person',
  'PUT /api/admin/alerts/seen/:kind': 'none: what the person saw of an alert, kept in redis',
  'PUT /api/admin/alerts/dismissals/:kind/:id':
    'none: a case of an alert the person put aside, kept in redis',
  'DELETE /api/admin/alerts/dismissals/:kind/:id':
    'none: a case of an alert the person put aside, kept in redis',
  'POST /api/admin/attribute-groups': 'admin log',
  'PUT /api/admin/attribute-groups/order': 'admin log',
  'PATCH /api/admin/attribute-groups/:groupId': 'admin log',
  'DELETE /api/admin/attribute-groups/:groupId': 'admin log',
  'PUT /api/admin/attribute-groups/:groupId/attributes/order': 'admin log',
  'POST /api/admin/attributes': 'admin log',
  'PATCH /api/admin/attributes/:attributeId': 'admin log',
  'DELETE /api/admin/attributes/:attributeId': 'admin log',
  'POST /api/admin/attributes/:attributeId/options': 'admin log',
  'PUT /api/admin/attributes/:attributeId/options/order': 'admin log',
  'PATCH /api/admin/attributes/:attributeId/options/:optionId': 'admin log',
  'POST /api/admin/attributes/:attributeId/options/:optionId/replace': 'admin log',
  'DELETE /api/admin/attributes/:attributeId/options/:optionId': 'admin log',
  'PUT /api/categories/:categoryId/attributes': 'admin log',
  'DELETE /api/auth/two-factor/devices/:deviceId': 'none: the own second step: the account log',
  'POST /api/auth/two-factor/recovery-codes': 'none: the own second step: the account log',
  'POST /api/auth/two-factor/replace': 'none: the own second step: the account log',
  'POST /api/auth/two-factor/replace/confirm': 'none: the own second step: the account log',
  'POST /api/categories': 'admin log',
  'PATCH /api/categories/:categoryId': 'admin log',
  'PUT /api/categories/:categoryId/image': 'admin log',
  'DELETE /api/categories/:categoryId/image': 'admin log',
  'DELETE /api/categories/:categoryId': 'admin log',
  'POST /api/chat/admin/threads/:threadId/read':
    'none: what an admin read of a chat, the same as by the socket',
  'PATCH /api/chat/admin/threads/:threadId/close': 'admin log',
  'POST /api/admin/documents': 'admin log',
  'PATCH /api/admin/documents/:documentId': 'admin log',
  'DELETE /api/admin/documents/:documentId': 'admin log',
  'DELETE /api/newsletters/subscribers/:subscriberId': 'admin log',
  'POST /api/newsletters/blocklist': 'admin log',
  'DELETE /api/newsletters/blocklist/:blockId': 'admin log',
  'POST /api/newsletters/campaigns': 'admin log',
  'PATCH /api/newsletters/campaigns/:campaignId': 'admin log',
  'DELETE /api/newsletters/campaigns/:campaignId': 'admin log',
  'POST /api/newsletters/campaigns/:campaignId/copy': 'admin log',
  'POST /api/newsletters/campaigns/:campaignId/schedule': 'admin log',
  'POST /api/newsletters/campaigns/:campaignId/cancel': 'admin log',
  'POST /api/newsletters/campaigns/:campaignId/stop': 'admin log',
  'POST /api/newsletters/campaigns/:campaignId/preview':
    'none: nothing changes: the mail is only shown',
  'POST /api/newsletters/campaigns/:campaignId/test': 'admin log',
  'POST /api/newsletters/translate': 'none: nothing changes: a text is only translated',
  'POST /api/orders/:orderId/parcels': 'admin log',
  'POST /api/orders/parcels': 'admin log',
  'POST /api/orders/:orderId/parcels/void': 'admin log',
  'POST /api/orders/:orderId/shipments/:shipmentId/void-confirmation': 'admin log',
  'POST /api/orders/:orderId/documents/:documentId/receipt-confirmation': 'admin log',
  'POST /api/orders/status': 'admin log',
  'PATCH /api/orders/:orderId/status': 'admin log',
  'POST /api/orders/:orderId/shipments': 'admin log',
  'POST /api/orders/:orderId/shipments/:shipmentId/state': 'admin log',
  'PATCH /api/orders/:orderId/shipments/:shipmentId': 'admin log',
  'POST /api/orders/:orderId/shipments/:shipmentId/carrier-money': 'admin log',
  'POST /api/orders/:orderId/carrier-money/:moneyLogId/correction': 'admin log',
  'POST /api/orders/:orderId/holds/:reason/decision': 'admin log',
  'DELETE /api/orders/:orderId/bounced-mails': 'admin log',
  'PATCH /api/orders/:orderId/delivery': 'admin log',
  'POST /api/admin/parties': 'admin log',
  'PATCH /api/admin/parties/:partyId': 'admin log',
  'DELETE /api/admin/parties/:partyId': 'admin log',
  'POST /api/payments/refunds/:refundId/outside': 'admin log',
  'POST /api/payments/compensations': 'admin log',
  'POST /api/payments/money-lines/:moneyLogId/decision': 'admin log',
  'POST /api/products': 'admin log',
  'PATCH /api/products/:productId': 'admin log',
  'PATCH /api/products/batch': 'admin log',
  'PATCH /api/products/:productId/sale': 'admin log',
  'POST /api/products/sales': 'admin log',
  'PATCH /api/products': 'admin log',
  'PATCH /api/products/tax': 'admin log',
  'POST /api/products/stock/deliveries': 'admin log',
  'POST /api/products/stock/write-offs': 'admin log',
  'POST /api/products/:productId/restore': 'admin log',
  'DELETE /api/products/:productId': 'admin log',
  'POST /api/products/:productId/variants': 'admin log',
  'PATCH /api/products/:productId/variants/:variantId': 'admin log',
  'PATCH /api/products/:productId/variants': 'admin log',
  'PATCH /api/products/variants/batch': 'admin log',
  'DELETE /api/products/:productId/variants/:variantId': 'admin log',
  'POST /api/products/:productId/variants/:variantId/restore': 'admin log',
  'POST /api/products/:productId/images': 'admin log',
  'DELETE /api/products/:productId/images/:imageId': 'admin log',
  'POST /api/returns': 'admin log',
  'POST /api/returns/:returnId/receive': 'admin log',
  'POST /api/returns/:returnId/refund': 'admin log',
  'POST /api/returns/:returnId/refund/outside': 'admin log',
  'POST /api/returns/:returnId/money-received': 'admin log',
  'POST /api/returns/:returnId/money-received/:moneyLogId/correction': 'admin log',
  'POST /api/returns/:returnId/close': 'admin log',
  'POST /api/returns/:returnId/shipments': 'admin log',
  'PATCH /api/returns/:returnId/shipments/:shipmentId': 'admin log',
  'POST /api/returns/:returnId/proof/confirm': 'admin log',
  'POST /api/returns/:returnId/accept': 'admin log',
  'POST /api/returns/:returnId/split': 'admin log',
  'POST /api/returns/:returnId/items/:itemId/result-undo': 'admin log',
  'POST /api/orders/:orderId/reserve-cancel': 'admin log',
  'POST /api/orders/:orderId/unkept-parcels/:parcelId/confirmation': 'admin log',
  'PATCH /api/admin/stock/batches/:batchId': 'admin log',
  'POST /api/root/admins': 'admin log',
  'PATCH /api/root/admins/:adminId': 'admin log',
  'DELETE /api/root/admins/:adminId': 'admin log',
  'DELETE /api/root/admins/:adminId/two-factor': 'admin log',
  'POST /api/root/legal-documents': 'admin log',
  'POST /api/root/legal-documents/:documentId/locales': 'admin log',
  'PUT /api/root/shop-settings': 'admin log',
  'PUT /api/root/shop-settings/:key': 'admin log',
  'POST /api/root/shop-settings/logo': 'admin log',
  'DELETE /api/root/shop-settings/logo': 'admin log',
  'PUT /api/root/countries/:country': 'admin log',
  'DELETE /api/root/countries/:country': 'admin log',
  'POST /api/root/countries/:country/copy-exceptions': 'admin log',
  'POST /api/root/person-erasure': 'admin log',
  'POST /api/root/tax-groups': 'admin log',
  'PATCH /api/root/tax-groups/:groupId': 'admin log',
  'DELETE /api/root/tax-groups/:groupId': 'admin log',
  'DELETE /api/users/:userId/avatar': 'admin log',
  'DELETE /api/users/:userId': 'admin log',
  'PUT /api/users/:userId/block': 'admin log',
  'DELETE /api/users/:userId/block': 'admin log',
};

const BY_PATH =
  /^\/api\/(admin\/attribute|categories\/:categoryId\/attributes|newsletters\/(subscribers|blocklist|campaigns|translate))/;

beforeAll(async () => {
  await startApp();
});

afterAll(async () => {
  await stopApp();
});

describe('the admin log', () => {
  it('knows of each route an admin or root changes data with whether it writes a line', () => {
    const staff = declaredRoutes()
      .filter((route) => !['GET', 'HEAD', 'OPTIONS'].includes(route.method))
      .filter(
        (route) =>
          (route.roles !== null &&
            route.roles.some((role) => role === 'ADMIN' || role === 'ROOT') &&
            !route.roles.some((role) => role === 'USER' || role === 'GUEST')) ||
          (route.roles === null && BY_PATH.test(route.url)),
      )
      .map((route) => `${route.method} ${route.url}`);

    expect([...new Set(staff)].sort()).toEqual(Object.keys(WRITES).sort());
  });

  it('says why a route writes no line', () => {
    for (const [route, line] of Object.entries(WRITES)) {
      expect([route, line]).toEqual([route, expect.stringMatching(/^(admin log|none: .{10,})$/)]);
    }
  });
});
