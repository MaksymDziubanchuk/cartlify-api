import type { FastifySchema } from 'fastify';

import { openApiSecurity } from '@config/openapi.js';
import { withOpenApiSecurity } from '@helpers/withOpenApiSecurity.js';
import { withOpenApiTag } from '@helpers/withOpenApiTag.js';
import { MAX_ID, idPathParam } from '@schemas/idPathParam.js';

const orderProductExample = {
  id: 10,
  name: 'Wireless headphones',
  categoryId: 1,
};

// the variant that is bought, with its own price, free units and main picture
const orderVariantExample = {
  id: 21,
  position: 2,
  name: 'Wireless headphones',
  price: 49.99,
  stock: 15,
  image: {
    url200: 'https://example.com/products/headphones-black-200.webp',
    url400: 'https://example.com/products/headphones-black-400.webp',
    url800: 'https://example.com/products/headphones-black-800.webp',
  },
  forSale: true,
};

const orderItemExample = {
  id: 1,
  product: orderProductExample,
  variant: orderVariantExample,
  quantity: 2,
  unitPrice: 49.99,
  totalPrice: 99.98,
  withdrawal: { rule: 'allowed', right: 'full' },
};

// where and to whom a confirmed order goes
const deliveryExample = {
  method: 'manual',
  price: 4.99,
  recipient: { firstName: 'Anna', lastName: 'Koval', phone: '+380501234567' },
  address: {
    country: 'UA',
    postalCode: '01001',
    city: 'Kyiv',
    street: 'Khreshchatyk',
    house: '1',
    apartment: '12',
  },
  note: 'Leave near the door.',
  pickup: null,
  shipments: [],
};

// a cart: nothing chosen yet, the shop quotes each method it has enabled
const orderExample = {
  id: 1,
  userId: 1,
  status: 'pending',
  items: [orderItemExample],
  itemsTotal: 99.98,
  total: 99.98,
  delivery: null,
  deliveryQuotes: [
    { method: 'manual', price: 4.99, freeFrom: 150, remainingToFree: 50.02 },
    { method: 'pickup', price: 0, freeFrom: null, remainingToFree: null },
  ],
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T10:00:00.000Z',
  confirmed: false,
  withdrawalOpen: false,
  returnStatus: 'none',
};

// a confirmed order waits for the payment until reservationExpiresAt
const waitingOrderExample = {
  ...orderExample,
  status: 'waiting',
  confirmed: true,
  total: 104.97,
  delivery: deliveryExample,
  deliveryQuotes: undefined,
  reservationExpiresAt: '2026-01-01T10:15:00.000Z',
};

const shippedOrderExample = {
  ...waitingOrderExample,
  status: 'shipped',
  withdrawalOpen: true,
  reservationExpiresAt: undefined,
  delivery: {
    ...deliveryExample,
    shipments: [
      {
        carrier: 'DHL',
        trackingNumber: 'JD0146000123',
        trackingUrl: 'https://track.example.com/JD0146000123',
        state: 'sent',
      },
    ],
  },
  paidAt: '2026-01-01T10:05:00.000Z',
};

const ordersListQueryExample = {
  limit: 20,
  status: 'unconfirmed',
  sortBy: 'createdAt',
  sortDir: 'desc',
};

const orderItemParamsExample = {
  orderId: '1',
  itemId: '1',
};

// an order that lost its reservation: it keeps its items and where it goes, and costs its items
// again until it is confirmed
const unconfirmedOrderExample = {
  ...orderExample,
  status: 'unconfirmed',
  confirmed: false,
  delivery: deliveryExample,
};

const ordersListResponseExample = {
  items: [shippedOrderExample],
  limit: 20,
  nextCursor: null,
  total: 1,
};

const addCurrentOrderItemBodyExample = {
  variantId: 21,
  quantity: 2,
};

const currentOrderItemParamsExample = {
  itemId: '1',
};

const updateCurrentOrderItemBodyExample = {
  quantity: 3,
};

const confirmCurrentOrderBodyExample = {
  orderId: 1,
  delivery: {
    method: 'manual',
    recipientFirstName: 'Anna',
    recipientLastName: 'Koval',
    recipientPhone: '+380501234567',
    address: {
      country: 'UA',
      postalCode: '01001',
      city: 'Kyiv',
      street: 'Khreshchatyk',
      house: '1',
      apartment: '12',
    },
    note: 'Leave near the door.',
  },
  expectedItemsTotal: 49.98,
  expectedDeliveryPrice: 4.99,
};

const orderIdParamsExample = {
  orderId: '1',
};

const updateOrderStatusBodyExample = {
  from: 'paid',
  status: 'shipped',
};

// Schema for current user order lookup
const getCurrentOrderSchema = {
  operationId: 'getCurrentOrder',
  summary: 'Get current order',
  description:
    'Returns the current authenticated user order or cart state. Item prices are brought to current variant prices before the order is returned, and the items of variants a buyer does not see (taken out of sale, their product removed, without a picture) are removed from the cart for good: the page shows only what can be confirmed.',

  response: {
    200: {
      description: 'Current order was returned successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [orderExample],
    },

    401: {
      description: 'Authentication is required to read the current order.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to access this order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`CURRENT_ORDER_NOT_FOUND`: the user has no cart yet, the first item makes one.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description: '`RESOURCE_BUSY`: the order is being changed by another request, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading current order.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for adding item to current order
const postCurrentItemsSchema = {
  operationId: 'addCurrentOrderItem',
  summary: 'Add item to current order',
  description:
    'Adds a variant to the current authenticated user order (the same variant again adds units to its position). The answer is the cart at current prices, without the items of variants a buyer does not see: they are removed from it for good.',

  body: {
    $ref: 'ordersCurrentAddItemBodySchema#',
    examples: [addCurrentOrderItemBodyExample],
  },

  response: {
    200: {
      description: 'Item was added to the current order successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [orderExample],
    },

    400: {
      description: 'Invalid add item request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to add an order item.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to modify this order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`VARIANT_NOT_FOUND`: the variant does not exist or a buyer does not see it (taken out of sale, its product removed, no picture), `details.variantId`.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`OUT_OF_STOCK`: fewer free units than the cart would hold, `details: { variantId, available, requested }`. ' +
        '`PRODUCT_NOT_DELIVERABLE`: the shop sends by carriers of the delivery provider only and the variant has no weight or sizes, nothing can send it (the catalog shows it with no free units), `details.variantId`. ' +
        '`ORDER_NOT_EDITABLE`: another request confirmed the cart meanwhile. ' +
        '`RESOURCE_BUSY`: the order is being changed by another request, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while adding order item.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for updating item in current order
const patchCurrentItemsSchema = {
  operationId: 'updateCurrentOrderItem',
  summary: 'Update current order item',
  description:
    'Updates quantity for an item in the current authenticated user order. The answer is the cart at current prices, without the items of variants a buyer does not see: they are removed from it for good.',

  params: {
    $ref: 'ordersCurrentItemIdParamsSchema#',
    examples: [currentOrderItemParamsExample],
  },

  body: {
    $ref: 'ordersCurrentUpdateItemBodySchema#',
    examples: [updateCurrentOrderItemBodyExample],
  },

  response: {
    200: {
      description: 'Current order item was updated successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [
        {
          ...orderExample,
          total: 149.97,
          items: [
            {
              ...orderItemExample,
              quantity: 3,
              totalPrice: 149.97,
            },
          ],
        },
      ],
    },

    400: {
      description: 'Invalid update item request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to update an order item.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to modify this order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_ITEM_NOT_FOUND`: no such item in the cart, `details.itemId`. ' +
        '`VARIANT_NOT_FOUND`: the variant of the item is not for sale any more, remove the item.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`OUT_OF_STOCK`: fewer free units than the new quantity, `details: { variantId, available, requested }`. ' +
        '`ORDER_NOT_EDITABLE`: another request confirmed the cart meanwhile. ' +
        '`RESOURCE_BUSY`: the order is being changed by another request, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while updating order item.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for removing item from current order
const deleteCurrentItemsSchema = {
  operationId: 'deleteCurrentOrderItem',
  summary: 'Delete current order item',
  description:
    'Removes an item from the current authenticated user order. The answer is the cart at current prices, without the items of variants a buyer does not see: they are removed from it for good.',

  params: {
    $ref: 'ordersCurrentItemIdParamsSchema#',
    examples: [currentOrderItemParamsExample],
  },

  response: {
    200: {
      description: 'Current order item was removed successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [
        {
          ...orderExample,
          total: 0,
          items: [],
        },
      ],
    },

    400: {
      description: 'Invalid delete item request.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to delete an order item.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to modify this order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_ITEM_NOT_FOUND`: no such item in the cart, `details.itemId`.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_NOT_EDITABLE`: another request confirmed the cart meanwhile. ' +
        '`RESOURCE_BUSY`: the order is being changed by another request, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while deleting order item.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for confirming current order
const postCurrentConfirmSchema = {
  operationId: 'confirmCurrentOrder',
  summary: 'Confirm current order',
  description:
    'Confirms the current order, reserves stock and prepares it for checkout. ' +
    'The `delivery` says where and to whom the order goes: the method the shop has enabled (`manual`: the shop sends it to an address; `pickup`: the buyer collects it at the shop; `carrier`: a carrier of the delivery provider, `carrier` names the line of POST /api/orders/current/delivery-options picked; GET /api/delivery/methods lists them), the recipient and, for `manual` and `carrier`, the address (a country of a zone of the shop, the postal code in the form of its country, the city, the street, the house, the apartment if there is one). A buyer is a person, not a company. It is whole when sent and replaces what the order has; an order that lost its reservation (`unconfirmed`) keeps it, so confirming it again needs only `orderId`. A confirmation that fails stores nothing. ' +
    'A page can take the first name and the phone from the profile, the last name is asked from the person, and the cart offers the delivery of the last order (`deliverySuggestion`) to start from. `note` is optional. After the confirmation the order keeps the delivery as it is. ' +
    'The confirmation fixes the price of the delivery: for `manual` the price of the zone of the country, for `carrier` the price the delivery provider gives now, both free from the `freeFrom` of the zone, nothing for `pickup`; `total` is the items and that price. `expectedDeliveryPrice` (required) is the price the page showed: another price now refuses the confirmation (`DELIVERY_PRICE_CHANGED`), the page shows the price now and the buyer confirms again. ' +
    'The read of an order keeps nothing: the cart shows the prices of now and loses the items a buyer does not see only in the answer. The confirmation brings the order there itself and compares the sum of its items with `expectedItemsTotal` (required, `itemsTotal` the page showed): another sum is `ORDER_PRICES_CHANGED` and nothing is confirmed, read the order again and confirm again.',

  body: {
    $ref: 'ordersCurrentConfirmBodySchema#',
    examples: [confirmCurrentOrderBodyExample],
  },

  response: {
    200: {
      description: 'Current order was confirmed successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [waitingOrderExample],
    },

    400: {
      description:
        'Invalid confirm order request. `VALIDATION_ERROR`: a field breaks the request schema (length, phone format, a country that is not two capital letters, a part of the delivery that is missing). ' +
        '`RECIPIENT_FIRST_NAME_INVALID`, `RECIPIENT_LAST_NAME_INVALID`: a name without a letter or with a digit. `RECIPIENT_PHONE_INVALID`: a phone of another form (the request schema refuses it first, so over HTTP it is `VALIDATION_ERROR`). ' +
        '`DELIVERY_REQUIRED`: the order has no delivery and the request did not bring one. ' +
        '`DELIVERY_METHOD_NOT_AVAILABLE`: the shop has not enabled the method, `details.method`. ' +
        '`DELIVERY_ADDRESS_REQUIRED`: the manual method or a carrier without an address. `DELIVERY_ADDRESS_NOT_ALLOWED`: a pickup with an address. ' +
        '`DELIVERY_CARRIER_REQUIRED`: the method carrier without the carrier picked; `DELIVERY_CARRIER_NOT_ALLOWED`: a carrier with another method. ' +
        '`DELIVERY_COUNTRY_NOT_ALLOWED`: the country is in no zone of the shop, or in a zone the manual delivery does not go to, `details.country`. ' +
        '`DELIVERY_CUSTOMS_DATA_MISSING`: the country is not free of customs and a product of the order has no customs code or country of origin, `details.products` `[{ productId, name }]`. ' +
        '`DELIVERY_POSTAL_CODE_INVALID`: not a postal code of that country (a typo, a code of another country). ' +
        '`DELIVERY_REGION_NOT_SERVED`: the address is in a territory of another tax and other customs within the code of its country (the Canary Islands, Ceuta, Melilla, the overseas parts of France, Jersey, Guernsey, the Isle of Man, Northern Ireland and more, docs/delivery.md), `details.country`, `details.postalCode`. ' +
        '`DELIVERY_CITY_INVALID`, `DELIVERY_STREET_INVALID`: no letter in it. `DELIVERY_HOUSE_INVALID`: a house of only spaces. ' +
        '`ORDER_ITEMS_REQUIRED`: the order is empty. ' +
        '`ORDER_TOTAL_BELOW_MINIMUM`: the total, the items at the prices of the tax rule of the country and the delivery, is below the smallest payment any payment provider takes, nothing is reserved; `details` has the smallest total (`minimum`) and its `currency`. ' +
        '`ORDER_TOTAL_ABOVE_MAXIMUM`: the total is above the largest one the shop takes (maxOrderTotal), `details.maximum` with its `currency`.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to confirm an order.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'The authenticated user is not allowed to confirm this order; `ACCOUNT_BLOCKED`: root blocked the account, it places no new order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_NOT_FOUND`: there is no cart, or no own unconfirmed order with the `orderId` of the body.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'Order state, variant stock or changed item prices do not allow confirmation. ' +
        '`ORDER_ITEMS_UNAVAILABLE`: some items cannot be confirmed, `details.items` names each: ' +
        '`{ itemId, variantId, reason: deleted | out_of_stock, available, requested }` (deleted: the variant is not for sale any more, taken out of sale, its product removed or without a picture); the owner removes or changes them and confirms again. ' +
        'The same code names the items when another buyer took the last free units at the same moment. ' +
        '`ORDER_PRICES_CHANGED`: the sum of the items now (`details.itemsTotal`) is not `expectedItemsTotal` (a price changed, an item a buyer does not see went), or a price changed while the confirmation ran; `details.items` names the items whose price changed `[{ itemId, variantId, unitPrice, price }]` (`price` is the one now); read the order again and confirm again. ' +
        '`DELIVERY_PRICE_CHANGED`: the price of the delivery the page showed (`expectedDeliveryPrice`) is not the price now (for a carrier: the price the delivery provider gives now for the cart), `details.price` is the price now; the page shows it and the buyer confirms again. `ORDER_ALREADY_CONFIRMED`: the order is confirmed already, it waits for its payment or is paid, shipped, delivered or cancelled. ' +
        '`DELIVERY_SERVICE_UNAVAILABLE`: the carrier picked is not among the prices of the delivery provider for the cart and the address now; the page asks the prices again. ' +
        '`TAX_SALES_STOPPED`: the delivery to the country is not available now (the sales there passed the threshold of the tax of a country where the shop is not registered; root is told). ' +
        '`TAX_RATE_MISSING`: the record of the tax of `details.country` has no rate in force now for an item or the delivery (a rate that holds later only, the rates of the groups only): no tax is taken as 0, root completes the record. ' +
        '`TAX_PARCEL_LIMIT`: the parcel is within the limit of a country where the shop is not registered for its tax: an order above `details.limit` (`currency`, with the delivery or without, `withDelivery`, with the tax or without, `withVat`) can go, the buyer paying the tax on receipt (docs/taxes.md). ' +
        '`ORDER_ITEMS_NOT_DELIVERABLE`: a carrier and a variant without its weight or sizes, `details.items` `[{ itemId, variantId }]`; the owner takes them out or picks another way. ' +
        '`ORDER_STATUS_NOT_ALLOWED`: the order is not a cart nor an unconfirmed order. ' +
        '`SHOP_VAT_CHANGE_PENDING`: the shop changes whether it takes the tax in its own country and the change waits for the orders that wait for their payment (their tax was fixed by the rule in force): nothing is reserved; the order is confirmed once the change took effect (the server checks every minute). ' +
        '`ORDER_WAITING_LIMIT`: the buyer has `details.limit` orders that wait for their payment already (LIMIT_WAITING_ORDERS_PER_USER), nothing is reserved; once one of them is paid, its payment cancelled (POST /api/orders/{orderId}/cancel-payment) or its reservation over, the order is confirmed. ' +
        '`LEGAL_ACCEPTANCE_REQUIRED`: the customer did not accept a version in force of the terms ' +
        'or of the contract; `details.kinds` the kinds missing, `details.current` the versions in ' +
        'force `{ id, kind, version, title }`: the page shows a checkbox for each, opens its text ' +
        'with GET /api/legal/documents/:documentId, the customer accepts with POST ' +
        '/api/legal/acceptances and confirms again.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        'Too many requests in a minute that price the delivery of the cart (RATE_LIMITED), the ' +
        'confirmations and POST /api/orders/current/delivery-options together: every request ' +
        'counts, those that were refused too.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while confirming order.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        'Order confirmation is temporarily unavailable. `REDIS_UNAVAILABLE`: Redis is down. ' +
        '`DELIVERY_PROVIDER_UNAVAILABLE`: the delivery provider does not answer the price of the ' +
        'carrier picked; nothing is confirmed, ask again a bit later.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the ways the cart goes to an address, with their prices
// the tax of the cart of the example (two units at 14.99, Spain at 21 %: 5.20 of it) sent a way
// whose price holds the tax given
const exampleTaxOf = (delivery: number, deliveryTax: number) => {
  const cents = (value: number) => Math.round(value * 100) / 100;
  const gross = cents(29.98 + delivery);
  const tax = cents(5.2 + deliveryTax);
  return {
    items: [{ itemId: 31, unitPrice: 14.99, totalPrice: 29.98, rate: 21, tax: 5.2 }],
    totals: [{ rate: 21, net: cents(gross - tax), tax, gross }],
    total: gross,
    payOnReceipt: false,
    refusal: null,
  };
};

const postDeliveryOptionsSchema = {
  operationId: 'getDeliveryOptions',
  summary: 'Get the ways the cart goes to an address, with their prices',
  description:
    'The ways the cart of the buyer (the order GET /api/orders/current gives) goes to the address, ' +
    'with their prices for its items: the manual delivery at the price of the zone of the country ' +
    '(when the zone has one), the pickup, and the carriers of the delivery provider from the ' +
    'cheapest, with the name for the buyer and how long each takes (the carriers and their ' +
    'prices are the ones the shop set at the provider). From the free-from sum of the zone every ' +
    'delivery there costs nothing. The page asks it again when the address or the cart changes; ' +
    'the confirmation takes the carrier of a line as `delivery.carrier` and its price as ' +
    '`expectedDeliveryPrice`. `carriersUnavailable` says why no carrier is in the list. The prices ' +
    'of the carriers are kept five minutes for the address and the cart. Nothing of the buyer goes ' +
    'to the provider for a price.',

  body: {
    $ref: 'ordersDeliveryOptionsBodySchema#',
    examples: [
      {
        address: {
          country: 'ES',
          postalCode: '28013',
          city: 'Madrid',
          street: 'Calle Mayor',
          house: '1',
        },
      },
    ],
  },

  response: {
    200: {
      description: 'The ways the cart goes to the address.',
      $ref: 'ordersDeliveryOptionsResponseSchema#',
      examples: [
        {
          currency: 'eur',
          zone: { name: 'Spain', freeFrom: 60 },
          remainingToFree: 30.02,
          options: [
            {
              method: 'manual',
              price: 5,
              carrier: null,
              label: null,
              days: null,
              tax: exampleTaxOf(5, 0.87),
            },
            {
              method: 'pickup',
              price: 0,
              carrier: null,
              label: null,
              days: null,
              tax: exampleTaxOf(0, 0),
            },
            {
              method: 'carrier',
              price: 4.2,
              carrier: { name: 'Correos', service: 'Standard', connection: '6001' },
              label: 'Correos',
              days: '1-3',
              tax: exampleTaxOf(4.2, 0.73),
            },
          ],
          carriersUnavailable: null,
        },
      ],
    },
    400: {
      description:
        'Invalid request. `VALIDATION_ERROR`: a part of the address breaks the schema. ' +
        '`DELIVERY_COUNTRY_NOT_ALLOWED`: the country is in no zone of the shop, `details.country`. ' +
        '`DELIVERY_REGION_NOT_SERVED`: the address is in a territory of another tax and other customs within the code of its country (the Canary Islands, Ceuta, Melilla, the overseas parts of France, Jersey, Guernsey, the Isle of Man, Northern Ireland and more, docs/delivery.md), `details.country`, `details.postalCode`. ' +
        '`DELIVERY_POSTAL_CODE_INVALID`, `DELIVERY_CITY_INVALID`, `DELIVERY_STREET_INVALID`, ' +
        '`DELIVERY_HOUSE_INVALID`: a part of the address is not what it should be. ' +
        '`ORDER_ITEMS_REQUIRED`: there is no cart, or it is empty. ' +
        '`DELIVERY_CUSTOMS_DATA_MISSING`: the country is not free of customs and a product of the ' +
        'cart has no customs code or country of origin, `details.products` `[{ productId, name }]`: ' +
        'these products are not sent over the border (a pickup still is).',
      $ref: 'errorResponseSchema#',
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Only a buyer has a cart.', $ref: 'errorResponseSchema#' },
    429: {
      description:
        'Too many requests in a minute that price the delivery of the cart (RATE_LIMITED), these ' +
        'and the confirmations together: every request counts, those that were refused too.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while reading the ways of the delivery.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        '`DELIVERY_PROVIDER_UNAVAILABLE`: the delivery provider does not answer and the shop has ' +
        'no other way to the address; ask again a bit later.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// the parcels of an order of a carrier of the delivery provider
const orderIdOnlyParams = { $ref: 'ordersGetByIdParamsSchema#' } as const;

const getParcelsDraftSchema = {
  operationId: 'getParcelsDraft',
  summary: 'Get what the app puts in the parcels of an order of a carrier',
  description:
    'The draft of the parcels of a paid order of a carrier of the delivery provider: one parcel of ' +
    'one box of every unit no live parcel holds yet, its weight the sum of the weights, its length ' +
    'and width the biggest of the items, its height the sum of the heights (the items stacked); ' +
    'and the carrier the buyer picked. The admin sends it as it is, or changes the boxes and the ' +
    'parcels, with POST /api/orders/{orderId}/parcels. Admin and root only.',
  params: orderIdOnlyParams,
  response: {
    200: { description: 'The draft.', $ref: 'ordersParcelsDraftResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: { description: '`ORDER_NOT_FOUND`: no order with this id.', $ref: 'errorResponseSchema#' },
    409: {
      description:
        '`ORDER_NOT_BY_CARRIER`: the order goes by another method. `ORDER_STATUS_NOT_ALLOWED`: the order is not paid, `details.status`. ' +
        '`ORDER_ON_HOLD`: something holds the order from its sending, `details.holds`. ' +
        '`PARCELS_ALREADY_MADE`: the live parcels hold every unit; void them first (POST /api/orders/{orderId}/parcels/void) to make them again. ' +
        '`DELIVERY_SENDER_REQUIRED`, `DELIVERY_PROVIDER_NOT_CONFIGURED`: the shop has no address the parcels go from, or no key of the delivery provider.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const getOrderCarriersSchema = {
  operationId: 'getOrderCarriers',
  summary: 'Get the carriers an order of a carrier can go by now',
  description:
    'The carriers of the delivery provider for the order to its address now, the cheapest first, ' +
    'each with what the provider counts for the parcel (the cost of the shop: the price of the ' +
    'buyer stays the one they paid). The list an admin picks another carrier from when the one ' +
    'the buyer picked is gone or refuses the address: PATCH /api/orders/{orderId}/delivery takes ' +
    'one of them as `carrier`. Empty when an item of the order has no weight or sizes. Asked of ' +
    'the provider at every request; the answer is kept in Redis for five minutes for the prices ' +
    'of a buyer. Admin and root only.',
  params: orderIdOnlyParams,
  response: {
    200: { description: 'The carriers.', $ref: 'ordersCarriersResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: { description: '`ORDER_NOT_FOUND`: no order with this id.', $ref: 'errorResponseSchema#' },
    409: {
      description: '`ORDER_NOT_BY_CARRIER`: the order goes by another method, or by none yet.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
    503: {
      description: '`DELIVERY_PROVIDER_UNAVAILABLE`: the delivery provider does not answer.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postParcelsSchema = {
  operationId: 'createParcels',
  summary: 'Make the parcels of an order of a carrier',
  description:
    'Makes the parcels of a paid order of a carrier of the delivery provider when the goods are ' +
    'packed: each parcel with its label (`labelUrl` of the shipments of the order, to print), the ' +
    'tax number of the shop in the country of the recipient when the parcel crosses customs and the ' +
    'shop took the tax of that country (an IOSS number with the parcel; any other number on a ' +
    'commercial invoice, sent to the carrier with the parcel when it takes it electronically, else ' +
    'to print, `customsInvoice` of the shipment), the ' +
    'number and the link of the carrier when it gives them, and what the provider priced it at as ' +
    'the cost of the send (a line of the money journal; correct it with PATCH ' +
    '/api/orders/{orderId}/shipments/{shipmentId} when the carrier charged another sum). An empty ' +
    'body ({}): the draft (GET /api/orders/{orderId}/parcels/draft). A parcel is asked of the provider by the ' +
    'number of the order and its place, and a repeat finds a parcel the provider made before an ' +
    'answer got lost; two admins never make them twice (PARCELS_BEING_MADE while one does). When ' +
    'one of several parcels is not made, the ones made stay and `failed` says which and why; a ' +
    'new request makes the rest. The order follows its parcels: shipped once the carrier took the ' +
    'first (its events), delivered once all are delivered (its events, or an admin for a parcel the ' +
    'carrier says nothing more of: POST /api/orders/{orderId}/shipments/{shipmentId}/state). Admin ' +
    'and root only.',
  params: orderIdOnlyParams,
  body: { $ref: 'ordersParcelsBodySchema#' },
  response: {
    200: { description: 'The parcels made.', $ref: 'ordersParcelsResultSchema#' },
    400: {
      description:
        '`VALIDATION_ERROR`: the body breaks its schema. `PARCEL_ITEMS_MISMATCH`: the boxes do not ' +
        'hold every unit left, no more and no less, `details.items` `[{ orderItemId, units, packed }]`. ' +
        '`SHIPMENT_BOX_SIZES_INVALID`: a box with some of its sizes. `PARCEL_BOX_SIZES_REQUIRED`: a ' +
        'box without its weight and sizes (a carrier needs them). `DELIVERY_CUSTOMS_DATA_MISSING`: ' +
        'the order goes to a country with customs and a product has no customs code, country of ' +
        'origin or weight of a unit, `details.products` `[{ productId, name }]`.',
      $ref: 'errorResponseSchema#',
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: { description: '`ORDER_NOT_FOUND`: no order with this id.', $ref: 'errorResponseSchema#' },
    409: {
      description:
        '`ORDER_NOT_BY_CARRIER`: the order goes by another method. `ORDER_STATUS_NOT_ALLOWED`: the order is not paid, `details.status`. ' +
        '`ORDER_ON_HOLD`: something holds the order from its sending, `details.holds`. ' +
        '`PARCELS_ALREADY_MADE`: the live parcels hold every unit; void them first (POST /api/orders/{orderId}/parcels/void) to make them again. ' +
        '`DELIVERY_SENDER_REQUIRED`, `DELIVERY_PROVIDER_NOT_CONFIGURED`: the shop has no address the parcels go from, or no key of the delivery provider.' +
        ' ' +
        '`DELIVERY_TAX_NUMBER_MISSING`: the order crosses customs to a country the shop took the ' +
        'tax of and its record has no tax number of the shop now (the buyer would pay the tax again ' +
        'at the border), `details.country`; root writes it (PUT /api/root/countries). ' +
        '`DELIVERY_PARCEL_REFUSED`: the carrier did not make the first parcel, `details.message` its ' +
        'reason (a street it does not know, a weight it does not take): nothing is made, correct the ' +
        'address (PATCH /api/orders/{orderId}/delivery) or the boxes and make them again. ' +
        '`PARCELS_BEING_MADE`: another request makes them now.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
    503: {
      description:
        '`DELIVERY_PROVIDER_UNAVAILABLE`: the provider did not answer the first parcel; a new ' +
        'request finds it when it was made. `REDIS_UNAVAILABLE`: the lock of the order cannot be taken.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postParcelsBulkSchema = {
  operationId: 'createParcelsOfOrders',
  summary: 'Make the parcels of many orders of a carrier, each by its draft',
  description:
    'The parcels of each order by its draft, each order on its own: a refusal of one does not stop ' +
    'the others; each order gets its answer, in the order of the request (`errorCode` and `message` ' +
    'of the one that was not made, the codes of POST /api/orders/{orderId}/parcels). Admin and root only.',
  body: { $ref: 'ordersParcelsBulkBodySchema#' },
  response: {
    200: { description: 'The answer of each order.', $ref: 'ordersParcelsBulkResultSchema#' },
    400: {
      description: '`VALIDATION_ERROR`: the body breaks its schema.',
      $ref: 'errorResponseSchema#',
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
    503: {
      description: '`REDIS_UNAVAILABLE`: the locks of the orders cannot be taken.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postParcelsVoidSchema = {
  operationId: 'voidParcels',
  summary: 'Void the parcels of an order the carrier has not taken',
  description:
    'The admin made the parcels wrong and makes them again: every parcel only made (or the one ' +
    'named by `shipmentId`) waits for its ' +
    'void; the provider voids at once the ones of a carrier it can ask (voided, their cost taken ' +
    'back), the others wait (void_pending, the alert parcels_void_pending): cancel them in the ' +
    'dashboard of the carrier and confirm (POST ' +
    '/api/orders/{orderId}/shipments/{shipmentId}/void-confirmation). Admin and root only.',
  params: orderIdOnlyParams,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      shipmentId: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_ID,
        description: 'The one parcel to void; without it every parcel only made.',
      },
    },
    examples: [{}, { shipmentId: 17 }],
  },
  response: {
    200: { description: 'The order as the admin sees it.', $ref: 'ordersOrderResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: { description: '`ORDER_NOT_FOUND`: no order with this id.', $ref: 'errorResponseSchema#' },
    409: {
      description:
        '`PARCELS_NOT_VOIDABLE`: the order has no parcel only made, or the parcel named is not ' +
        'one of them.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const postParcelVoidConfirmationSchema = {
  operationId: 'confirmParcelVoid',
  summary: 'Confirm a parcel was cancelled in the dashboard of its carrier',
  description:
    'A parcel waiting for its void the provider cannot void (its carrier cannot be asked): the ' +
    'admin cancelled it in the dashboard of the carrier, the app closes it (voided) and takes its ' +
    'cost back. Admin and root only.',
  params: { $ref: 'ordersShipmentParamsSchema#' },
  response: {
    200: { description: 'The order as the admin sees it.', $ref: 'ordersOrderResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description:
        '`ORDER_SHIPMENT_NOT_FOUND`: the order has no parcel of the provider of this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`PARCEL_STATE_INVALID`: the parcel does not wait for its void, `details.state`.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const postUnkeptParcelConfirmationSchema = {
  operationId: 'confirmUnkeptParcel',
  summary: 'Confirm a label the shop could not keep was cancelled in the dashboard of its carrier',
  description:
    'A label the delivery provider made that the shop could not keep (the order changed while it ' +
    'was made) and whose carrier cannot be asked to void it (unkeptParcels of the order): the ' +
    'admin cancelled it in the dashboard of the carrier, the order forgets it and the alert ' +
    'parcels_void_pending lets the order go. Admin and root only.',
  params: {
    type: 'object',
    additionalProperties: false,
    properties: {
      orderId: idPathParam('the order'),
      parcelId: {
        type: 'string',
        minLength: 1,
        maxLength: 100,
        pattern: '^[A-Za-z0-9_.:-]+$',
        description: 'The number of the parcel at the provider (unkeptParcels[].parcelId).',
      },
    },
    required: ['orderId', 'parcelId'],
  },
  response: {
    200: { description: 'The order as the admin sees it.', $ref: 'ordersOrderResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description:
        '`ORDER_UNKEPT_PARCEL_NOT_FOUND`: the order keeps no label not kept of this number.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const getBouncedMailsSchema = {
  operationId: 'listBouncedMails',
  summary: 'List the mails of the buyers that did not arrive',
  description:
    'Each mail of a buyer whose bounce is watched (the money and the documents of an order, the ' +
    'statements of return, a pickup ready and its reminder) that the mail provider took and the ' +
    'mailbox gave back for good (a bounce or a drop the Event Webhook reported), each apart, the ' +
    'oldest first: the list the alert buyer_mails_bounced names. A mail is kept on its order or ' +
    'statement (bouncedMails of their cards) until the next mail of its kind arrives, the email ' +
    'changes, or an admin reached the buyer another way (DELETE ' +
    '/api/orders/{orderId}/bounced-mails). No address: the kind, the time and the text of the ' +
    'provider. Admin and root only.',
  querystring: { $ref: 'ordersBouncedMailsQuerySchema#' },
  response: {
    200: {
      description: 'A page of the mails.',
      $ref: 'ordersBouncedMailsResponseSchema#',
      examples: [
        {
          items: [
            {
              orderId: 1042,
              returnId: null,
              mail: 'orderPaid',
              at: '2026-12-07T10:15:00.000Z',
              reason: '550 5.1.1 <address>: Recipient address rejected: User unknown',
            },
          ],
          total: 1,
          page: 1,
          limit: 20,
        },
      ],
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const deleteBouncedMailsSchema = {
  operationId: 'clearBouncedMails',
  summary:
    'Forget the mails of a buyer that did not arrive: the admin reached the buyer another way',
  description:
    'The admin told the buyer of the order, another way than the mail (a phone, a chat), what the ' +
    'mails that did not arrive said: the order and its statements forget them (bouncedMails), the ' +
    'alert buyer_mails_bounced no longer counts them. A line `order.mails_reached` in the admin ' +
    'log names them; nothing to forget writes none. Admin and root only.',
  params: {
    type: 'object',
    additionalProperties: false,
    properties: { orderId: idPathParam('the order') },
    required: ['orderId'],
  },
  response: {
    200: { description: 'The order as the admin sees it.', $ref: 'ordersOrderResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description: '`ORDER_NOT_FOUND`: there is no such order.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const postReserveCancelSchema = {
  operationId: 'cancelOrderReserve',
  summary: 'Cancel the reserve of an order that waits for its payment',
  description:
    'An admin or root ends the reserve of an order that waits for its payment, as when a variant ' +
    'or a product of it was taken out of sale (their removal names such orders, `waitingOrderIds`): ' +
    'its payment page closes first (no payment can come for it after), then the order goes back ' +
    'to the cart of the buyer (unconfirmed) and its units are free. The buyer gets no mail: the ' +
    'order was never paid. A page that took the money already keeps the order ' +
    '(ORDER_ALREADY_PAID: the payment event marks it paid), a bank still deciding too ' +
    '(ORDER_PAYMENT_IN_PROGRESS), and nothing changes while the provider cannot be asked to close ' +
    'the page (PAYMENT_PROVIDER_UNAVAILABLE). A line `order.reserve_cancel` in the admin log.',
  params: {
    type: 'object',
    additionalProperties: false,
    properties: { orderId: idPathParam('the order') },
    required: ['orderId'],
  },
  response: {
    200: {
      description: 'The reserve ended.',
      type: 'object',
      additionalProperties: false,
      properties: {
        orderId: { type: 'integer' },
        status: { type: 'string', enum: ['unconfirmed'] },
      },
      required: ['orderId', 'status'],
      examples: [{ orderId: 512, status: 'unconfirmed' }],
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description: '`ORDER_NOT_FOUND`: there is no such order.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_STATUS_NOT_WAITING`: the order does not wait for its payment (paid, a cart, ' +
        'cancelled); `ORDER_ALREADY_PAID`: its page took the money, the payment event marks the ' +
        'order paid; `ORDER_PAYMENT_IN_PROGRESS`: the bank still decides on the payment.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
    503: {
      description:
        '`PAYMENT_PROVIDER_UNAVAILABLE`: the provider could not be asked to close the page, ' +
        'nothing changed.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for order list lookup
const getOrdersSchema = {
  operationId: 'getOrders',
  summary: 'Get orders',
  description:
    'Returns orders visible to the authenticated user, admin or root role, newest first by default (`sortBy=createdAt`). ' +
    'The cart (`pending`) is not an order and is not listed, GET /api/orders/current gives it. ' +
    'A paid order shows the prices it was paid with; an unconfirmed order of the user shows current prices, the items of variants a buyer does not see are removed from it. ' +
    '`paidFrom` and `paidTo` keep the orders paid in that period, from its start and before its end, cancelled ones too (`cancelledAt` says when); `sortBy=paidAt` lists the paid orders by the time of their payment. ' +
    '`statuses` takes a few statuses, `productId` the orders that hold a variant of a product, `variantId` the orders that hold the variant. The desk of an admin: `userId` (the orders of a buyer) and `q` (a number of an order, or a part of the email of the buyer, the name or the phone of the recipient, the city or the postal code of the address, a tracking number), each row names its `buyer`; `format=csv` gives every order of the filters as a file for the courier, without pages. What holds the orders from their sending: `holds` (reasons through commas, `any` or `none`; `holds=none&statuses=paid` are the paid orders that wait only for the shop) and `fraudWarnedFrom` (the orders the provider warned of after they were sent). The fiscal receipts: `receipts` (the orders with a receipt that waits or that the provider refused, `receiptsMadeTo` the ones made before a time); each row of an admin has its `holds`, `fraudWarnedAt` and `money` (the lines of the money journal of the order).',

  querystring: {
    $ref: 'ordersGetQuerySchema#',
    examples: [ordersListQueryExample],
  },

  response: {
    200: {
      description: 'Orders were returned successfully; a csv file with format=csv.',
      content: {
        'application/json': {
          schema: { $ref: 'ordersListResponseSchema#' },
          examples: { orders: { value: ordersListResponseExample } },
        },
        'text/csv': {
          schema: {
            type: 'string',
            description:
              'Order, Status, Paid at, Buyer email, Recipient, Phone, Method, Country, Postal code, City, Street, House, Apartment, Note, Delivery price, Items, Weight g, Weight complete, Total, Carrier, Tracking number, Shipping cost.',
          },
        },
      },
    },

    400: {
      description:
        'Invalid orders query parameters, including `CURSOR_INVALID` (a cursor of another sort or direction too), a status the list has not (`STATUS_INVALID`), a period of the payment that does not end after it starts (`PAID_PERIOD_INVALID`), such a period of the last change (`UPDATED_PERIOD_INVALID`) and the sort by the send without a cost without its filter (`SORT_SHIPPING_COST_MISSING_REQUIRES_FILTER`).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read orders.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        'The authenticated user is not allowed to read these orders; a filter of the desk of an admin for a buyer (`FILTER_FORBIDDEN`, `details.filter`); `MONEY_MANAGER_REQUIRED`: a sort by `total` asked by an admin without the right of the money (the list gives such an admin `total` and `itemsTotal` null, the csv an empty Total; the card of an order keeps its money).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading orders.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for single order lookup
// the tax documents of an order (docs/taxes.md)
const documentParams = {
  type: 'object',
  additionalProperties: false,
  required: ['orderId', 'documentId'],
  properties: {
    orderId: { type: 'string', pattern: '^[1-9][0-9]*$', description: 'Id of the order.' },
    documentId: { type: 'string', pattern: '^[1-9][0-9]*$', description: 'Id of the document.' },
  },
} as const;

// the documents of an order, the oldest first, as both routes of the documents answer them
const orderDocumentsResponse = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'kind',
          'number',
          'correctsId',
          'documentId',
          'net',
          'tax',
          'gross',
          'currency',
          'createdAt',
          'receipt',
        ],
        properties: {
          id: { type: 'integer' },
          kind: {
            type: 'string',
            enum: ['invoice', 'credit_note', 'receipt', 'return_receipt'],
          },
          number: {
            type: ['string', 'null'],
            description: 'The series and the number; null for a receipt.',
          },
          correctsId: { type: ['integer', 'null'], description: 'The document it corrects.' },
          documentId: {
            type: ['integer', 'null'],
            description: 'The document a receipt registers.',
          },
          net: { 'x-money': 'buyer', type: 'number' },
          tax: { 'x-money': 'buyer', type: 'number' },
          gross: { 'x-money': 'buyer', type: 'number' },
          currency: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          receipt: {
            type: ['object', 'null'],
            additionalProperties: false,
            required: ['provider', 'state', 'number', 'url', 'text', 'error'],
            properties: {
              provider: {
                type: ['string', 'null'],
                description: 'The provider that took it; null for a receipt not sent yet.',
              },
              state: { type: 'string', enum: ['pending', 'registered', 'refused', 'manual'] },
              number: { type: ['string', 'null'] },
              url: { type: ['string', 'null'] },
              text: { type: ['string', 'null'] },
              error: {
                type: ['string', 'null'],
                description:
                  'The last answer of the provider that was not a receipt (the code and its details), for an ' +
                  'admin; always null for the buyer.',
              },
            },
          },
        },
      },
    },
  },
} as const;

const getOrderDocumentsSchema = {
  operationId: 'getOrderDocuments',
  summary: 'List the tax documents of an order',
  description:
    'The invoices and credit notes the shop made of the order (an invoice at its payment when the ' +
    'shop makes one of every order or the buyer asked for one, a credit note when money for its ' +
    'goods went back, an invoice that reverses a credit note when that money came back), each ' +
    'with its number in its series and its sums (below 0 for a credit note), and the fiscal ' +
    'receipts registered for them at the provider (its state, number, link and the text the law ' +
    'asks to print). The buyer reads the documents of their own orders, an admin of any order.',
  params: { $ref: 'ordersGetByIdParamsSchema#' },
  response: {
    200: { description: 'The documents, the oldest first.', ...orderDocumentsResponse },
    404: {
      description: '`ORDER_NOT_FOUND`: no order with this id the user may read.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const getOrderDocumentPdfSchema = {
  operationId: 'getOrderDocumentPdf',
  summary: 'Get the PDF of an invoice or a credit note',
  description:
    'The document drawn from what the shop keeps of it, in the language of the shop (an official ' +
    'document), with the code and the text of the fiscal receipt registered for it at the top. ' +
    'Nothing is stored: the same document always draws the same. A receipt has no PDF of ours (the ' +
    'link of its provider).',
  params: documentParams,
  response: {
    200: {
      description: 'The PDF.',
      content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
    },
    404: {
      description:
        '`ORDER_NOT_FOUND`: no order with this id the user may read. `TAX_DOCUMENT_NOT_FOUND`: ' +
        'the order has no invoice or credit note of this id.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const postReceiptConfirmationSchema = {
  operationId: 'confirmReceiptByHand',
  summary: 'Confirm a fiscal receipt registered by hand',
  description:
    'A fiscal receipt of the order that waits or that the provider refused (docs/taxes.md): the ' +
    'root or a money admin registered it by hand at the fiscal service and gives the number it got there, and the ' +
    'link to check it when there is one. The receipt is `manual` from then on and is not sent ' +
    'again; the buyer gets its mail now ("Your receipt", "Your return receipt" or "Corrected ' +
    'receipt", once), with the number and the link given. Root and a money admin only.',
  params: documentParams,
  body: {
    type: 'object',
    additionalProperties: false,
    required: ['number'],
    properties: {
      number: {
        type: 'string',
        minLength: 1,
        maxLength: 100,
        pattern: '\\S',
        description: 'The number of the receipt at the fiscal service.',
      },
      url: {
        type: ['string', 'null'],
        format: 'uri',
        maxLength: 2048,
        pattern: '^https://\\S+$',
        description: 'The page of the fiscal service to check it at, on https (the buyer sees it).',
      },
    },
    examples: [{ number: 'A-4AM4GHCNGLVNYA', url: null }],
  },
  response: {
    200: {
      description: 'The documents of the order, the receipt confirmed.',
      ...orderDocumentsResponse,
    },
    400: { description: 'Invalid body.', $ref: 'errorResponseSchema#' },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description:
        '`TAX_DOCUMENT_NOT_FOUND`: the order has no receipt of this id (an invoice or a credit ' +
        'note is not one).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`RECEIPT_STATE_INVALID`: the receipt is registered or confirmed already ' +
        '(`details.state`).',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
  },
} satisfies FastifySchema;

const getOrderByIdSchema = {
  operationId: 'getOrderById',
  summary: 'Get order by id',
  description:
    'Returns one order by id if it is visible to the authenticated user. For the owner of an order that is not confirmed (the cart or an order that lost its reservation, `unconfirmed`), item prices are brought to current variant prices before the order is returned, ' +
    'and the order loses the items of variants a buyer does not see; an order waiting for its payment keeps them (`variant.forSale: false`), its payment page names the ones taken out of sale. ' +
    'Each item shows `variant.stock`, so the page can mark the items there is not enough of before the order is confirmed again. ' +
    'An admin or root also gets the sends with their cost, the weight, the statements, what holds the order from its sending (`holds`), the warning of the provider about an order already sent (`fraudWarnedAt`) and the money of the order from the money journal (`money`, short: the event, the part, the sum, where a refund stands, when).',

  params: {
    $ref: 'ordersGetByIdParamsSchema#',
    examples: [orderIdParamsExample],
  },

  response: {
    200: {
      description: 'Order was returned successfully.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [waitingOrderExample],
    },

    400: {
      description: 'Invalid order id.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to read this order.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to read this order.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_NOT_FOUND`: no order with this id the user may read.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description: '`RESOURCE_BUSY`: the order is being changed by another request, try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while loading order.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for admin order status update: the steps of a pickup
const patchOrderStatusSchema = {
  operationId: 'updateOrderStatus',
  summary: 'Update the status of a pickup',
  description:
    'Takes a pickup one step: a paid pickup becomes ready to be collected (shipped), a ready one collected (delivered), and one step back: a collected pickup ready again, a ready one paid. A step over (paid straight to delivered) is not one. ' +
    'An order sent by parcels (by hand or by a carrier) has no step of its own: it follows the state of its parcels (`ORDER_STATUS_FOLLOWS_PARCELS`): shipped once its first parcel is gone, delivered once all are delivered, at the latest delivery; an admin records the send by hand (POST /api/orders/{orderId}/shipments) and steps a parcel (POST /api/orders/{orderId}/shipments/{shipmentId}/state). ' +
    'A pickup something would hold were it waiting (`holds`: a dispute of its payment, a refund made by hand root has not decided on, a warning or a review of the provider) is not made ready (`ORDER_ON_HOLD`), nor handed over once ready (`ORDER_ON_HOLD`: the step back to paid holds it for root and the system). ' +
    'A step back to paid puts the goods on the shelf again: the rows of the open statements of the order that wait for their goods come back to the stock in the same step (a line `return.receive` of the admin log for each statement) and their money goes back right after (a refund that cannot start is logged, the rows wait for `POST /api/returns/{returnId}/refund`); a statement of the form without the code no admin accepted yet waits for the check. ' +
    'The body names the status the page saw the order in (`from`): the step goes only from it. An order in another status now (another admin moved it meanwhile, or the page was loaded before it was collected) is `ORDER_STATUS_CHANGED` with the status now, checked before any other refusal of the step, and nothing changes. ' +
    'Every step is written to the admin log. The buyer is mailed after each step, unless the account is deleted: ready for pickup, collected, and a short notice for a step back that says nothing of the reason, the admin explains it in the chat; a mail that fails is only logged and never undoes the status. ' +
    'This operation is restricted to privileged users. A cancel is a statement of return: POST /api/returns with the reason `shop_cancel` for a paid order not sent (or a pickup not collected), `refused` for a parcel the buyer refused.',

  params: {
    $ref: 'ordersUpdateStatusParamsSchema#',
    examples: [orderIdParamsExample],
  },

  body: {
    $ref: 'ordersUpdateStatusBodySchema#',
    examples: [updateOrderStatusBodyExample],
  },

  response: {
    200: {
      description: 'Order status was updated successfully.',
      $ref: 'ordersUpdateStatusResponseSchema#',
      examples: [shippedOrderExample],
    },

    400: {
      description:
        'Invalid order status update request. `VALIDATION_ERROR`: a field breaks the request schema (no `from` or one that is no status of an order, a field it does not know). ' +
        '`STATUS_INVALID`: not a status an admin sets (the request schema refuses it first). ' +
        '`DELIVERED_AT_NOT_ALLOWED`: the moment of the hand-over with any other step. `ORDER_DELIVERED_AT_INVALID`: a moment before the payment or of the future.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to update order status.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The authenticated user is not allowed to update order status.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_NOT_FOUND`: no order with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_STATUS_FOLLOWS_PARCELS`, `details: { orderId }`: the order is sent by parcels, it follows them. ' +
        '`ORDER_STATUS_TRANSITION_INVALID`: the pickup is there, its status does not allow the step, `details: { status, requested }` ' +
        '(shipped from paid, or back from delivered; delivered from shipped; paid back from shipped). `ORDER_ON_HOLD`: something holds the paid pickup from being made ready, `details: { orderId, holds }` with the reasons (dispute, hand_refund, fraud_warning, payment_review), each once; it stays paid. The same for a pickup ready at the shop taken to delivered while something would hold it were it waiting (dispute open or lost, hand_refund, fraud_warning root has not decided on): it stays shipped, the step back to paid holds it there. `ORDER_HAS_OPEN_REFUSAL`: the refusal of the pickup is open, it is not collected meanwhile. `ORDER_STATUS_CHANGED`, `details: { orderId, status }`: the order is not in the status the page saw (`from`), another request moved it meanwhile; checked before every other refusal of the step but the two above, nothing changed, `status` is the status now, reload the order. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while updating order status.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for one step of many pickups
const postOrdersStatusSchema = {
  operationId: 'updateOrdersStatus',
  summary: 'Update the status of many pickups',
  description:
    'Moves many pickups one step: ready (shipped, from paid), collected (delivered, from shipped), or one step back, the way `PATCH /api/orders/{orderId}/status` takes them. An order sent by parcels follows them and answers `ORDER_STATUS_FOLLOWS_PARCELS`. Each ' +
    'order goes on its own, in a transaction of its own: the admin log and the mail of each. A mail ' +
    'cannot be taken back, so an order that cannot take the step does not stop the others: each ' +
    'order gets its answer. Each order names the status the page saw it in (`from`): an order in another status now answers `ORDER_STATUS_CHANGED` with `details: { orderId, status }` (the status now) and takes no step. An order named twice with the same `from` is answered twice: the first takes the step, the second answers that the order is in another status now (`ORDER_STATUS_CHANGED`). A pickup something holds (from being made ready, or from its hand-over) answers `ORDER_ON_HOLD` with `details.holds` (the reasons) and the others take the step. Admin and root only.',

  body: {
    $ref: 'ordersBulkStatusBodySchema#',
    examples: [
      {
        status: 'shipped',
        orders: [
          { orderId: 41, from: 'paid' },
          { orderId: 42, from: 'paid' },
        ],
      },
    ],
  },

  response: {
    200: {
      description: 'Each order with its answer.',
      $ref: 'ordersBulkStatusResponseSchema#',
      examples: [
        {
          results: [
            { orderId: 41, ok: true, status: 'shipped' },
            {
              orderId: 42,
              ok: false,
              errorCode: 'ORDER_STATUS_CHANGED',
              details: { orderId: 42, status: 'shipped' },
            },
          ],
        },
      ],
    },
    400: {
      description:
        'Invalid request (VALIDATION_ERROR): no orders or more than 100, a status an admin does not set, an order without `from`, ' +
        'a moment or an id that breaks the request schema.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to update order status.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'The current actor is not admin or root (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while updating the orders.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the send by hand of a paid manual order
const postSendSchema = {
  operationId: 'recordOrderSend',
  summary: 'Record the send of a manual order',
  description:
    'Records the send by hand of a paid manual order, or of the units a shipped manual order still has with no live parcel (an order made manual after the carrier took a parcel of it: the order stays shipped and is delivered only once those units are): its parcels (`shipments`: each with the carrier, the tracking number, the link, what the shop pays the carrier, each only if known, a number and a link each need the carrier, a link may come without a number; and its boxes with the units of each item, every unit in one box; the one parcel given without boxes, or none given, gets one box of every unit). The order follows its parcels: it is shipped with them, delivered once an admin marks every parcel delivered (POST /api/orders/{orderId}/shipments/{shipmentId}/state). ' +
    'What the shop pays the carrier is a line of the money journal, written in the same transaction (a cost of 0 writes none); a cost above 0 is money of the shop: root and an admin with the right of the money only (`MONEY_MANAGER_REQUIRED`). An order something holds (`holds`: a dispute of its payment, a refund made by hand root has not decided on, a warning or a review of the provider) is not sent (`ORDER_ON_HOLD`). ' +
    'The send is written to the admin log (`order.ship`) with its parcels, and the status of the order when it moved; the buyer is mailed that the order is shipped when it moved, unless the account is deleted (a mail that fails is only logged). Admin and root only. A pickup has no send (PATCH /api/orders/{orderId}/status), the parcels of a carrier are made by POST /api/orders/{orderId}/parcels.',

  params: {
    $ref: 'ordersUpdateStatusParamsSchema#',
    examples: [orderIdParamsExample],
  },

  body: {
    $ref: 'ordersSendBodySchema#',
    examples: [{ shipments: [{ carrier: 'DHL', trackingNumber: 'JD0146000123', cost: 7.5 }] }],
  },

  response: {
    200: {
      description: 'The order, shipped, with its parcels.',
      $ref: 'ordersUpdateStatusResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a field breaks the request schema (a link that is not https, a cost with a fraction of a cent, a text too long). ' +
        '`SHIPMENT_NOT_ALLOWED`: the order is a pickup or goes by a carrier of the delivery provider (its parcels are made by POST /api/orders/{orderId}/parcels). ' +
        '`PARCEL_ITEMS_MISMATCH`: the boxes of the parcels do not hold every unit that travels, no more and no less (several parcels each need their boxes), `details.items` `[{ orderItemId, units, packed }]`. `SHIPMENT_BOX_SIZES_INVALID`: a box with some of its weight and sizes but not all four. ' +
        '`SHIPMENT_CARRIER_REQUIRED`: a number or a link without the carrier. `SHIPMENT_CARRIER_INVALID`, `SHIPMENT_NUMBER_INVALID`: a text of only spaces.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`INSUFFICIENT_ROLE`: not admin or root. `MONEY_MANAGER_REQUIRED`: a cost above 0 from an admin without the right of the money.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_NOT_FOUND`: no order with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_STATUS_NOT_ALLOWED`: the order has nothing left to send (sent already, a second request of the same send, or neither paid nor shipped), `details.status`. `ORDER_ON_HOLD`: something holds the order from its sending, `details: { orderId, holds }` with the reasons (dispute, hand_refund, fraud_warning, payment_review), each once; the order stays paid. `PARCELS_EXIST`: the send names units a parcel of the delivery provider the carrier took holds already (the order was made manual while that parcel waited for its void), `details: { orderId }`. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while recording the send.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for a step of a parcel to the buyer
const postParcelStateSchema = {
  operationId: 'stepOrderParcel',
  summary: 'Step a parcel of an order',
  description:
    'Marks a parcel of a carrier of the delivery provider that is only made sent (from created: the carrier took it and says nothing of it), at the moment of the database, never while something holds the order from its sending (`ORDER_ON_HOLD`: the event of the carrier still moves the parcel, a fact, and the order waits); marks a parcel of a carrier on its way back (returning) the carrier says nothing more of back at the shop (returned) or lost, which any admin does (no sum is written), the order following its parcels as after such an event of the carrier, or takes such an end marked by mistake back to returning while no statement made since the parcel went has a result on its units (`PARCEL_STATEMENT_SETTLED`); marks a parcel to the buyer delivered (from sent: a send by hand, or a parcel of a carrier the carrier says nothing more of), at the moment given (`deliveredAt`, now when none), or takes such a delivery back to sent. Only a delivery an admin marked goes back (`stateByHand`); one the carrier told is a fact (`PARCEL_STATE_INVALID`). An event of the carrier writes its state over the one of the admin: a parcel the admin sent moves on with the events further on; on a parcel the admin ended, the same end of the carrier takes it over (a delivery its own moment), a different one only when it is later by the clock of the carrier than the step of the admin (an event of its way back tells nothing new of an end back or lost). ' +
    'The order follows its parcels: shipped once its first parcel is gone (unless something holds it from its sending), delivered once every parcel is (one at least delivered, the others back or lost with what they hold in statements, no refusal open), at the latest delivery, from which the period of withdrawal counts; shipped again once a parcel is on its way again. ' +
    'The body names the state the page saw the parcel in (`from`): the step goes only from it. A parcel in another state now (another admin or the carrier moved it meanwhile) is `PARCEL_STATE_CHANGED` with the state now, checked before any other refusal of the step but the order and the parcel not found, and nothing changes. ' +
    'The step is written to the admin log (`order.parcel_send`, `order.parcel_deliver`, `order.parcel_deliver_back`, `order.parcel_return`, `order.parcel_lose`, `order.parcel_end_undo`) with the status of the order when it moved. The buyer is mailed when the order moved, unless the account is deleted: shipped, delivered, or a short notice to ignore that mail; a mail that fails is only logged. Admin and root only.',

  params: {
    $ref: 'ordersShipmentParamsSchema#',
    examples: [{ orderId: '1', shipmentId: '3' }],
  },

  body: {
    $ref: 'ordersParcelStateBodySchema#',
    examples: [
      { from: 'sent', state: 'delivered' },
      { from: 'created', state: 'sent' },
      { from: 'returning', state: 'lost' },
    ],
  },

  response: {
    200: {
      description: 'The order, with its parcels and its status now.',
      $ref: 'ordersUpdateStatusResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a field breaks the request schema. `PARCEL_STEP_INVALID`: the step goes to the state the page saw. `DELIVERED_AT_NOT_ALLOWED`: the moment with the step to sent. `PARCEL_DELIVERED_AT_INVALID`: a moment before the send of the parcel or of the future, `details.shipmentId`.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: '`INSUFFICIENT_ROLE`: not admin or root.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_NOT_FOUND`: no order with this id. `SHIPMENT_NOT_FOUND`: no parcel to the buyer of this order with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`PARCEL_STATE_CHANGED`, `details: { shipmentId, state }`: the parcel is not in the state the page saw (`from`), nothing changed, `state` is the state now, reload the order. `PARCEL_STATE_INVALID`, `details: { shipmentId, state }`: the parcel does not take the step: to delivered from sent only (a parcel going back, back, lost or voided is for the carrier to move), to sent only a parcel of the delivery provider only made and a delivery an admin marked, to returned or lost only a parcel on its way back (returning), to returning only an end back or lost an admin marked. `PARCEL_STATEMENT_SETTLED`, `details: { shipmentId }`: a statement made since the parcel went has a result on its units (goods taken, written off, money decided), the end stays. `ORDER_ON_HOLD`, `details: { orderId, holds }`: something holds the order from its sending (dispute, hand_refund, fraud_warning, payment_review), each reason once; the parcel is not sent by hand. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while stepping the parcel.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// what the item routes of an unconfirmed order share
const UNCONFIRMED_ITEMS =
  'Works on an own order that lost its reservation (`unconfirmed`), the same way the cart item routes work on the cart. ' +
  'The answer is the order at current prices, without the items of variants a buyer does not see; confirm it again with POST /api/orders/current/confirm and its `orderId`.';

const orderItemsErrorResponses = {
  401: {
    description: 'Authentication is required to change an order.',
    $ref: 'errorResponseSchema#',
  },
  403: {
    description: 'Only a user changes the items of own orders (INSUFFICIENT_ROLE).',
    $ref: 'errorResponseSchema#',
  },
  409: {
    description:
      '`OUT_OF_STOCK` with `details { variantId, available, requested }`: not enough free stock. ' +
      '`ORDER_NOT_EDITABLE`: the order was confirmed by another request meanwhile. `RESOURCE_BUSY`: try again.',
    $ref: 'errorResponseSchema#',
  },
  500: {
    description: 'Unexpected server error while changing the order.',
    $ref: 'errorResponseSchema#',
  },
} as const;

// Schema for adding item to an unconfirmed order
const postOrderItemsSchema = {
  operationId: 'addOrderItem',
  summary: 'Add item to an unconfirmed order',
  description: `Adds a variant to an own unconfirmed order. ${UNCONFIRMED_ITEMS}`,

  params: {
    $ref: 'ordersGetByIdParamsSchema#',
    examples: [orderIdParamsExample],
  },

  body: {
    $ref: 'ordersCurrentAddItemBodySchema#',
    examples: [addCurrentOrderItemBodyExample],
  },

  response: {
    200: {
      description: 'Item was added to the order.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [unconfirmedOrderExample],
    },
    400: {
      description: 'Invalid order id or add item request (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_NOT_FOUND`: no own unconfirmed order with this id. `VARIANT_NOT_FOUND`: the variant is not in the catalog or a buyer does not see it.',
      $ref: 'errorResponseSchema#',
    },
    ...orderItemsErrorResponses,
  },
} satisfies FastifySchema;

// Schema for updating item of an unconfirmed order
const patchOrderItemsSchema = {
  operationId: 'updateOrderItem',
  summary: 'Update an item of an unconfirmed order',
  description: `Updates quantity for an item of an own unconfirmed order. ${UNCONFIRMED_ITEMS}`,

  params: {
    $ref: 'ordersOrderItemParamsSchema#',
    examples: [orderItemParamsExample],
  },

  body: {
    $ref: 'ordersCurrentUpdateItemBodySchema#',
    examples: [updateCurrentOrderItemBodyExample],
  },

  response: {
    200: {
      description: 'Order item was updated.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [unconfirmedOrderExample],
    },
    400: {
      description: 'Invalid ids or update item request (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_ITEM_NOT_FOUND`: no such item in an own unconfirmed order with this id. `VARIANT_NOT_FOUND`: the variant of the item is not for sale any more, remove the item.',
      $ref: 'errorResponseSchema#',
    },
    ...orderItemsErrorResponses,
  },
} satisfies FastifySchema;

// Schema for removing item from an unconfirmed order
const deleteOrderItemsSchema = {
  operationId: 'deleteOrderItem',
  summary: 'Delete an item of an unconfirmed order',
  description: `Removes an item from an own unconfirmed order. ${UNCONFIRMED_ITEMS}`,

  params: {
    $ref: 'ordersOrderItemParamsSchema#',
    examples: [orderItemParamsExample],
  },

  response: {
    200: {
      description: 'Order item was removed.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [{ ...unconfirmedOrderExample, total: 0, items: [] }],
    },
    400: {
      description: 'Invalid ids (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_ITEM_NOT_FOUND`: no such item in an own unconfirmed order with this id.',
      $ref: 'errorResponseSchema#',
    },
    ...orderItemsErrorResponses,
  },
} satisfies FastifySchema;

// Schema for the owner cancelling the payment of a waiting order
const postCancelPaymentSchema = {
  operationId: 'cancelOrderPayment',
  summary: 'Cancel the payment of an order',
  description:
    'The owner cancels the payment of an own order that waits for it (`waiting`), for example after coming back from the payment page without paying. ' +
    'The payment page is closed first at its payment provider, so no payment can come for it any more; then the reservation is released and the order becomes `unconfirmed` with its items and its delivery. ' +
    'The owner can change its items (POST/PATCH/DELETE /api/orders/{orderId}/items) and confirm it again with POST /api/orders/current/confirm.',

  params: {
    $ref: 'ordersGetByIdParamsSchema#',
    examples: [orderIdParamsExample],
  },

  response: {
    200: {
      description: 'The payment was cancelled, the order is unconfirmed.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [unconfirmedOrderExample],
    },
    400: {
      description: 'Invalid order id (VALIDATION_ERROR).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to cancel a payment.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only a user cancels the payment of own orders (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: 'No own order with this id (ORDER_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_ALREADY_PAID`: the payment came first, the order is paid. `ORDER_PAYMENT_IN_PROGRESS`: the bank is still deciding on the payment. ' +
        '`ORDER_STATUS_NOT_WAITING`: the order does not wait for a payment. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while cancelling the payment.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        '`REDIS_UNAVAILABLE`, or `PAYMENT_PROVIDER_UNAVAILABLE`: the payment provider did not close the payment page, nothing was changed, try again.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// a paid order the buyer withdrew from before it was sent: cancelled, the goods and the money back
const withdrawnOrderExample = {
  ...shippedOrderExample,
  status: 'cancelled',
  cancelledAt: '2026-01-02T09:00:00.000Z',
  returnStatus: 'full',
  withdrawalOpen: false,
  withdrawals: [
    {
      id: 12,
      code: 'W42-1',
      statedAt: '2026-01-02T09:00:00.000Z',
      source: 'account',
      basis: 'withdrawal',
      reason: null,
      step: 'closed',
      closedAt: '2026-01-02T09:00:05.000Z',
      parcels: [],
      refundedTotal: 104.97,
      refunds: [
        {
          way: 'payment',
          method: null,
          state: 'sent',
          goods: 99.98,
          delivery: 4.99,
          deduction: 0,
          wayBack: 0,
          amount: 104.97,
          at: '2026-01-02T09:00:05.000Z',
          bankReference: null,
        },
      ],
      items: [
        {
          id: 31,
          orderItemId: 1,
          quantity: 2,
          amount: 99.98,
          money: 'refunded',
          refundedAt: '2026-01-02T09:00:05.000Z',
          refusal: null,
        },
      ],
    },
  ],
  withdrawable: [],
};

const withdrawalBodyExample = {
  items: [{ orderItemId: 1, quantity: 2 }],
  description: 'It does not fit.',
};

const returnProofParamsExample = { orderId: '1', returnId: '12' };

const returnProofBodyExample = {
  carrier: 'DHL',
  trackingNumber: 'JD0146000123',
  trackingUrl: 'https://track.example.com/JD0146000123',
};

// Schema for the buyer withdrawing from the contract
const postWithdrawalSchema = {
  operationId: 'withdrawFromOrder',
  summary: 'Withdraw from the contract',
  description:
    'The buyer withdraws from the contract of an own paid, shipped or delivered order, from the ' +
    'whole of it or the units named (`items`; without it whatever is left of the order that has the ' +
    'right of withdrawal). A delivered order can be withdrawn from until `withdrawalEndsAt`; a ' +
    'paid or shipped one at any time. An item whose product has no right of withdrawal ' +
    '(perishable, personalised, periodical) is not taken. The shop answers with a mail that the ' +
    'statement was registered, with the date and time of it. For a paid order that was not sent the ' +
    'goods stay with the shop, the order is cancelled when it is all of it, and the money goes ' +
    'back at once (a second mail when it is back). For a sent order the shop waits for the ' +
    'parcel: the buyer writes its carrier and number with ' +
    '`POST /api/orders/{orderId}/returns/{returnId}/proof`. The statement and its path are ' +
    '`withdrawals` of the answer, what can still be stated `withdrawable`. At most ' +
    '`LIMIT_WITHDRAWAL_PER_USER` statements an hour.',

  params: {
    $ref: 'ordersGetByIdParamsSchema#',
    examples: [orderIdParamsExample],
  },
  body: { $ref: 'ordersWithdrawBodySchema#', examples: [withdrawalBodyExample] },

  response: {
    201: {
      description: 'The statement was made: the order with it.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [withdrawnOrderExample],
    },
    400: {
      description:
        'Invalid order id or body (VALIDATION_ERROR); nothing left to withdraw from ' +
        '(RETURN_ITEMS_REQUIRED), an item named twice (RETURN_ITEMS_REPEATED), units that are not ' +
        'whole units above 0 (RETURN_QUANTITY_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to withdraw.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only a user withdraws from own orders (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'No own order with this id (ORDER_NOT_FOUND), or an item is not one of the order ' +
        '(RETURN_ITEM_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The order is not paid, shipped or delivered (RETURN_ORDER_NOT_RETURNABLE); more units ' +
        'than are left (RETURN_QUANTITY_EXCEEDED); an item without the right of withdrawal ' +
        '(RETURN_ITEM_NOT_RETURNABLE); the period of a delivered order is over (RETURN_PERIOD_OVER). ' +
        '`RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description:
        'Too many requests in an hour (RATE_LIMITED): every request counts, those that were ' +
        'refused too.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while withdrawing.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the buyer telling how they sent the goods back
const postReturnProofSchema = {
  operationId: 'provideReturnProof',
  summary: 'Tell how the goods were sent back',
  description:
    'The buyer writes the carrier and the number of the parcel they sent the goods back with (and ' +
    'a link to follow it) for a statement of their own that still waits for its goods. The ' +
    'statement is then in the step `proof_provided` and the shop checks it; the buyer may correct ' +
    'what they wrote until the shop confirms it (`proof_confirmed`). The buyer may tell what they ' +
    'paid the carrier (`buyerPaid`), a hint the shop checks against the receipt. When the goods go ' +
    'back in more than one parcel, the buyer names the rows and the units this parcel carries ' +
    '(`items`): the units that wait and are not named go into a statement of their own, with the ' +
    'next code, mailed to the buyer, for a parcel of their own. A statement for a paid order ' +
    'that was not sent has no goods to send. The answer is the order with its `withdrawals`.',

  params: { $ref: 'ordersReturnProofParamsSchema#', examples: [returnProofParamsExample] },
  body: { $ref: 'ordersReturnProofBodySchema#', examples: [returnProofBodyExample] },

  response: {
    200: {
      description: 'The proof was written: the order.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        'Invalid ids or body (VALIDATION_ERROR); a carrier or a number that is empty, or a link ' +
        'that is not https (RETURN_PROOF_INVALID); a sum paid that is not money (RETURN_PARCEL_SUM_INVALID).',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required to write the proof.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only a user writes the proof of own statements (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        'No statement of an own order with this id (RETURN_NOT_FOUND); a row of `items` is not one ' +
        'of it (RETURN_ITEM_NOT_FOUND).',
      $ref: 'errorResponseSchema#',
    },
    429: {
      description: 'Too many requests in an hour (RATE_LIMITED).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'The statement is closed (RETURN_ALREADY_CLOSED); no row of it waits for goods ' +
        '(RETURN_NOTHING_WAITING); the shop confirmed the proof already ' +
        '(RETURN_PROOF_ALREADY_CONFIRMED); the shop recorded the parcel itself, which is the ' +
        "shop's to change (RETURN_PARCEL_EXISTS); a row of `items` whose goods do not wait " +
        '(RETURN_ITEM_NOT_EXPECTED) or holds fewer units (RETURN_QUANTITY_EXCEEDED). `RESOURCE_BUSY`: ' +
        'try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while writing the proof.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the details of a send and what the shop pays the carrier
const patchShipmentSchema = {
  operationId: 'updateOrderShipment',
  summary: 'Write the cost of a send and correct its details',
  description:
    'An admin or root writes what the shop pays the carrier when the invoice comes and corrects the carrier, the number and the link of a send. ' +
    'The details change only on the send on its way of a shipped order (`SHIPMENT_NOT_EDITABLE` otherwise) and the buyer is mailed all of them, never the cost. ' +
    'The cost is written while the shop owes the carrier for the send, whatever became of the order (`SHIPMENT_COST_NOT_OWED` for a voided parcel of the delivery provider, whose cost the carrier gave back), and it is not mailed. ' +
    'It is a line of the money journal in the same transaction: the first cost above 0, then each other cost a new line of the difference that names the first one (a past period of the reports does not change); a cost written is corrected, never cleared, and 0 while none is written writes nothing. ' +
    'A request that changes nothing writes no line to the admin log and sends no mail. The answer is the order with its sends.',

  params: { $ref: 'ordersShipmentParamsSchema#' },
  body: {
    $ref: 'ordersShipmentUpdateBodySchema#',
    examples: [{ cost: 7.5 }, { carrier: 'UPS', trackingNumber: '1Z999AA10123456784' }],
  },

  response: {
    200: {
      description: 'The send is changed (or was as asked) and the order is returned.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a field breaks the request schema, nothing is sent. `NO_FIELDS_TO_UPDATE`: only fields the schema does not name. `SHIPMENT_CARRIER_REQUIRED`: a number or a link without the carrier. `SHIPMENT_CARRIER_INVALID`, `SHIPMENT_NUMBER_INVALID`: a text of only spaces.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only an admin or root changes a send (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_NOT_FOUND`: no order with this id. `SHIPMENT_NOT_FOUND`: the order has no send with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`SHIPMENT_NOT_EDITABLE`: the details of a send change only while the order is shipped; the carrier of a parcel of the delivery provider never changes. `SHIPMENT_COST_NOT_OWED`: the shop owes the carrier nothing for this send: a voided parcel of the delivery provider. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while changing the send.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the correction of where a paid order goes
const patchOrderDeliverySchema = {
  operationId: 'updateOrderDelivery',
  summary: 'Correct where a paid order goes',
  description:
    'An admin or root corrects the recipient, the address or the note of a paid order until it is sent. The method and the price stay: a buyer who wants another method cancels and orders again. ' +
    'The person can be changed alone; an address is sent whole and is checked the way the confirmation checks it (the country the shop delivers to, the postal code of that country), a pickup has none. ' +
    'The change goes to the admin log with the old and the new value of each field and the buyer is mailed the new data, unless the account is deleted. A request that changes nothing writes no line and sends no mail. The answer is the order.',

  params: {
    $ref: 'ordersGetByIdParamsSchema#',
    examples: [orderIdParamsExample],
  },
  body: {
    $ref: 'ordersDeliveryUpdateBodySchema#',
    examples: [
      {
        address: {
          country: 'UA',
          postalCode: '01001',
          city: 'Kyiv',
          street: 'Khreshchatyk',
          house: '1',
          apartment: '12',
        },
      },
    ],
  },

  response: {
    200: {
      description: 'The delivery is corrected (or was as asked) and the order is returned.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [waitingOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a field breaks the request schema, nothing is sent. `NO_FIELDS_TO_UPDATE`: only fields the schema does not name. `RECIPIENT_FIRST_NAME_INVALID`, `RECIPIENT_LAST_NAME_INVALID`: a name without a letter or with a digit. `RECIPIENT_PHONE_INVALID`: a phone of another form (the request schema refuses it first, so over HTTP it is `VALIDATION_ERROR`). ' +
        '`DELIVERY_ADDRESS_NOT_ALLOWED`: an address for a pickup. `DELIVERY_CARRIER_NOT_ALLOWED`: a carrier or the method for an order that goes by no carrier. `DELIVERY_COUNTRY_NOT_ALLOWED`: the shop does not deliver to the country. `DELIVERY_REGION_NOT_SERVED`: the address is in a territory of another tax and other customs within the code of its country (the Canary Islands, Ceuta, Melilla, the overseas parts of France, Jersey, Guernsey, the Isle of Man, Northern Ireland and more, docs/delivery.md), `details.country`, `details.postalCode`. `DELIVERY_POSTAL_CODE_INVALID`, `DELIVERY_CITY_INVALID`, `DELIVERY_STREET_INVALID`, `DELIVERY_HOUSE_INVALID`: a part of the address that is not one. `DELIVERY_CUSTOMS_DATA_MISSING`: the new country has customs and a product of the order has no customs code or country of origin, `details.products` `[{ productId, name }]`.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description: 'Only an admin or root corrects a delivery (INSUFFICIENT_ROLE).',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`ORDER_NOT_FOUND`: no order with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`ORDER_DELIVERY_NOT_EDITABLE`: only a paid order changes, `details.status` is the status it has. `ORDER_DELIVERY_COUNTRY_LOCKED`: the tax of the order is fixed for the country of the confirmation (`details.country`), its documents with it: another country is a new order. `PARCELS_EXIST`: the order of a carrier has a parcel of the provider that is not voided, and its label carries the person, the address and the carrier: only the note changes until the parcels are voided (POST /api/orders/{orderId}/parcels/void); the carrier alone changes once no parcel is only made (the parcels the carrier took keep theirs, the units left go with the new one). `DELIVERY_SERVICE_UNAVAILABLE`: the carrier is not among the prices of the delivery provider for the order and the address now. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while correcting the delivery.',
      $ref: 'errorResponseSchema#',
    },
    503: {
      description:
        '`DELIVERY_PROVIDER_UNAVAILABLE`: the delivery provider does not answer the price of the carrier picked.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Schema for the decision of root on what holds a paid order
const postCarrierMoneySchema = {
  operationId: 'recordCarrierMoney',
  summary: 'Record money a carrier paid for a send',
  description:
    'A root (or an admin root allowed to handle the money, `canManageMoney`) records money a carrier ' +
    'paid the shop outside the app for a send of the order it lost or damaged, on the day it really ' +
    'came. The money journal gets one line `money.received` of the purpose `shipping` that names ' +
    'the send: money of the shop, not a cost of the send and counted by no statement; the journal of ' +
    'the admins gets `order.carrier_money`. No mail. The answer is the order.',

  params: { $ref: 'ordersShipmentParamsSchema#' },
  body: {
    $ref: 'ordersCarrierMoneyBodySchema#',
    examples: [
      {
        amount: 25,
        method: 'bank_transfer',
        note: 'The carrier lost the parcel and paid its value.',
        at: '2026-11-12T10:00:00.000Z',
      },
    ],
  },

  response: {
    200: {
      description: 'The money was recorded: the order.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a wrong field. `MONEY_RECEIVED_INVALID`: a sum that is not above 0 to ' +
        'the cent. `MONEY_RECEIVED_NOTE_REQUIRED`: no way or a note of spaces only. ' +
        '`MONEY_RECEIVED_AT_INVALID`: a day of the future or before the send.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`INSUFFICIENT_ROLE`: only an admin or root; `MONEY_MANAGER_REQUIRED`: only root and an ' +
        'admin root allowed to handle the money; `MONEY_RECEIVED_FORBIDDEN`: the database refused ' +
        'the actor the same way.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`MONEY_RECEIVED_NOT_FOUND`: the order has no send with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`MONEY_RECEIVED_NOT_SENT`: a parcel the carrier never had (made, waiting for its void, ' +
        'voided). `MONEY_RECEIVED_REPEATED`: the same money of the send is recorded already (the ' +
        'same sum, way, day and note). `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postCarrierMoneyCorrectionSchema = {
  operationId: 'correctCarrierMoney',
  summary: 'Correct money a carrier paid, written wrong',
  description:
    'A root (or an admin root allowed to handle the money, `canManageMoney`) corrects the sum of a ' +
    'line `money.received` of a send of the order a person wrote wrong. The line keeps its sum: ' +
    'the money journal gets one line `money.correction` that names it (`coversId`), the ' +
    'difference, with the note; the reports count it apart in the period it is written (a past ' +
    'period does not change), and it is no cost of the send; the journal of the admins gets ' +
    '`order.carrier_money_correct`. No mail. The answer is the order.',

  params: {
    $ref: 'ordersMoneyLineParamsSchema#',
    examples: [{ orderId: '41', moneyLogId: '512' }],
  },
  body: {
    $ref: 'ordersCarrierMoneyCorrectionBodySchema#',
    examples: [{ amount: 20, note: 'The carrier paid 20, not 25: the bank statement.' }],
  },

  response: {
    200: {
      description: 'The correction was recorded: the order.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [shippedOrderExample],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a wrong field. `MONEY_RECEIVED_INVALID`: a sum below 0 or finer than ' +
        'the cent. `MONEY_RECEIVED_NOTE_REQUIRED`: a note of spaces only.',
      $ref: 'errorResponseSchema#',
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: {
      description:
        '`INSUFFICIENT_ROLE`: only an admin or root; `MONEY_MANAGER_REQUIRED`: only root and an ' +
        'admin root allowed to handle the money; `MONEY_RECEIVED_FORBIDDEN`: the database refused ' +
        'the actor the same way.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description: '`MONEY_RECEIVED_NOT_FOUND`: the order has no money of a carrier with this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`MONEY_RECEIVED_UNCHANGED`: the sum stays what it was. `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const postHoldDecisionSchema = {
  operationId: 'decideOrderHold',
  summary: 'Decide on what holds a paid order',
  description:
    'Root (or an admin root allowed to handle the money, `canManageMoney`) ' +
    'decides on what holds a paid order from its sending and is root to let go: `hand_refund` ' +
    '(part of the payment went back by hand in the dashboard of the provider) or `fraud_warning` ' +
    '(the network of the card warned the payment may be a fraud). The holds of that reason go, the ' +
    'others stay (a dispute and a review of the provider are let go by the system). `ship`: the ' +
    'order may be sent, a refund made by hand is a compensation. `cancel`: what is left of the ' +
    'order is cancelled by a statement of the shop (`shop_cancel`, the goods back to the stock at ' +
    'once), the refunds made by hand are tied to it as money the buyer has back, and the rest goes ' +
    'back through the provider with the usual mails of a cancel by the shop (a transfer that cannot ' +
    'start is logged and the rows wait for an admin, as a cancel by the shop does). The journal of ' +
    'the admins gets `order.hold_decide` with the lines of the money journal decided and the note ' +
    '(not mailed), and `return.create` for the statement. The answer is the order as an admin sees it.',

  params: {
    $ref: 'ordersHoldDecisionParamsSchema#',
    examples: [{ orderId: '1', reason: 'hand_refund' }],
  },
  body: {
    $ref: 'ordersHoldDecisionBodySchema#',
    examples: [
      { decision: 'ship', note: 'The buyer was paid back for a scratch, the rest goes.' },
      { decision: 'cancel', note: 'The buyer asked to cancel.' },
    ],
  },

  response: {
    200: {
      description: 'The decision is kept; the order as it is now.',
      $ref: 'ordersOrderResponseSchema#',
      examples: [{ ...waitingOrderExample, status: 'paid', reservationExpiresAt: undefined }],
    },
    400: {
      description:
        '`VALIDATION_ERROR`: a wrong id, a reason that is not root to decide on (`dispute`, ' +
        '`payment_review`), a decision that is not `ship` or `cancel`, a note missing or longer ' +
        'than 500. `ORDER_HOLD_NOTE_REQUIRED`: a note of spaces only.',
      $ref: 'errorResponseSchema#',
    },
    401: {
      description: 'Authentication is required.',
      $ref: 'errorResponseSchema#',
    },
    403: {
      description:
        '`INSUFFICIENT_ROLE`: only an admin or root reaches the route; `MONEY_MANAGER_REQUIRED`: only root and an admin root allowed to handle the money decide.',
      $ref: 'errorResponseSchema#',
    },
    404: {
      description:
        '`ORDER_HOLD_NOT_FOUND`: no order with this id, or the reason does not hold it (decided ' +
        'already, or never put).',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        'A cancel the statement refuses: `RETURN_ORDER_NOT_RETURNABLE` (the order is not a paid ' +
        'order with its goods on the shelf). `RESOURCE_BUSY`: try again.',
      $ref: 'errorResponseSchema#',
    },
    500: {
      description: 'Unexpected server error while deciding.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

const getParcelCustomsInvoiceSchema = {
  operationId: 'getParcelCustomsInvoice',
  summary: 'Get the commercial invoice of a parcel with the tax number of the shop',
  description:
    'A parcel of the provider that crosses customs with the tax number of the shop in the country ' +
    'of the recipient on a commercial invoice (`customsInvoice` of the shipment, docs/taxes.md): ' +
    'the invoice drawn again by the delivery provider from the parcel as it was made (its boxes, ' +
    'what they hold, the invoice of the order), to print and put on the parcel with the label. The ' +
    'carrier is not sent it again. Admin and root only.',
  params: { $ref: 'ordersShipmentParamsSchema#' },
  response: {
    200: {
      description: 'The PDF.',
      content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
    },
    401: { description: 'Authentication is required.', $ref: 'errorResponseSchema#' },
    403: { description: 'Admin and root only.', $ref: 'errorResponseSchema#' },
    404: {
      description:
        '`ORDER_SHIPMENT_NOT_FOUND`: the order has no parcel of the provider of this id.',
      $ref: 'errorResponseSchema#',
    },
    409: {
      description:
        '`CUSTOMS_INVOICE_NONE`: the parcel has no commercial invoice of the tax number. ' +
        '`PARCEL_STATE_INVALID`: the parcel waits for its void or was voided, `details.state`. ' +
        '`DELIVERY_PROVIDER_NOT_CONFIGURED`: the server has no key of the delivery provider. ' +
        '`DELIVERY_TAX_NUMBER_MISSING`: the record of the country has no tax number of the shop ' +
        'now, `details.country`. `DELIVERY_SENDER_REQUIRED`: the shop has no address the parcels ' +
        'go from. `DELIVERY_PARCEL_REFUSED`: the provider did not draw it, `details.message`.',
      $ref: 'errorResponseSchema#',
    },
    500: { description: 'Unexpected server error.', $ref: 'errorResponseSchema#' },
    503: {
      description: '`DELIVERY_PROVIDER_UNAVAILABLE`: the provider did not answer.',
      $ref: 'errorResponseSchema#',
    },
  },
} satisfies FastifySchema;

// Group order routes under the orders Swagger tag
const taggedOrdersSchema = withOpenApiTag(
  {
    getOrderDocumentsSchema,
    getOrderDocumentPdfSchema,
    postReceiptConfirmationSchema,
    getCurrentOrderSchema,
    postCurrentItemsSchema,
    patchCurrentItemsSchema,
    deleteCurrentItemsSchema,
    postCurrentConfirmSchema,
    postDeliveryOptionsSchema,
    getParcelsDraftSchema,
    getOrderCarriersSchema,
    postParcelsSchema,
    postParcelsBulkSchema,
    postParcelsVoidSchema,
    postParcelVoidConfirmationSchema,
    postUnkeptParcelConfirmationSchema,
    getBouncedMailsSchema,
    deleteBouncedMailsSchema,
    postReserveCancelSchema,
    getParcelCustomsInvoiceSchema,
    getOrdersSchema,
    getOrderByIdSchema,
    patchOrderStatusSchema,
    postOrdersStatusSchema,
    postSendSchema,
    postParcelStateSchema,
    patchShipmentSchema,
    postCarrierMoneySchema,
    postCarrierMoneyCorrectionSchema,
    patchOrderDeliverySchema,
    postOrderItemsSchema,
    patchOrderItemsSchema,
    deleteOrderItemsSchema,
    postCancelPaymentSchema,
    postWithdrawalSchema,
    postReturnProofSchema,
    postHoldDecisionSchema,
  },
  'orders',
);

// Add access token security to all order routes
export const ordersSchema = withOpenApiSecurity(
  taggedOrdersSchema,
  openApiSecurity.accessTokenCookie,
);
