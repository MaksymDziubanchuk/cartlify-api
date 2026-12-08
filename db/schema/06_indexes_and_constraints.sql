-- Indexes and CHECK constraints. The script has no transaction, and every statement can be run
-- again:
--   * A constraint that is added only when it is missing keeps the rule it was first added with.
--     A constraint that is dropped and added again takes the current rule at every run.
--   * A constraint is checked against every old row when it is added, so the script stops if a
--     row breaks it. A NOT VALID constraint checks only new and changed rows.

-- On a live database a busy table makes the script wait for its lock, and every request of the
-- app waits behind the script. After 5 s the script stops and is run again (db-run-sql.yml).
SET lock_timeout = '5s';

-- Everything below is created and owned by cartlify_owner, whoever runs the script.
SET ROLE cartlify_owner;

----------------------------------------
-- REVIEWS: the range of a rating, the vote counters
----------------------------------------
-- A rating is 1 to 5 (it may be empty). The counters of votes are not negative.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'reviews_rating_1_5'
  ) THEN
    ALTER TABLE cartlify.reviews
      ADD CONSTRAINT reviews_rating_1_5
      CHECK (rating BETWEEN 1 AND 5);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'reviews_votes_non_negative'
  ) THEN
    ALTER TABLE cartlify.reviews
      ADD CONSTRAINT reviews_votes_non_negative
      CHECK ("upVotes" >= 0 AND "downVotes" >= 0);
  END IF;
END $$;

----------------------------------------
-- CATEGORIES: the picture
----------------------------------------
-- A category has a picture with its id at the file storage, or none of the two.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'categories_image_chk'
  ) THEN
    ALTER TABLE cartlify.categories
      ADD CONSTRAINT categories_image_chk
      CHECK (("imageUrl" IS NULL) = ("imagePublicId" IS NULL));
  END IF;
END $$;

----------------------------------------
-- PARTIES: the manufacturers and the persons responsible in the EU; the warnings of a product
----------------------------------------
-- A party has a name, a postal address, an email and a country, kept as the service trims them
-- (nothing empty, no space at an end), within the lengths the API gives; the country is two
-- capitals. One name, address and country is one row, letter case ignored: a second one would only
-- leave two entries for one party.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'parties_values_chk') THEN
    ALTER TABLE cartlify.parties
      ADD CONSTRAINT parties_values_chk
      CHECK (
        name = btrim(name) AND name <> '' AND char_length(name) <= 200
        AND address = btrim(address) AND address <> '' AND char_length(address) <= 500
        AND email = btrim(email) AND char_length(email) <= 254
        AND email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
        AND country ~ '^[A-Z]{2}$'
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS parties_identity_uidx
  ON cartlify.parties (lower(name), lower(address), country);

-- The warnings of a product are text that is kept as it was trimmed, not empty, within 2000 signs.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_warnings_chk') THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_warnings_chk
      CHECK (
        warnings IS NULL
        OR (warnings = btrim(warnings) AND warnings <> '' AND char_length(warnings) <= 2000)
      );
  END IF;
END $$;

-- What customs need of a product, both optional: the code of the goods (HS) of 6 to 10 digits, the
-- country they were made in as two capital letters.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_customs_chk') THEN
    ALTER TABLE cartlify.products DROP CONSTRAINT products_customs_chk;
  END IF;

  ALTER TABLE cartlify.products
    ADD CONSTRAINT products_customs_chk
    CHECK (
      ("hsCode" IS NULL OR "hsCode" ~ '^[0-9]{6,10}$')
      AND ("originCountry" IS NULL OR "originCountry" ~ '^[A-Z]{2}$')
    );
END $$;

----------------------------------------
-- DOCUMENTS: the title, the file; the place of a document in a product
----------------------------------------
-- A document has a title kept as the service trims it (nothing empty, no space at an end, up to 200
-- signs), a file with its url, public id and a size above zero.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_values_chk') THEN
    ALTER TABLE cartlify.documents
      ADD CONSTRAINT documents_values_chk
      CHECK (
        title = btrim(title) AND title <> '' AND char_length(title) <= 200
        AND url <> '' AND "publicId" <> '' AND "sizeBytes" > 0
      );
  END IF;
END $$;

-- The documents of a product are numbered from 1, a number once (the unique key of the table).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_documents_position_chk') THEN
    ALTER TABLE cartlify.product_documents
      ADD CONSTRAINT product_documents_position_chk CHECK (position >= 1);
  END IF;
END $$;

----------------------------------------
-- CHARACTERISTICS: names, units, numbers, places
----------------------------------------
-- A group, a characteristic and a value have a name of several languages (cartlify.texts_valid: in
-- each language trimmed, not empty, up to 100 signs), one name once in its scope in each language,
-- letter case ignored (the trigger cartlify.texts_unique_guard, db/05: an index cannot see inside
-- the languages of a jsonb). A place is
-- 1 or more and once in its scope; the unique keys of the places are checked at the end of a
-- transaction (DEFERRABLE INITIALLY DEFERRED), so that a new order can be written row by row.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attribute_groups_values_chk') THEN
    ALTER TABLE cartlify.attribute_groups
      ADD CONSTRAINT attribute_groups_values_chk
      CHECK (cartlify.texts_valid(name, 100) AND position >= 1);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attribute_groups_position_key') THEN
    ALTER TABLE cartlify.attribute_groups
      ADD CONSTRAINT attribute_groups_position_key UNIQUE (position) DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attributes_values_chk') THEN
    ALTER TABLE cartlify.attributes
      ADD CONSTRAINT attributes_values_chk
      CHECK (
        cartlify.texts_valid(name, 100)
        AND (unit IS NULL OR (unit = btrim(unit) AND unit <> '' AND char_length(unit) <= 20))
        AND position >= 1
        -- the settings of a number: its digits after the point and its bounds, and only a number has them
        AND ((type = 'number') = (decimals IS NOT NULL))
        AND (decimals IS NULL OR decimals BETWEEN 0 AND 3)
        AND (type = 'number' OR ("minValue" IS NULL AND "maxValue" IS NULL))
        AND ("minValue" IS NULL OR "maxValue" IS NULL OR "minValue" <= "maxValue")
        -- a text and a set of values cannot split the rows of a list
        AND (NOT "isMain" OR type IN ('number', 'boolean', 'option'))
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attributes_group_position_key') THEN
    ALTER TABLE cartlify.attributes
      ADD CONSTRAINT attributes_group_position_key UNIQUE ("groupId", position) DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attribute_options_values_chk') THEN
    ALTER TABLE cartlify.attribute_options
      ADD CONSTRAINT attribute_options_values_chk
      CHECK (
        cartlify.texts_valid(name, 100)
        AND position >= 1
        AND ("colorCode" IS NULL OR "colorCode" ~ '^#[0-9A-Fa-f]{6}$')
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'attribute_options_position_key') THEN
    ALTER TABLE cartlify.attribute_options
      ADD CONSTRAINT attribute_options_position_key UNIQUE ("attributeId", position) DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- The texts of a category (its name, its description) and the description of a product are of
-- several languages too; the name and the description of a category, its slug and the name of a
-- product have bounds (categories_bounds_chk, products_name_chk).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_texts_chk') THEN
    ALTER TABLE cartlify.categories
      ADD CONSTRAINT categories_texts_chk
      CHECK (
        cartlify.texts_valid(name) AND (description IS NULL OR cartlify.texts_valid(description))
      );
  END IF;

  -- the bounds of the name, the slug and the texts the pages, the lists, the mails and the index of
  -- the slugs hold
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_bounds_chk') THEN
    ALTER TABLE cartlify.categories
      ADD CONSTRAINT categories_bounds_chk
      CHECK (
        cartlify.texts_valid(name, 100)
        AND char_length(slug) <= 100
        AND (description IS NULL OR cartlify.texts_valid(description, 5000))
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_name_chk') THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_name_chk
      CHECK (char_length(name) <= 200);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_description_chk') THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_description_chk
      CHECK (description IS NULL OR cartlify.texts_valid(description));
  END IF;

  -- the bound of a text of the description in a language, as the one of a category
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'products_description_bounds_chk') THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_description_bounds_chk
      CHECK (description IS NULL OR cartlify.texts_valid(description, 5000));
  END IF;
END $$;

----------------------------------------
-- VALUES OF CHARACTERISTICS OF VARIANTS
----------------------------------------
-- A row holds one value in exactly one of the four columns (the type of the characteristic decides
-- which one: db/05), a text is of several languages, in each trimmed, not empty and up to 500 signs. A variant has one row for a
-- characteristic, or one row for each value it has of a set: the unique index treats the empty
-- value of a list as a value (NULLS NOT DISTINCT), so a text, a number and yes/no are held once,
-- and a set holds each of its values once (a choice of one value is held by the trigger of db/05).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'variant_attribute_values_value_chk') THEN
    ALTER TABLE cartlify.variant_attribute_values
      ADD CONSTRAINT variant_attribute_values_value_chk
      CHECK (
        num_nonnulls("textValue", "numberValue", "boolValue", "optionId") = 1
        AND ("textValue" IS NULL OR cartlify.texts_valid("textValue", 500))
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS variant_attribute_values_value_uidx
  ON cartlify.variant_attribute_values ("variantId", "attributeId", "optionId") NULLS NOT DISTINCT;

-- The filter of the catalog by characteristics (f) and its panel look for the variants that have a
-- value of a characteristic: a value of a list among some, a number in a range. The unique index
-- above answers "the values of one variant"; these two answer "the variants of one value": the
-- choices with the variant in the index (an index-only scan, the Prisma index on attributeId and
-- optionId has no variant), and the numbers by range (nothing indexed them: a range read every
-- value of the characteristic).
CREATE INDEX IF NOT EXISTS variant_attribute_values_choice_idx
  ON cartlify.variant_attribute_values ("attributeId", "optionId", "variantId")
  WHERE "optionId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS variant_attribute_values_number_idx
  ON cartlify.variant_attribute_values ("attributeId", "numberValue", "variantId")
  WHERE "numberValue" IS NOT NULL;

----------------------------------------
-- PRODUCTS: counters
----------------------------------------
-- The counters (views, popularity, reviewsCount) are not negative, the average rating is 0 to 5,
-- a popularity set by hand is not negative.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_counters_non_negative'
  ) THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_counters_non_negative
      CHECK (
        views >= 0
        AND popularity >= 0
        AND "reviewsCount" >= 0
        AND "avgRating" >= 0
        AND "avgRating" <= 5
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_pop_override_non_negative'
  ) THEN
    ALTER TABLE cartlify.products
      ADD CONSTRAINT products_pop_override_non_negative
      CHECK ("popularityOverride" IS NULL OR "popularityOverride" >= 0);
  END IF;
END $$;

----------------------------------------
-- PRODUCT_VARIANTS: price, sale, article number, barcode, place
----------------------------------------
-- The price is not negative.
-- A sale has a price and an end, or neither. The sale price is 0 (free) or more, and below
-- the price. A price lowered to the sale price or below ends the sale first
-- (product_variants_before_price_change, db/05), so this check does not stop that update.
-- The lowest price of the 30 days before a sale exists only while there is a sale. A sale may
-- have none.
-- An article number and a barcode are trimmed and not empty (the server turns an empty one into
-- none). A barcode is 8, 12, 13 or 14 digits; the check digit is the server's to check.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_price_non_negative'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_price_non_negative
      CHECK (price >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_sale_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_sale_chk
      CHECK (
        ("salePrice" IS NULL AND "saleEndsAt" IS NULL)
        OR (
          "salePrice" IS NOT NULL
          AND "saleEndsAt" IS NOT NULL
          AND "salePrice" >= 0
          AND "salePrice" < price
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_sale_prior_price_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_sale_prior_price_chk
      CHECK (
        "salePriorPrice" IS NULL
        OR ("salePrice" IS NOT NULL AND "salePriorPrice" >= 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_sku_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_sku_chk
      CHECK (sku IS NULL OR (sku = btrim(sku) AND length(sku) > 0));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_barcode_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_barcode_chk
      CHECK (barcode IS NULL OR barcode ~ '^([0-9]{8}|[0-9]{12,14})$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_position_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_position_chk
      CHECK (position >= 1);
  END IF;
END $$;

-- Two live variants of the catalog cannot share an article number or a barcode; the case of the
-- letters does not count. A variant taken out of sale frees both. Deliveries and write-offs name a
-- variant by its article number or its barcode.
CREATE UNIQUE INDEX IF NOT EXISTS product_variants_sku_catalog_uidx ON cartlify.product_variants (lower(sku))
WHERE
  sku IS NOT NULL
  AND "deletedAt" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS product_variants_barcode_catalog_uidx ON cartlify.product_variants (barcode)
WHERE
  barcode IS NOT NULL
  AND "deletedAt" IS NULL;

-- The place of a variant among the variants of its product, and the place of a picture among the
-- pictures of a variant. A key is checked at the end of the transaction, so a reorder can write
-- the places one after another.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_position_key') THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_position_key UNIQUE ("productId", position) DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'variant_images_position_key') THEN
    ALTER TABLE cartlify.variant_images
      ADD CONSTRAINT variant_images_position_key UNIQUE ("variantId", position) DEFERRABLE INITIALLY DEFERRED;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'variant_images_position_chk') THEN
    ALTER TABLE cartlify.variant_images
      ADD CONSTRAINT variant_images_position_chk
      CHECK (position >= 1);
  END IF;
END $$;

----------------------------------------
-- FAVORITES and CHAT_THREADS: the owner, the unread counter, the admin state of a thread
----------------------------------------
-- A favorite and a chat thread belong to a user or to a guest, never to both and never to none.
-- The unread counter of a thread is not negative.
-- chat_threads_admin_state_chk: the marks of a thread for the admins. adminRequestedAt is when
-- the customer asked for an admin, until an admin takes the thread; adminUnreadSince is when the
-- oldest message no admin has read was written, until an admin reads or answers. A bot thread and
-- a closed admin thread have neither mark; an open admin thread has any of the two states (an
-- admin took it and read it: neither).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'favorites_actor_xor_chk'
  ) THEN
    ALTER TABLE cartlify.favorites
      ADD CONSTRAINT favorites_actor_xor_chk
      CHECK (("userId" IS NULL) <> ("guestId" IS NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chat_threads_actor_xor_chk'
  ) THEN
    ALTER TABLE cartlify.chat_threads
      ADD CONSTRAINT chat_threads_actor_xor_chk
      CHECK (("userId" IS NULL) <> ("guestId" IS NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chat_threads_unread_non_negative'
  ) THEN
    ALTER TABLE cartlify.chat_threads
      ADD CONSTRAINT chat_threads_unread_non_negative
      CHECK ("unreadCount" >= 0);
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chat_threads_admin_state_chk'
  ) THEN
    ALTER TABLE cartlify.chat_threads
      DROP CONSTRAINT chat_threads_admin_state_chk;
  END IF;

  ALTER TABLE cartlify.chat_threads
  ADD CONSTRAINT chat_threads_admin_state_chk
  CHECK (
    (
      type = 'bot'
      AND "adminRequestedAt" IS NULL
      AND "adminUnreadSince" IS NULL
    )
    OR (
      type = 'admin'
      AND (
        (
          status = 'closed'
          AND "adminRequestedAt" IS NULL
          AND "adminUnreadSince" IS NULL
        )
        OR status = 'open'
      )
    )
  );
END $$;

----------------------------------------
-- ORDERS and ORDER_ITEMS: amounts and quantities
----------------------------------------
-- The total of an order and the prices of an item are not negative. An item has at least one
-- unit.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_total_non_negative'
  ) THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_total_non_negative
      CHECK (total >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_items_qty_positive'
  ) THEN
    ALTER TABLE cartlify.order_items
      ADD CONSTRAINT order_items_qty_positive
      CHECK (quantity > 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_items_prices_non_negative'
  ) THEN
    ALTER TABLE cartlify.order_items
      ADD CONSTRAINT order_items_prices_non_negative
      CHECK ("unitPrice" >= 0 AND "totalPrice" >= 0);
  END IF;
END $$;

-- one cart for a user, one position for a variant in an order: a double click on "add" that
-- slipped past the check of the other request is refused here, and the app tries it again
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_cart_uidx
  ON cartlify.orders ("userId")
  WHERE status = 'pending';

CREATE UNIQUE INDEX IF NOT EXISTS order_items_variant_uidx
  ON cartlify.order_items ("orderId", "variantId");

----------------------------------------
-- ORDERS: the status matches the confirmed flag, the reservation and the payment
----------------------------------------
-- pending, unconfirmed: an order that is still a cart - not confirmed, no reservation, no
--   payment.
-- waiting: confirmed, the reservation has an end, no payment yet.
-- paid: confirmed, no reservation, a payment.
-- shipped, delivered, cancelled: confirmed; the rest is not checked.
-- NOT VALID: the rule applies to new and updated rows, rows written before it are not rechecked.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_state_consistency_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_state_consistency_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_state_consistency_chk
    CHECK (
      (
        status IN ('pending', 'unconfirmed')
        AND confirmed = false
        AND "reservationExpiresAt" IS NULL
        AND "paymentId" IS NULL
      )
      OR (
        status = 'waiting'
        AND confirmed = true
        AND "reservationExpiresAt" IS NOT NULL
        AND "paymentId" IS NULL
      )
      OR (
        status = 'paid'
        AND confirmed = true
        AND "reservationExpiresAt" IS NULL
        AND "paymentId" IS NOT NULL
      )
      OR (
        status IN ('shipped', 'delivered', 'cancelled')
        AND confirmed = true
      )
    ) NOT VALID;
END $$;

----------------------------------------
-- ORDERS: a payment always names who took it
----------------------------------------
-- The payment id and the provider are both empty or both set; pay_order writes them together.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_payment_provider_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_payment_provider_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_payment_provider_chk
    CHECK (("paymentId" IS NULL) = ("paymentProvider" IS NULL));
END $$;

----------------------------------------
-- ORDERS: the time of the payment and of the cancel
----------------------------------------
-- paidAt is set together with the payment (pay_order) and only then. cancelledAt is set with
-- the cancel and only then: only a paid or shipped order is cancelled (refresh_return_state, by its
-- statements of return), and never before its payment time.
-- An order paid or cancelled before these columns existed has no such time and breaks the
-- checks: clear those rows before the script runs.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_paid_at_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_paid_at_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_paid_at_chk
    CHECK (("paidAt" IS NULL) = ("paymentId" IS NULL));

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_cancelled_at_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_cancelled_at_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_cancelled_at_chk
    CHECK (
      ("cancelledAt" IS NULL) = (status <> 'cancelled')
      AND ("cancelledAt" IS NULL OR ("paidAt" IS NOT NULL AND "cancelledAt" >= "paidAt"))
    );
END $$;

----------------------------------------
-- ORDERS: the time of the delivery and the term of the contract
----------------------------------------
-- deliveredAt is set by the database with the step to delivered and only then (orders_before_update,
-- db/05): an order has it exactly while it is delivered.
-- withdrawalDays and returnShippingPaidBy are what the contract in force said at the confirmation
-- (confirm_order): both or none, 14 days at least, and never on an order that is a cart.
-- An order delivered before deliveredAt existed has no such time and breaks the first check:
-- clear those rows before the script runs.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_delivered_at_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_delivered_at_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_delivered_at_chk
    CHECK (("deliveredAt" IS NOT NULL) = (status = 'delivered'));

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_withdrawal_terms_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_withdrawal_terms_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_withdrawal_terms_chk
    CHECK (
      ("withdrawalDays" IS NULL) = ("returnShippingPaidBy" IS NULL)
      AND (
        "withdrawalDays" IS NULL
        OR (confirmed AND "withdrawalDays" >= 14 AND "withdrawalDays" <= 36500)
      )
    );
END $$;

----------------------------------------
-- ORDER_DELIVERIES: the recipient and the address in the form the server writes them
----------------------------------------
-- recipient_first_name_chk, recipient_last_name_chk: trimmed, 1-100 characters, no digits. The
--   server also wants a letter in a name; the database does not check letters, because what is
--   a letter depends on the database locale.
-- recipient_phone_chk: a plus and 8-15 digits, the first one is not zero (as the profile phone).
-- price_non_negative: the price of the delivery is 0 or more.
-- address_chk: the manual method has a country (two capital letters), a city, a street and a
--   house, each trimmed and not empty; the postal code and the apartment are optional (the
--   server checks the postal code by country). A pickup has no address at all and costs nothing.
-- note_chk: a note, when given, is trimmed and not empty.
-- A length is written as two comparisons, never as BETWEEN as the first part of an AND: a dump
-- writes such a check back with other brackets, and a database restored from it would differ
-- from the structure snapshot.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_recipient_first_name_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_recipient_first_name_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_recipient_first_name_chk
    CHECK (
      char_length("recipientFirstName") >= 1
      AND char_length("recipientFirstName") <= 100
      AND "recipientFirstName" = btrim("recipientFirstName")
      AND "recipientFirstName" !~ '[0-9]'
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_recipient_last_name_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_recipient_last_name_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_recipient_last_name_chk
    CHECK (
      char_length("recipientLastName") >= 1
      AND char_length("recipientLastName") <= 100
      AND "recipientLastName" = btrim("recipientLastName")
      AND "recipientLastName" !~ '[0-9]'
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_recipient_phone_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_recipient_phone_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_recipient_phone_chk
    CHECK (
      "recipientPhone" ~ '^\+[1-9][0-9]{7,14}$'
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_price_non_negative'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_price_non_negative;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_price_non_negative
    CHECK (
      "price" >= 0
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_address_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_address_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_address_chk
    CHECK (
      (
        method IN ('manual', 'carrier')
        AND country IS NOT NULL
        AND country ~ '^[A-Z]{2}$'
        AND city IS NOT NULL
        AND char_length(city) >= 1
        AND city = btrim(city)
        AND street IS NOT NULL
        AND char_length(street) >= 1
        AND street = btrim(street)
        AND house IS NOT NULL
        AND char_length(house) >= 1
        AND house = btrim(house)
        AND ("postalCode" IS NULL OR (char_length("postalCode") >= 1 AND "postalCode" = btrim("postalCode")))
        AND (apartment IS NULL OR (char_length(apartment) >= 1 AND apartment = btrim(apartment)))
      )
      OR (
        method = 'pickup'
        AND country IS NULL
        AND "postalCode" IS NULL
        AND city IS NULL
        AND street IS NULL
        AND house IS NULL
        AND apartment IS NULL
        AND "price" = 0
      )
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_note_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_note_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_note_chk
    CHECK (
      "note" IS NULL
      OR (char_length("note") >= 1 AND "note" = btrim("note"))
    );

  -- carrier_chk: the method carrier names the carrier the buyer picked from the prices, its service
  -- and its connection at the delivery provider, each trimmed and not empty; no other method names
  -- one
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_carrier_chk'
  ) THEN
    ALTER TABLE cartlify.order_deliveries
      DROP CONSTRAINT order_deliveries_carrier_chk;
  END IF;

  ALTER TABLE cartlify.order_deliveries
    ADD CONSTRAINT order_deliveries_carrier_chk
    CHECK (
      (
        method = 'carrier'
        AND "carrierName" IS NOT NULL
        AND char_length("carrierName") >= 1
        AND "carrierName" = btrim("carrierName")
        AND "carrierService" IS NOT NULL
        AND char_length("carrierService") >= 1
        AND "carrierService" = btrim("carrierService")
        AND "carrierConnection" IS NOT NULL
        AND char_length("carrierConnection") >= 1
        AND "carrierConnection" = btrim("carrierConnection")
      )
      OR (
        method <> 'carrier'
        AND "carrierName" IS NULL
        AND "carrierService" IS NULL
        AND "carrierConnection" IS NULL
      )
    );
END $$;

----------------------------------------
-- ORDERS: the mails of the moves of an order
----------------------------------------
-- status_mails_chk: the mails the buyer is owed for the moves of the order by its parcels are a list
--   of their kinds (follow_order_parcels, db/05).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_status_mails_chk'
  ) THEN
    ALTER TABLE cartlify.orders
      DROP CONSTRAINT orders_status_mails_chk;
  END IF;

  ALTER TABLE cartlify.orders
    ADD CONSTRAINT orders_status_mails_chk
    CHECK (
      jsonb_typeof("statusMails") = 'array'
      AND "statusMails" <@ '["shipped", "delivered", "delivery_corrected"]'::jsonb
    );
END $$;

----------------------------------------
-- ORDER_SHIPMENTS: the parcels of an order (the sends of the order, the parcels of its statements)
----------------------------------------
-- carrier_chk: a carrier, when given, is trimmed and not empty.
-- tracking_chk: a tracking number and a link each need a carrier (the buyer sees whose tracking it
--   is); a link may come without a number. A link is https and has no spaces.
-- parcel_chk: a parcel to the shop is a parcel of a statement; a parcel is confirmed with who confirmed it, and only a parcel to the shop is confirmed or
--   says what the buyer paid the carrier (0 or more).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_carrier_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_carrier_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_carrier_chk
    CHECK (
      "carrier" IS NULL
      OR (char_length("carrier") >= 1 AND "carrier" = btrim("carrier"))
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_tracking_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_tracking_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_tracking_chk
    CHECK (
      (
        "trackingNumber" IS NULL
        OR (
          carrier IS NOT NULL
          AND char_length("trackingNumber") >= 1
          AND "trackingNumber" = btrim("trackingNumber")
        )
      )
      AND (
        "trackingUrl" IS NULL
        OR (
          carrier IS NOT NULL
          AND "trackingUrl" ~ '^https://[^[:space:]]+$'
        )
      )
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_parcel_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_parcel_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_parcel_chk
    CHECK (
      (direction = 'to_buyer' OR "returnId" IS NOT NULL)
      AND (("confirmedAt" IS NULL) = ("confirmedById" IS NULL))
      AND ("confirmedAt" IS NULL OR direction = 'to_shop')
      AND ("buyerPaid" IS NULL OR (direction = 'to_shop' AND "buyerPaid" >= 0))
    );

  -- state_chk: a parcel of the delivery provider (its id there) is a parcel to the buyer of the
  --   order, and only such a parcel stands anywhere but sent or delivered (a send by hand of the
  --   order is sent, or delivered once an admin says so; a parcel of a statement is sent); it has
  --   the time of its send exactly while the carrier has it (not while it is made, waits for its void
  --   or was voided). Only a parcel to the buyer of the order that ended (delivered, back at the
  --   shop, lost) is marked as ended by an admin (stateByHand), with the moment of that step
  --   (stateByHandAt) exactly while it is marked.
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_state_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_state_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_state_chk
    CHECK (
      ((state IN ('created', 'void_pending', 'voided')) = ("shippedAt" IS NULL))
      AND (
        state = 'sent'
        OR (state = 'delivered' AND "returnId" IS NULL AND direction = 'to_buyer')
        OR "providerParcelId" IS NOT NULL
      )
      AND (NOT "stateByHand" OR (state IN ('delivered', 'returned', 'lost') AND "returnId" IS NULL))
      AND ("stateByHand" = ("stateByHandAt" IS NOT NULL))
      AND (
        "providerParcelId" IS NULL
        OR (
          "returnId" IS NULL
          AND direction = 'to_buyer'
          AND char_length("providerParcelId") >= 1
          AND "providerParcelId" = btrim("providerParcelId")
        )
      )
    );

  -- label_chk: the label of a parcel of the delivery provider is a link on https without spaces.
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_label_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_label_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_label_chk
    CHECK (
      "labelUrl" IS NULL
      OR ("providerParcelId" IS NOT NULL AND "labelUrl" ~ '^https://[^[:space:]]+$')
    );

  -- customs_invoice_chk: only a parcel of the delivery provider says how its commercial invoice
  --   reaches the customs (the parcel of the provider is one to the buyer, state_chk).
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_customs_invoice_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_customs_invoice_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_customs_invoice_chk
    CHECK ("customsInvoice" IS NULL OR "providerParcelId" IS NOT NULL);

  -- moments_chk: a parcel has the moment of its delivery exactly while it stands delivered (a
  --   parcel to the buyer of the order, state_chk), and is marked taken from its void (revivedAt)
  --   only while the carrier has or had it, or once it is voided and the carrier took it after all;
  --   the trigger of the updates writes both (db/05).
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_shipments_moments_chk'
  ) THEN
    ALTER TABLE cartlify.order_shipments
      DROP CONSTRAINT order_shipments_moments_chk;
  END IF;

  ALTER TABLE cartlify.order_shipments
    ADD CONSTRAINT order_shipments_moments_chk
    CHECK (
      (("deliveredAt" IS NOT NULL) = (state = 'delivered'))
      AND ("revivedAt" IS NULL OR state NOT IN ('created', 'void_pending'))
    );
END $$;

----------------------------------------
-- SHIPMENT_BOXES: the boxes of a parcel to the buyer and what is in them
----------------------------------------
-- number_chk: the boxes of a parcel count from 1 (shipment_boxes_number_uidx: once each).
-- size_chk: the weight in grams and the three sizes in millimetres come together, in the bounds of
--   a variant (a ton, ten metres), or none of them (a manual send without them).
-- tracking_chk: the number of the carrier for the box is trimmed and not empty, its label https.
-- items_chk: the items are a list of { orderItemId, quantity }, each item once, whole numbers above
--   0 (shipment_box_items_valid, db/05); that they are the items of the order of the parcel and no
--   more units than were bought is the trigger of the table (db/05).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shipment_boxes_number_chk') THEN
    ALTER TABLE cartlify.shipment_boxes DROP CONSTRAINT shipment_boxes_number_chk;
  END IF;

  ALTER TABLE cartlify.shipment_boxes
    ADD CONSTRAINT shipment_boxes_number_chk
    CHECK (number >= 1 AND number <= 1000);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shipment_boxes_size_chk') THEN
    ALTER TABLE cartlify.shipment_boxes DROP CONSTRAINT shipment_boxes_size_chk;
  END IF;

  ALTER TABLE cartlify.shipment_boxes
    ADD CONSTRAINT shipment_boxes_size_chk
    CHECK (
      (
        "weightGrams" IS NULL
        AND "lengthMm" IS NULL
        AND "widthMm" IS NULL
        AND "heightMm" IS NULL
      )
      OR (
        "weightGrams" IS NOT NULL AND "weightGrams" > 0 AND "weightGrams" <= 1000000
        AND "lengthMm" IS NOT NULL AND "lengthMm" > 0 AND "lengthMm" <= 10000
        AND "widthMm" IS NOT NULL AND "widthMm" > 0 AND "widthMm" <= 10000
        AND "heightMm" IS NOT NULL AND "heightMm" > 0 AND "heightMm" <= 10000
      )
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shipment_boxes_tracking_chk') THEN
    ALTER TABLE cartlify.shipment_boxes DROP CONSTRAINT shipment_boxes_tracking_chk;
  END IF;

  ALTER TABLE cartlify.shipment_boxes
    ADD CONSTRAINT shipment_boxes_tracking_chk
    CHECK (
      (
        "trackingNumber" IS NULL
        OR (char_length("trackingNumber") >= 1 AND "trackingNumber" = btrim("trackingNumber"))
      )
      AND ("labelUrl" IS NULL OR "labelUrl" ~ '^https://[^[:space:]]+$')
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shipment_boxes_items_chk') THEN
    ALTER TABLE cartlify.shipment_boxes DROP CONSTRAINT shipment_boxes_items_chk;
  END IF;

  ALTER TABLE cartlify.shipment_boxes
    ADD CONSTRAINT shipment_boxes_items_chk
    CHECK (cartlify.shipment_box_items_valid (items));
END $$;

----------------------------------------
-- PRODUCT_VARIANTS: the weight and the sizes of a packed variant
----------------------------------------
-- The weight is in grams, above 0 and up to 1 000 000 (a ton). A size is in millimetres, above
-- 0 and up to 10 000 (ten metres). The three sizes come together or not at all. A variant may
-- have no weight and no sizes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_shipping_data_chk'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_shipping_data_chk
      CHECK (
        ("weightGrams" IS NULL OR ("weightGrams" > 0 AND "weightGrams" <= 1000000))
        AND (
          ("lengthMm" IS NULL AND "widthMm" IS NULL AND "heightMm" IS NULL)
          OR (
            "lengthMm" IS NOT NULL AND "lengthMm" > 0 AND "lengthMm" <= 10000
            AND "widthMm" IS NOT NULL AND "widthMm" > 0 AND "widthMm" <= 10000
            AND "heightMm" IS NOT NULL AND "heightMm" > 0 AND "heightMm" <= 10000
          )
        )
      );
  END IF;
END $$;

----------------------------------------
-- USER_TOKENS: a token expires after it was created
----------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_tokens_expires_after_created'
  ) THEN
    ALTER TABLE cartlify.user_tokens
      ADD CONSTRAINT user_tokens_expires_after_created
      CHECK ("expiresAt" > "createdAt");
  END IF;
END $$;

----------------------------------------
-- USER_TOKENS: sessions
----------------------------------------
-- user_tokens_session_chk: a session token (REFRESH_TOKEN) has a session id, no other link has
-- one. It is NOT VALID: sessions opened before the column existed have none and get one at
-- their next renewal, so only new and changed rows are checked.
-- user_tokens_revoked_closed_chk: a session is revoked at the moment it is closed, so revokedAt
-- is empty or equal to usedAt.
-- user_tokens_codes_chk: the count of wrong codes of the second step is not negative, and only a
-- session (REFRESH_TOKEN) has a count or a pause.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_tokens_session_chk'
  ) THEN
    ALTER TABLE cartlify.user_tokens
      ADD CONSTRAINT user_tokens_session_chk
      CHECK ((type = 'REFRESH_TOKEN') = ("sessionId" IS NOT NULL)) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_tokens_revoked_closed_chk'
  ) THEN
    ALTER TABLE cartlify.user_tokens
      ADD CONSTRAINT user_tokens_revoked_closed_chk
      CHECK ("revokedAt" IS NULL OR ("usedAt" IS NOT NULL AND "revokedAt" = "usedAt"));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_tokens_codes_chk'
  ) THEN
    ALTER TABLE cartlify.user_tokens
      ADD CONSTRAINT user_tokens_codes_chk
      CHECK (
        "failedCodes" >= 0
        AND (type = 'REFRESH_TOKEN' OR ("failedCodes" = 0 AND "codesPausedUntil" IS NULL))
      );
  END IF;
END $$;

----------------------------------------
-- PRODUCT_PRICE_CHANGE_LOGS: prices, the start of a sale
----------------------------------------
-- Both prices of a line are not negative.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'price_change_prices_non_negative'
  ) THEN
    ALTER TABLE cartlify.product_price_change_logs
      ADD CONSTRAINT price_change_prices_non_negative
      CHECK ("oldPrice" >= 0 AND "newPrice" >= 0);
  END IF;

  -- A line with an end (endsAt) is the start of a sale, so its new price is below the old one.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'price_change_sale_below_price'
  ) THEN
    ALTER TABLE cartlify.product_price_change_logs
      ADD CONSTRAINT price_change_sale_below_price
      CHECK ("endsAt" IS NULL OR "newPrice" < "oldPrice");
  END IF;
END $$;

----------------------------------------
-- REVIEWS: a rating or a comment
----------------------------------------
-- A review has a rating or a comment that is not blank; both empty is refused.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'reviews_rating_or_comment_required'
  ) THEN
    ALTER TABLE cartlify.reviews
      DROP CONSTRAINT reviews_rating_or_comment_required;
  END IF;

  ALTER TABLE cartlify.reviews
    ADD CONSTRAINT reviews_rating_or_comment_required
    CHECK (
      "rating" IS NOT NULL
      OR ("comment" IS NOT NULL AND btrim("comment") <> '')
    );
END $$;

----------------------------------------
-- PRODUCT_VARIANTS: stock and reserved stock
----------------------------------------
-- The stock is not negative. The reserved stock is not negative and not above the stock.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_stock_non_negative'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_stock_non_negative
      CHECK ("stock" >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_variants_reserved_stock_within_stock'
  ) THEN
    ALTER TABLE cartlify.product_variants
      ADD CONSTRAINT product_variants_reserved_stock_within_stock
      CHECK ("reservedStock" >= 0 AND "reservedStock" <= "stock");
  END IF;
END $$;

----------------------------------------
-- PRODUCT_BATCHES and ORDER_BATCH_ALLOCATIONS: units, cost, number
----------------------------------------
-- product_batches_quantity_chk: a batch has units, and what it has left goes from all of them
--   down to none.
-- product_batches_unit_cost_chk: the cost of a unit is 0 or more.
-- product_batches_number_chk: the number the supplier gave, when there is one, is trimmed and
--   1-100 characters.
-- order_batch_allocations_quantity_chk: an allocation takes at least one unit.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_batches_quantity_chk'
  ) THEN
    ALTER TABLE cartlify.product_batches
      DROP CONSTRAINT product_batches_quantity_chk;
  END IF;

  ALTER TABLE cartlify.product_batches
    ADD CONSTRAINT product_batches_quantity_chk
    CHECK (quantity > 0 AND remaining >= 0 AND remaining <= quantity);

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_batches_unit_cost_chk'
  ) THEN
    ALTER TABLE cartlify.product_batches
      DROP CONSTRAINT product_batches_unit_cost_chk;
  END IF;

  ALTER TABLE cartlify.product_batches
    ADD CONSTRAINT product_batches_unit_cost_chk
    CHECK ("unitCost" >= 0);

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_batches_number_chk'
  ) THEN
    ALTER TABLE cartlify.product_batches
      DROP CONSTRAINT product_batches_number_chk;
  END IF;

  ALTER TABLE cartlify.product_batches
    ADD CONSTRAINT product_batches_number_chk
    CHECK (
      "supplierBatchNumber" IS NULL
      OR (
        "supplierBatchNumber" = btrim("supplierBatchNumber")
        AND char_length("supplierBatchNumber") BETWEEN 1 AND 100
      )
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_batch_allocations_quantity_chk'
  ) THEN
    ALTER TABLE cartlify.order_batch_allocations
      DROP CONSTRAINT order_batch_allocations_quantity_chk;
  END IF;

  ALTER TABLE cartlify.order_batch_allocations
    ADD CONSTRAINT order_batch_allocations_quantity_chk
    CHECK (quantity > 0);
END $$;

----------------------------------------
-- CHAT_THREADS: the close of a chat of the support
----------------------------------------
-- chat_threads_close_chk: an open chat has no close. An outcome is only of an admin chat that is
-- closed, with its time; a chat closed with its deleted account has a time and no outcome. The
-- note of the staff and the closer go with an outcome; an admin who closes a chat unsolved writes
-- the note (the system closes one without it: no answer); only a chat handed over names the order
-- or the statement it went to. Only an admin chat has an agent who joined and a warning that it
-- closes soon.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chat_threads_close_chk') THEN
    ALTER TABLE cartlify.chat_threads
      ADD CONSTRAINT chat_threads_close_chk
      CHECK (
        (status = 'closed' OR "closedAt" IS NULL)
        AND ("closeOutcome" IS NULL OR (type = 'admin' AND "closedAt" IS NOT NULL))
        AND ("closeNote" IS NULL OR "closeOutcome" IS NOT NULL)
        AND ("closedById" IS NULL OR "closeOutcome" IS NOT NULL)
        AND (
          "closeOutcome" IS NULL
          OR "closeOutcome" = 'resolved'
          OR "closedById" IS NULL
          OR "closeNote" IS NOT NULL
        )
        AND (
          ("closeOrderId" IS NULL AND "closeReturnId" IS NULL)
          OR "closeOutcome" = 'handed_over'
        )
        AND ("closeNote" IS NULL OR char_length(btrim("closeNote")) BETWEEN 1 AND 2000)
        AND (type = 'admin' OR ("adminJoinedAt" IS NULL AND "autoCloseWarnedAt" IS NULL))
      );
  END IF;
END $$;

----------------------------------------
-- CHAT_MESSAGES: the sender and the content
----------------------------------------
-- A message of a user or of an admin names its sender (senderId); a message of the bot, of a
-- guest or of the server itself (system: an agent joined, the chat closes soon, it is closed) has
-- none. The content is not blank.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chat_messages_sender_consistency_chk'
  ) THEN
    ALTER TABLE cartlify.chat_messages
      DROP CONSTRAINT chat_messages_sender_consistency_chk;
  END IF;

  ALTER TABLE cartlify.chat_messages
    ADD CONSTRAINT chat_messages_sender_consistency_chk
    CHECK (
      (
        "senderType" IN ('user', 'admin')
        AND "senderId" IS NOT NULL
      )
      OR (
        "senderType" IN ('bot', 'guest', 'system')
        AND "senderId" IS NULL
      )
    );

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chat_messages_content_not_blank_chk'
  ) THEN
    ALTER TABLE cartlify.chat_messages
      DROP CONSTRAINT chat_messages_content_not_blank_chk;
  END IF;

  ALTER TABLE cartlify.chat_messages
    ADD CONSTRAINT chat_messages_content_not_blank_chk
    CHECK (length(btrim(content)) > 0);
END $$;

----------------------------------------
-- CHAT_THREADS: one open thread per actor
----------------------------------------
-- A user and a guest each have at most one open thread.
CREATE UNIQUE INDEX IF NOT EXISTS chat_threads_one_open_user_idx ON cartlify.chat_threads ("userId")
WHERE
  status = 'open'
  AND "userId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS chat_threads_one_open_guest_idx ON cartlify.chat_threads ("guestId")
WHERE
  status = 'open'
  AND "guestId" IS NOT NULL;

----------------------------------------
-- CHAT_THREADS: queues of the admins
----------------------------------------
-- The two queues of open admin threads. They are dropped and created again on every run, so a
-- changed definition takes effect.
-- waiting: the customer asked for an admin and has a message no admin has read; the oldest
--   request first.
-- active: no request is pending (an admin already took the thread): every open admin thread an
--   admin took, read or not, the newest message first.
DROP INDEX IF EXISTS cartlify.chat_threads_admin_waiting_queue_idx;

DROP INDEX IF EXISTS cartlify.chat_threads_admin_active_queue_idx;

CREATE INDEX chat_threads_admin_waiting_queue_idx ON cartlify.chat_threads ("adminRequestedAt" ASC, "lastMessageAt" DESC)
WHERE
  status = 'open'
  AND type = 'admin'
  AND "adminRequestedAt" IS NOT NULL
  AND "adminUnreadSince" IS NOT NULL;

CREATE INDEX chat_threads_admin_active_queue_idx ON cartlify.chat_threads ("lastMessageAt" DESC, id)
WHERE
  status = 'open'
  AND type = 'admin'
  AND "adminRequestedAt" IS NULL;

----------------------------------------
-- CHAT_THREADS: earlier closed admin threads of one customer
----------------------------------------
-- An admin who opens a thread sees the earlier closed admin threads of the same user or guest,
-- the newest first.
CREATE INDEX IF NOT EXISTS chat_threads_closed_admin_user_history_idx ON cartlify.chat_threads ("userId", "lastMessageAt" DESC)
WHERE
  status = 'closed'
  AND type = 'admin'
  AND "userId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_threads_closed_admin_guest_history_idx ON cartlify.chat_threads ("guestId", "lastMessageAt" DESC)
WHERE
  status = 'closed'
  AND type = 'admin'
  AND "guestId" IS NOT NULL;

----------------------------------------
-- CHAT_MESSAGES: history and unread messages
----------------------------------------
-- The messages of a thread in order are served by the index of the Prisma schema
-- (chat_messages_threadId_createdAt_idx).
-- chat_messages_unread_by_thread_sender_idx: the unread messages of a thread by sender; it holds
-- only unread rows.
CREATE INDEX IF NOT EXISTS chat_messages_unread_by_thread_sender_idx ON cartlify.chat_messages ("threadId", "senderType")
WHERE
  "isRead" = false;

----------------------------------------
-- USERS: search by a part of the email
----------------------------------------
-- New and changed emails are stored in lower case (trg_users_before_write_email). The list of users for an
-- admin looks for a part of an address with ILIKE, and a trigram index serves it from 3
-- characters on.
CREATE INDEX IF NOT EXISTS users_email_trgm_idx ON cartlify.users USING gin (email cartlify.gin_trgm_ops);

----------------------------------------
-- ADMIN_ALERT_SETTINGS: the numbers of a kind
----------------------------------------
-- A threshold and a window an admin set are whole numbers from 1 (the bounds of each kind are the
-- server's). A kind that counts against a number does not work for the person without it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'admin_alert_settings_threshold_chk'
  ) THEN
    ALTER TABLE cartlify.admin_alert_settings
      DROP CONSTRAINT admin_alert_settings_threshold_chk;
  END IF;

  ALTER TABLE cartlify.admin_alert_settings
    ADD CONSTRAINT admin_alert_settings_threshold_chk
    CHECK (threshold IS NULL OR threshold >= 1);

  -- the mail of a kind: none, now or digest; the count its last mail told is never below 0
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admin_alert_settings_mail_chk') THEN
    ALTER TABLE cartlify.admin_alert_settings DROP CONSTRAINT admin_alert_settings_mail_chk;
  END IF;

  ALTER TABLE cartlify.admin_alert_settings
    ADD CONSTRAINT admin_alert_settings_mail_chk
    CHECK (mail IN ('none', 'now', 'digest') AND "mailedCount" >= 0);

  -- the hours of the digest of the alerts of a person: from 1 to a week
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_alert_digest_chk') THEN
    ALTER TABLE cartlify.users DROP CONSTRAINT users_alert_digest_chk;
  END IF;

  ALTER TABLE cartlify.users
    ADD CONSTRAINT users_alert_digest_chk
    CHECK ("alertDigestHours" IS NULL OR "alertDigestHours" BETWEEN 1 AND 168);

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'admin_alert_settings_window_chk') THEN
    ALTER TABLE cartlify.admin_alert_settings
      ADD CONSTRAINT admin_alert_settings_window_chk
      CHECK ("window" IS NULL OR "window" >= 1);
  END IF;
END $$;

----------------------------------------
-- USER_TWO_FACTOR: the codes, the browsers and the counts
----------------------------------------
-- A set has ten recovery codes, the used ones among them; an admin trusts ten browsers at most;
-- the step and the count of wrong codes are not below 0.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_two_factor_recovery_codes_chk'
  ) THEN
    ALTER TABLE cartlify.user_two_factor
      ADD CONSTRAINT user_two_factor_recovery_codes_chk
      CHECK (
        "recoveryCodes" IS NOT NULL
        AND "usedRecoveryCodes" IS NOT NULL
        AND cardinality("recoveryCodes") + cardinality("usedRecoveryCodes") <= 10
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'user_two_factor_trusted_devices_chk'
  ) THEN
    ALTER TABLE cartlify.user_two_factor
      ADD CONSTRAINT user_two_factor_trusted_devices_chk
      CHECK (
        CASE
          WHEN jsonb_typeof("trustedDevices") = 'array' THEN jsonb_array_length("trustedDevices") <= 10
          ELSE false
        END
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_two_factor_counts_chk') THEN
    ALTER TABLE cartlify.user_two_factor
      ADD CONSTRAINT user_two_factor_counts_chk
      CHECK ("lastUsedStep" >= 0 AND "failedCodes" >= 0);
  END IF;
END $$;

----------------------------------------
-- LEGAL_DOCUMENTS: the title, the text, the number and the sha256 of a version
----------------------------------------
-- The title and the text are of several languages (docs/languages.md): in each language the title is
-- trimmed, 1-200 characters, the text 1-200 000 characters, and both have the same languages. The
-- number starts at 1. The sha256 is one of 64 hex characters in lower case for each language of the
-- text. The database sets the number and the sha256 itself (legal_documents_before_insert, db/05).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'legal_documents_title_chk'
  ) THEN
    ALTER TABLE cartlify.legal_documents
      DROP CONSTRAINT legal_documents_title_chk;
  END IF;

  ALTER TABLE cartlify.legal_documents
    ADD CONSTRAINT legal_documents_title_chk
    CHECK (cartlify.texts_valid(title, 200));

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'legal_documents_content_chk'
  ) THEN
    ALTER TABLE cartlify.legal_documents
      DROP CONSTRAINT legal_documents_content_chk;
  END IF;

  ALTER TABLE cartlify.legal_documents
    ADD CONSTRAINT legal_documents_content_chk
    CHECK (cartlify.texts_as_sent_valid(content, 200000));

  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'legal_documents_version_chk'
  ) THEN
    ALTER TABLE cartlify.legal_documents
      DROP CONSTRAINT legal_documents_version_chk;
  END IF;

  ALTER TABLE cartlify.legal_documents
    ADD CONSTRAINT legal_documents_version_chk
    CHECK (version >= 1 AND cartlify.legal_hashes_valid(content, sha256));
END $$;

----------------------------------------
-- LEGAL_DOCUMENTS: the fields of each kind
----------------------------------------
-- The contract has the days a buyer has to withdraw after the delivery (14 to 36500), the address
-- the goods go back to (trimmed, 1-500 characters) and who pays the carrier for it. The privacy
-- policy has the eleven terms of keeping personal data, each 1 to 36500 days (six for the logins,
-- the guests, the chats, the statements of return and the recipients of the orders; two for the
-- newsletters: the proof of the consent of an ended subscription and the rows of the recipients of
-- a campaign; one for the copy of the buyer in the tax documents; one for the accounts whose email
-- was never confirmed; one for the hash of the address of a blocked account). The terms have none of them, and no kind has the fields of another. Each test
-- starts with IS NOT NULL: a check that reads NULL passes.
-- A version published before these columns existed has none of them and breaks the check: clear
-- those rows (and the consents to them) before the script runs.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'legal_documents_kind_fields_chk'
  ) THEN
    ALTER TABLE cartlify.legal_documents
      DROP CONSTRAINT legal_documents_kind_fields_chk;
  END IF;

  ALTER TABLE cartlify.legal_documents
    ADD CONSTRAINT legal_documents_kind_fields_chk
    CHECK (
      CASE kind
        WHEN 'contract' THEN
          "withdrawalDays" IS NOT NULL
          AND "withdrawalDays" >= 14 AND "withdrawalDays" <= 36500
          AND "returnAddress" IS NOT NULL
          AND "returnAddress" = btrim("returnAddress")
          AND char_length("returnAddress") >= 1 AND char_length("returnAddress") <= 500
          AND "returnShippingPaidBy" IS NOT NULL
          AND "retentionLoginAddressesDays" IS NULL
          AND "retentionGuestDataDays" IS NULL
          AND "retentionDeletedChatsDays" IS NULL
          AND "retentionReturnAddressesDays" IS NULL
          AND "retentionReturnPersonalDays" IS NULL
          AND "retentionRecipientDays" IS NULL
          AND "retentionNewsletterConsentDays" IS NULL
          AND "retentionNewsletterRecipientsDays" IS NULL
          AND "retentionTaxDocumentsDays" IS NULL
          AND "retentionUnverifiedAccountsDays" IS NULL
          AND "retentionBlockedEmailsDays" IS NULL
        WHEN 'privacy' THEN
          "retentionLoginAddressesDays" IS NOT NULL
          AND "retentionLoginAddressesDays" >= 1 AND "retentionLoginAddressesDays" <= 36500
          AND "retentionGuestDataDays" IS NOT NULL
          AND "retentionGuestDataDays" >= 1 AND "retentionGuestDataDays" <= 36500
          AND "retentionDeletedChatsDays" IS NOT NULL
          AND "retentionDeletedChatsDays" >= 1 AND "retentionDeletedChatsDays" <= 36500
          AND "retentionReturnAddressesDays" IS NOT NULL
          AND "retentionReturnAddressesDays" >= 1 AND "retentionReturnAddressesDays" <= 36500
          AND "retentionReturnPersonalDays" IS NOT NULL
          AND "retentionReturnPersonalDays" >= 1 AND "retentionReturnPersonalDays" <= 36500
          AND "retentionRecipientDays" IS NOT NULL
          AND "retentionRecipientDays" >= 1 AND "retentionRecipientDays" <= 36500
          AND "retentionNewsletterConsentDays" IS NOT NULL
          AND "retentionNewsletterConsentDays" >= 1 AND "retentionNewsletterConsentDays" <= 36500
          AND "retentionNewsletterRecipientsDays" IS NOT NULL
          AND "retentionNewsletterRecipientsDays" >= 1 AND "retentionNewsletterRecipientsDays" <= 36500
          AND "retentionTaxDocumentsDays" IS NOT NULL
          AND "retentionTaxDocumentsDays" >= 1 AND "retentionTaxDocumentsDays" <= 36500
          AND "retentionUnverifiedAccountsDays" IS NOT NULL
          AND "retentionUnverifiedAccountsDays" >= 1 AND "retentionUnverifiedAccountsDays" <= 36500
          AND "retentionBlockedEmailsDays" IS NOT NULL
          AND "retentionBlockedEmailsDays" >= 1 AND "retentionBlockedEmailsDays" <= 36500
          AND "withdrawalDays" IS NULL
          AND "returnAddress" IS NULL
          AND "returnShippingPaidBy" IS NULL
        ELSE
          "withdrawalDays" IS NULL
          AND "returnAddress" IS NULL
          AND "returnShippingPaidBy" IS NULL
          AND "retentionLoginAddressesDays" IS NULL
          AND "retentionGuestDataDays" IS NULL
          AND "retentionDeletedChatsDays" IS NULL
          AND "retentionReturnAddressesDays" IS NULL
          AND "retentionReturnPersonalDays" IS NULL
          AND "retentionRecipientDays" IS NULL
          AND "retentionNewsletterConsentDays" IS NULL
          AND "retentionNewsletterRecipientsDays" IS NULL
          AND "retentionTaxDocumentsDays" IS NULL
          AND "retentionUnverifiedAccountsDays" IS NULL
          AND "retentionBlockedEmailsDays" IS NULL
      END
    );
END $$;

----------------------------------------
-- RETURNS AND RETURN_ITEMS: the statement and the pairs of the goods with the money
----------------------------------------
-- returns_text_chk: the name and the email of the statement are trimmed, the name has 1-200
--   characters, the email 3-320 and an at sign.
-- returns_stated_at_chk: a statement is not made before the moment it states (never of the future).
-- returns_source_chk: an admin statement has its admin and its reason, one of the system its reason
--   (a dispute lost, a refund in the dashboard of the provider, which nobody else gives; or a parcel
--   the carrier says the buyer refused), any other has a reason of none; only an admin or the system
--   makes one outside the withdrawal; a statement of an account names the account, one of a form or
--   of the system names none.
-- returns_extends_chk: a statement does not extend itself.
-- returns_proof_chk: the proof is confirmed together with who confirmed it.
-- return_items_quantity_chk, return_items_amount_chk: whole units above 0, money not below 0.
-- return_items_goods_chk: the day and the author of a result come with it (not with expected), the
--   reason of a refusal to accept comes with not_accepted and with nothing else.
-- return_items_pair_chk: the pairs of the goods with the money. The goods that came back (to_stock,
--   written_off, lost) never have their money refused; the goods that were not accepted or did not
--   arrive have none of it refunded or on its way; refunded, pending or failed money is for goods
--   that wait, came back or were lost; refused money is for goods not accepted or not arrived.
-- return_items_money_chk: the code of a closing stays on a refused row whose goods did not arrive
--   (a row names no line of the money journal: the lines name their rows).
-- return_items_paid_units_chk: the units marked as paid by money already with the buyer are units of
--   the row, of goods that wait, came back or were lost (a unit not accepted or not arrived is none).
-- return_items_back_chk: only goods not accepted go back to the buyer in a parcel.
-- returns_accepted_chk: only a statement of the form without the code is accepted, together with
--   who accepted it.
-- returns_manual_under_review_uidx: one statement of the form without the code waits for the check
--   of an admin per order (create_return refuses another first, RETURN_MANUAL_UNDER_REVIEW).
-- order_shipments_return_tracking_uidx: a number of a parcel once per statement, whatever the spaces
--   and the case (record_return_shipment refuses it first, RETURN_SHIPMENT_EXISTS).
-- order_shipments_to_shop_uidx: one parcel to the shop per statement: the goods of a statement go
--   back in one parcel, the units not in it go into a statement of their own (split_return).
-- returns_close_chk: root closes with a code and a note together.
-- order_batch_allocations_returned_chk: never more units back than the order took from the batch.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_text_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_text_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_text_chk
    CHECK (
      "contactName" = btrim("contactName")
      AND char_length("contactName") >= 1 AND char_length("contactName") <= 200
      AND "contactEmail" = btrim("contactEmail")
      AND char_length("contactEmail") >= 3 AND char_length("contactEmail") <= 320
      AND position('@' IN "contactEmail") > 1
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_stated_at_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_stated_at_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_stated_at_chk
    CHECK ("statedAt" <= "createdAt");

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_source_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_source_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_source_chk
    CHECK (
      (source IN ('admin', 'system')) = (reason IS NOT NULL)
      AND (source = 'system' OR reason IS NULL OR reason NOT IN ('dispute_lost', 'provider_refund'))
      AND (source <> 'system' OR reason IN ('dispute_lost', 'provider_refund', 'refused'))
      AND (source IN ('admin', 'system') OR basis = 'withdrawal')
      AND (source IN ('admin', 'account')) = ("createdById" IS NOT NULL)
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_extends_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_extends_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_extends_chk
    CHECK ("extendsId" IS NULL OR "extendsId" <> id);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_split_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_split_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_split_chk
    CHECK ("splitFromId" IS NULL OR "splitFromId" <> id);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_quantity_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_quantity_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_quantity_chk
    CHECK (quantity > 0 AND amount >= 0);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_goods_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_goods_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_goods_chk
    CHECK (
      (goods = 'expected') = ("goodsSetAt" IS NULL)
      AND ("goodsSetAt" IS NULL) = ("goodsSetById" IS NULL)
      AND (goods = 'not_accepted') = ("notAcceptedReason" IS NOT NULL)
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_pair_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_pair_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_pair_chk
    CHECK (
      CASE goods
        WHEN 'expected' THEN money IN ('not_refunded', 'pending', 'refunded', 'failed')
        WHEN 'to_stock' THEN money IN ('not_refunded', 'pending', 'refunded', 'failed')
        WHEN 'written_off' THEN money IN ('not_refunded', 'pending', 'refunded', 'failed')
        WHEN 'lost' THEN money IN ('not_refunded', 'pending', 'refunded', 'failed')
        -- goods paid ahead that never came keep their money back
        WHEN 'not_arrived' THEN money IN ('not_refunded', 'refused', 'refunded')
        ELSE money IN ('not_refunded', 'refused')
      END
      AND (money <> 'refused' OR goods IN ('not_accepted', 'not_arrived'))
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_money_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_money_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_money_chk
    CHECK (
      "refusedCode" IS NULL OR (money = 'refused' AND goods = 'not_arrived')
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_paid_units_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_paid_units_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_paid_units_chk
    CHECK (
      "paidUnits" BETWEEN 0 AND quantity
      AND ("paidUnits" = 0 OR goods IN ('expected', 'to_stock', 'written_off', 'lost'))
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_items_back_chk') THEN
    ALTER TABLE cartlify.return_items DROP CONSTRAINT return_items_back_chk;
  END IF;

  ALTER TABLE cartlify.return_items
    ADD CONSTRAINT return_items_back_chk
    CHECK ("backShipmentId" IS NULL OR goods = 'not_accepted');

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_close_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_close_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_close_chk
    CHECK (("closeCode" IS NULL) = ("closeNote" IS NULL));

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_accepted_chk') THEN
    ALTER TABLE cartlify.returns DROP CONSTRAINT returns_accepted_chk;
  END IF;

  ALTER TABLE cartlify.returns
    ADD CONSTRAINT returns_accepted_chk
    CHECK (
      ("acceptedAt" IS NULL) = ("acceptedById" IS NULL)
      AND ("acceptedAt" IS NULL OR source = 'form_manual')
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_batch_allocations_returned_chk') THEN
    ALTER TABLE cartlify.order_batch_allocations DROP CONSTRAINT order_batch_allocations_returned_chk;
  END IF;

  ALTER TABLE cartlify.order_batch_allocations
    ADD CONSTRAINT order_batch_allocations_returned_chk
    CHECK (returned >= 0 AND returned <= quantity);

  -- the lines of a statement of return name the row and the order; no other line does
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_log_return_item_chk') THEN
    ALTER TABLE cartlify.stock_log DROP CONSTRAINT stock_log_return_item_chk;
  END IF;

  ALTER TABLE cartlify.stock_log
    ADD CONSTRAINT stock_log_return_item_chk
    CHECK (
      (event IN ('stock.return', 'stock.return_write_off', 'stock.return_undo')) = ("returnItemId" IS NOT NULL)
      AND ("returnItemId" IS NULL OR "orderId" IS NOT NULL)
    );
END $$;

CREATE INDEX IF NOT EXISTS stock_log_return_item_idx
  ON cartlify.stock_log ("returnItemId", id)
  WHERE "returnItemId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS returns_manual_under_review_uidx
  ON cartlify.returns ("orderId")
  WHERE source = 'form_manual' AND "closedAt" IS NULL AND "acceptedAt" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS order_shipments_return_tracking_uidx
  ON cartlify.order_shipments ("returnId", upper(regexp_replace("trackingNumber", '\s', '', 'g')))
  WHERE "returnId" IS NOT NULL AND "trackingNumber" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS order_shipments_to_shop_uidx
  ON cartlify.order_shipments ("returnId")
  WHERE direction = 'to_shop';

-- the transfers that wait for the provider: the worker asks about them
CREATE INDEX IF NOT EXISTS return_items_pending_idx
  ON cartlify.return_items ("updatedAt")
  WHERE money = 'pending';

----------------------------------------
-- JOURNALS: the event of a line is written domain.name
----------------------------------------
-- Lower case with one dot, for example product.update_batch or login.google. The same check is
-- on the journals below. The events the app writes are listed in src/config/journalEvents.ts.

DO $$
DECLARE
  v_journal record;
BEGIN
  FOR v_journal IN
    SELECT * FROM (
      VALUES
        ('admin_audit_log', 'admin_audit_log_event_chk'),
        ('product_price_change_logs', 'product_price_change_logs_event_chk'),
        ('account_log', 'account_log_event_chk'),
        ('system_log', 'system_log_event_chk'),
        ('return_log', 'return_log_event_chk'),
        ('legal_acceptances', 'legal_acceptances_event_chk'),
        ('stock_log', 'stock_log_event_chk'),
        ('money_log', 'money_log_event_chk')
    ) AS j (table_name, constraint_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = v_journal.constraint_name
    ) THEN
      EXECUTE format(
        'ALTER TABLE cartlify.%I ADD CONSTRAINT %I CHECK (event ~ %L)',
        v_journal.table_name,
        v_journal.constraint_name,
        '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$'
      );
    END IF;
  END LOOP;
END $$;

----------------------------------------
-- STOCK_LOG: the actor, the change, the operation, the changes, the indexes of the operations
----------------------------------------
-- stock_log_actor_chk: a line has an actor and a role together, or none of them (the system).
-- users_block_chk: a blocked account has its reason of the list, one not blocked has none; the hash
--   of the address is kept only by a blocked account, deleted or not (64 hex characters).
-- stock_log_change_chk: a line is a change (not 0; a correction of a batch moves no units) and the
--   stock after it is not below 0.
-- stock_log_operation_chk: a line belongs to one operation at most: a delivery, a write-off or an
--   order.
-- stock_log_meta_chk: the changes are a list of {field, old, new}.
-- The three operations are found by their id in the lines of one delivery, write-off or order;
-- most lines have none of them, so the indexes hold the lines that have the id.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_log_actor_chk') THEN
    ALTER TABLE cartlify.stock_log
      ADD CONSTRAINT stock_log_actor_chk
      CHECK (("actorId" IS NULL) = ("actorRole" IS NULL));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_block_chk') THEN
    ALTER TABLE cartlify.users DROP CONSTRAINT users_block_chk;
  END IF;

  ALTER TABLE cartlify.users
    ADD CONSTRAINT users_block_chk
    CHECK (
      ("blockedAt" IS NULL) = ("blockReason" IS NULL)
      AND ("blockReason" IS NULL OR "blockReason" IN (
        'payment_fraud', 'dispute_abuse', 'return_abuse', 'chat_abuse', 'terms_breach'
      ))
      AND ("blockedAt" IS NOT NULL OR "blockNote" IS NULL)
      AND (
        "blockedEmailHash" IS NULL
        OR ("blockedAt" IS NOT NULL AND "blockedEmailHash" ~ '^[0-9a-f]{64}$')
      )
    );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_log_change_chk') THEN
    ALTER TABLE cartlify.stock_log DROP CONSTRAINT stock_log_change_chk;
  END IF;

  ALTER TABLE cartlify.stock_log
    ADD CONSTRAINT stock_log_change_chk
    CHECK (("quantityChange" <> 0 OR event = 'stock.batch_correct') AND "stockAfter" >= 0);

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_log_operation_chk') THEN
    ALTER TABLE cartlify.stock_log
      ADD CONSTRAINT stock_log_operation_chk
      CHECK (num_nonnulls("deliveryId", "writeOffId", "orderId") <= 1);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_log_meta_chk') THEN
    ALTER TABLE cartlify.stock_log
      ADD CONSTRAINT stock_log_meta_chk
      CHECK (meta IS NULL OR jsonb_typeof(meta) = 'array');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS stock_log_delivery_idx
  ON cartlify.stock_log ("deliveryId", id)
  WHERE "deliveryId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS stock_log_write_off_idx
  ON cartlify.stock_log ("writeOffId", id)
  WHERE "writeOffId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS stock_log_order_idx
  ON cartlify.stock_log ("orderId", id)
  WHERE "orderId" IS NOT NULL;

-- the kinds of the marks of a delivery or a write-off the client named
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'stock_marks_kind_chk') THEN
    ALTER TABLE cartlify.stock_marks
      ADD CONSTRAINT stock_marks_kind_chk
      CHECK (kind IN ('delivery', 'write_off'));
  END IF;
END $$;

----------------------------------------
-- RETURN_LOG: the actor, the address, the changes
----------------------------------------
-- return_log_actor_chk: a line has an actor and a role together, or none of them (the system).
-- return_log_address_chk: only a line of the buyer keeps the address and the browser.
-- return_log_meta_chk: the changes are a list of {field, old, new}.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_log_actor_chk') THEN
    ALTER TABLE cartlify.return_log
      ADD CONSTRAINT return_log_actor_chk
      CHECK (("actorId" IS NULL) = ("actorRole" IS NULL));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_log_address_chk') THEN
    ALTER TABLE cartlify.return_log
      ADD CONSTRAINT return_log_address_chk
      CHECK ((ip IS NULL AND "userAgent" IS NULL) OR "actorRole" IS NOT DISTINCT FROM 'USER');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'return_log_meta_chk') THEN
    ALTER TABLE cartlify.return_log
      ADD CONSTRAINT return_log_meta_chk
      CHECK (jsonb_typeof(meta) = 'array');
  END IF;
END $$;

-- the address of a buyer is a filter of the journal, the lines of the others have none
CREATE INDEX IF NOT EXISTS return_log_ip_idx
  ON cartlify.return_log (ip, "createdAt")
  WHERE ip IS NOT NULL;

----------------------------------------
-- MONEY_LOG: the actor, the sum, the shape of each event, the indexes
----------------------------------------
-- money_log_actor_chk: a line has an actor and a role together, or none of them (the system).
-- money_log_amount_chk: a line is a movement of money, never 0 (what a line was for is written in
--   the line itself, never in a line of its own).
-- money_log_meta_chk: the meta is a list.
-- money_log_fields_chk: the fields that belong to one kind of line only: the state to a refund
--   (with its time), the failure to a failed refund, the way and the note together, the decision on
--   money given back by hand or taken by a bank to such money (a compensation by hand, a loss of the
--   bank), the words of the provider to a failure.
-- money_log_event_chk (with the other journals, above): the event is written domain.name.
-- money_log_shape_chk: what each event is. The purpose, the part and the sign of the sum (above 0
--   comes to the shop), and what the line has to name: the payment of an order is two parts (goods,
--   delivery) above 0 of an order; a late payment is one part above 0; a refund is goods, delivery
--   and the way back below 0 and the deduction above 0 (a refund of a statement: what money
--   already with the buyer pays of its rows is no line, the rows marked take it), or the whole below 0
--   (of a late payment, or one made by hand); a failed refund names
--   the line it reverses and why; money outside the app has the way, the note and the day, and the
--   parts of a refund of a statement or the whole; what a dispute takes (below 0) and
--   gives back (above 0) names the dispute and the transaction of the provider; what the shop pays a
--   carrier is below 0 and names the parcel, what a carrier gives back for a label voided above 0
--   names the parcel and the cost; a correction (of a sum a person wrote) names the line it corrects;
--   money that came back outside the app is above 0 with the way and the day, of rows of a statement
--   or of a send of the order. An event this
--   check does not know is not refused here (src/config/journalEvents.ts lists them, a test holds
--   the two together).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'money_log_actor_chk') THEN
    ALTER TABLE cartlify.money_log
      ADD CONSTRAINT money_log_actor_chk
      CHECK (("actorId" IS NULL) = ("actorRole" IS NULL));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'money_log_amount_chk') THEN
    ALTER TABLE cartlify.money_log DROP CONSTRAINT money_log_amount_chk;
  END IF;

  ALTER TABLE cartlify.money_log
    ADD CONSTRAINT money_log_amount_chk
    CHECK (amount <> 0);

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'money_log_meta_chk') THEN
    ALTER TABLE cartlify.money_log
      ADD CONSTRAINT money_log_meta_chk
      CHECK (meta IS NULL OR jsonb_typeof(meta) = 'array');
  END IF;

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'money_log_fields_chk') THEN
    ALTER TABLE cartlify.money_log DROP CONSTRAINT money_log_fields_chk;
  END IF;

  ALTER TABLE cartlify.money_log
      ADD CONSTRAINT money_log_fields_chk
      CHECK (
        ((state IS NOT NULL AND "stateAt" IS NOT NULL) = (event = 'money.refund'))
        AND ((state IS NULL) = ("stateAt" IS NULL))
        AND ((failure IS NOT NULL) = (event = 'money.refund_failed'))
        AND ("failureText" IS NULL OR failure IS NOT NULL)
        AND ((method IS NULL) = (note IS NULL))
        AND ("moneyUse" IS NULL OR purpose IN ('hand', 'dispute'))
        AND ("moneyUse" IS DISTINCT FROM 'compensation' OR purpose = 'hand')
        AND ("moneyUse" IS DISTINCT FROM 'loss' OR purpose = 'dispute')
        AND ("bankReference" IS NULL OR event = 'money.refund')
        AND (NOT "byDashboard" OR event = 'money.refund')
      );

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'money_log_shape_chk') THEN
    ALTER TABLE cartlify.money_log DROP CONSTRAINT money_log_shape_chk;
  END IF;

  ALTER TABLE cartlify.money_log
      ADD CONSTRAINT money_log_shape_chk
      CHECK (
        CASE event
          WHEN 'money.payment' THEN
            amount > 0 AND purpose = 'order' AND part IN ('goods', 'delivery')
            AND provider IS NOT NULL AND "paymentId" IS NOT NULL AND "orderId" IS NOT NULL
          WHEN 'money.late_payment' THEN
            amount > 0 AND purpose = 'late_payment' AND part = 'whole'
            AND provider IS NOT NULL AND "paymentId" IS NOT NULL
          WHEN 'money.refund' THEN
            provider IS NOT NULL AND "paymentId" IS NOT NULL
            AND (
              (
                purpose = 'return'
                AND (
                  (part IN ('goods', 'delivery', 'way_back') AND amount < 0)
                  OR (part = 'deduction' AND amount > 0)
                )
              )
              OR (purpose IN ('late_payment', 'hand', 'compensation') AND part = 'whole' AND amount < 0)
            )
          WHEN 'money.refund_failed' THEN
            purpose IN ('return', 'late_payment', 'hand', 'compensation') AND "coversId" IS NOT NULL
            AND provider IS NOT NULL AND "paymentId" IS NOT NULL
          WHEN 'money.outside' THEN
            purpose IN ('return', 'late_payment', 'hand', 'compensation') AND method IS NOT NULL AND "happenedAt" IS NOT NULL
            AND (
              (part = 'deduction' AND amount > 0)
              OR (part IN ('goods', 'delivery', 'way_back', 'whole') AND amount < 0)
            )
          WHEN 'money.return_parcel_cost' THEN
            amount < 0 AND purpose = 'shipping' AND part = 'whole'
            AND "orderShipmentId" IS NOT NULL AND "returnId" IS NOT NULL
          WHEN 'money.shipping_cost' THEN
            amount < 0 AND purpose = 'shipping' AND part = 'whole' AND "orderShipmentId" IS NOT NULL
          WHEN 'money.shipping_refund' THEN
            amount > 0 AND purpose = 'shipping' AND part = 'whole' AND "orderShipmentId" IS NOT NULL
            AND "coversId" IS NOT NULL
          WHEN 'money.dispute_withdrawn' THEN
            amount < 0 AND purpose = 'dispute' AND part = 'whole'
            AND "disputeId" IS NOT NULL AND "balanceTxId" IS NOT NULL
          WHEN 'money.dispute_reinstated' THEN
            amount > 0 AND purpose = 'dispute' AND part = 'whole'
            AND "disputeId" IS NOT NULL AND "balanceTxId" IS NOT NULL
          WHEN 'money.correction' THEN
            "coversId" IS NOT NULL
          WHEN 'money.received' THEN
            amount > 0 AND method IS NOT NULL AND "happenedAt" IS NOT NULL
            AND (
              (purpose = 'return' AND part IN ('goods', 'delivery', 'way_back') AND "returnId" IS NOT NULL)
              OR (purpose = 'shipping' AND part = 'whole' AND "orderShipmentId" IS NOT NULL AND "returnId" IS NULL)
            )
          ELSE true
        END
      );
END $$;

-- a transfer is written once: the same key writes each part of each event once (the lines that use
-- or reverse another line are told apart by it, and the row a line of a part names first); a
-- payment that could not be taken is written once; a refund fails once for each part it had
CREATE UNIQUE INDEX IF NOT EXISTS money_log_transfer_row_uidx
  ON cartlify.money_log (
    "transferKey", event, part, COALESCE("coversId", 0),
    (COALESCE(meta -> 0 ->> 'returnItemId', '') || ':' || COALESCE(meta -> 0 ->> 'orderItemId', ''))
  )
  WHERE "transferKey" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS money_log_late_payment_uidx
  ON cartlify.money_log ("paymentId")
  WHERE event = 'money.late_payment';

CREATE UNIQUE INDEX IF NOT EXISTS money_log_failed_refund_uidx
  ON cartlify.money_log ("refundId", part, COALESCE("coversId", 0))
  WHERE event = 'money.refund_failed' AND "refundId" IS NOT NULL;

-- the refund the provider made is found by its id (the event of the webhook tells it)
CREATE INDEX IF NOT EXISTS money_log_refund_id_idx
  ON cartlify.money_log ("refundId")
  WHERE "refundId" IS NOT NULL;

-- the refunds that wait for the provider: the worker asks about them, the alerts count them
CREATE INDEX IF NOT EXISTS money_log_in_transit_idx
  ON cartlify.money_log ("stateAt", id)
  WHERE state = 'in_transit';

-- the lines of a transfer by its key
CREATE INDEX IF NOT EXISTS money_log_transfer_key_idx
  ON cartlify.money_log ("transferKey")
  WHERE "transferKey" IS NOT NULL;

-- the lines of money given back by hand of a payment or taken by a bank that wait for the decision of
-- root: they stop the transfers of the order (begin_return_refund)
CREATE INDEX IF NOT EXISTS money_log_undecided_idx
  ON cartlify.money_log ("paymentId", id)
  WHERE purpose IN ('hand', 'dispute') AND "moneyUse" IS NULL;

----------------------------------------
-- JOURNALS: the filters an admin reads them by (GET /api/admin/*-log): who did it, the line a line
-- names, the send, the day money really moved, the address; the period and the events go by the
-- indexes of the time of each journal
----------------------------------------
CREATE INDEX IF NOT EXISTS money_log_actor_idx
  ON cartlify.money_log ("actorId", "createdAt")
  WHERE "actorId" IS NOT NULL;

-- the lines that name a line (a failure, money sent another way, what came back of a share or was
-- given up of it): the shares, the alerts and the cards look them up too
CREATE INDEX IF NOT EXISTS money_log_covers_idx
  ON cartlify.money_log ("coversId")
  WHERE "coversId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS money_log_shipment_idx
  ON cartlify.money_log ("orderShipmentId")
  WHERE "orderShipmentId" IS NOT NULL;

CREATE INDEX IF NOT EXISTS money_log_happened_idx
  ON cartlify.money_log ("happenedAt")
  WHERE "happenedAt" IS NOT NULL;

CREATE INDEX IF NOT EXISTS account_log_ip_idx
  ON cartlify.account_log ("ipAddress", "createdAt");

CREATE INDEX IF NOT EXISTS admin_audit_log_ip_idx
  ON cartlify.admin_audit_log (ip, "createdAt");

CREATE INDEX IF NOT EXISTS legal_acceptances_ip_idx
  ON cartlify.legal_acceptances (ip, "createdAt");

-- the language a consent was given in (a version has several, docs/languages.md)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'legal_acceptances_locale_chk') THEN
    ALTER TABLE cartlify.legal_acceptances
      ADD CONSTRAINT legal_acceptances_locale_chk
      CHECK (locale IS NULL OR cartlify.locale_code_valid(locale));
  END IF;
END $$;

----------------------------------------
-- PAYMENT_DISPUTES: the counts that stay within sense, the open ones
----------------------------------------
-- A dispute is found by its payment and by whether it is open: the statuses that end it are won,
-- lost, prevented and warning_closed.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_disputes_counts_chk') THEN
    ALTER TABLE cartlify.payment_disputes
      ADD CONSTRAINT payment_disputes_counts_chk
      CHECK (
        "submissionCount" >= 0
        AND (status NOT IN ('won', 'lost', 'prevented', 'warning_closed') OR "closedAt" IS NOT NULL)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS payment_disputes_open_idx
  ON cartlify.payment_disputes ("evidenceDueBy", id)
  WHERE status NOT IN ('won', 'lost', 'prevented', 'warning_closed');

----------------------------------------
-- ORDERS: the reasons that block the sending
----------------------------------------
-- holds is a list of { reason, since, ref }; the reasons are the four the money functions set; an
-- order that waits for the sending (paid) is the only one that holds any. The status is checked
-- against the list at every change: a cancelled order is emptied in the same statement.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_holds_chk') THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_holds_chk
      CHECK (
        jsonb_typeof(holds) = 'array'
        AND (jsonb_array_length(holds) = 0 OR status = 'paid')
        AND NOT jsonb_path_exists(holds, '$[*] ? (@.type() != "object")')
        AND NOT jsonb_path_exists(
          holds,
          '$[*] ? (!(@.reason == "dispute" || @.reason == "hand_refund" || @.reason == "fraud_warning" || @.reason == "payment_review"))'
        )
      );
  END IF;
END $$;

-- fraudDecided is a list of the refs of the warnings root decided on
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_fraud_decided_chk') THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_fraud_decided_chk CHECK (jsonb_typeof("fraudDecided") = 'array');
  END IF;
END $$;

-- bouncedMails of an order and of a statement: the mails of the buyer that did not arrive, each an
-- object with its kind (mail), when (at, text) and the text of the provider (reason, text or null)
-- (apply_buyer_mail_event, db/05)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_bounced_mails_chk') THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_bounced_mails_chk
      CHECK (
        jsonb_typeof("bouncedMails") = 'array'
        AND NOT jsonb_path_exists(
          "bouncedMails",
          '$[*] ? (@.type() != "object" || !exists(@.mail) || !exists(@.at) || @.mail.type() != "string" || @.at.type() != "string" || (exists(@.reason) && @.reason.type() != "string" && @.reason.type() != "null"))'
        )
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_bounced_mails_chk') THEN
    ALTER TABLE cartlify.returns
      ADD CONSTRAINT returns_bounced_mails_chk
      CHECK (
        jsonb_typeof("bouncedMails") = 'array'
        AND NOT jsonb_path_exists(
          "bouncedMails",
          '$[*] ? (@.type() != "object" || !exists(@.mail) || !exists(@.at) || @.mail.type() != "string" || @.at.type() != "string" || (exists(@.reason) && @.reason.type() != "string" && @.reason.type() != "null"))'
        )
      );
  END IF;
END $$;

-- when the mails of the buyer are known to have arrived (orders.mailsReached, returns.mailsReached):
-- an object of moments, each as text, by kind of mail and "*" (apply_buyer_mail_event, db/05)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_mails_reached_chk') THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_mails_reached_chk
      CHECK (
        jsonb_typeof("mailsReached") = 'object'
        AND NOT jsonb_path_exists("mailsReached", '$.* ? (@.type() != "string")')
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'returns_mails_reached_chk') THEN
    ALTER TABLE cartlify.returns
      ADD CONSTRAINT returns_mails_reached_chk
      CHECK (
        jsonb_typeof("mailsReached") = 'object'
        AND NOT jsonb_path_exists("mailsReached", '$.* ? (@.type() != "string")')
      );
  END IF;
END $$;

-- the orders and the statements with a mail that did not arrive, few among all: the alert of the
-- admins and its list read only them
CREATE INDEX IF NOT EXISTS orders_bounced_mails_idx ON cartlify.orders (id)
WHERE "bouncedMails" <> '[]'::jsonb;

CREATE INDEX IF NOT EXISTS returns_bounced_mails_idx ON cartlify.returns (id)
WHERE "bouncedMails" <> '[]'::jsonb;

----------------------------------------
-- USERS: the form of a language code
----------------------------------------
-- A language is a code (en, uk, pt-BR, zh-Hant; cartlify.locale_code_valid, db/05); the ones the app
-- answers in are decided by the dictionaries that exist (src/locales), not by this form check.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_locale_chk') THEN
    ALTER TABLE cartlify.users
      ADD CONSTRAINT users_locale_chk
      CHECK (locale IS NULL OR cartlify.locale_code_valid(locale));
  END IF;
END $$;

----------------------------------------
-- SHOP_SETTINGS: a row is one setting (docs/shop-settings.md)
----------------------------------------
-- The key is one the server knows and the value of the shape that key takes
-- (shop_setting_value_valid, db/05); the rules between settings are the server's.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_settings_value_chk') THEN
    ALTER TABLE cartlify.shop_settings
      ADD CONSTRAINT shop_settings_value_chk
      CHECK (cartlify.shop_setting_value_valid (key, value));
  END IF;
END $$;

-- The current value of a setting is the latest row of its key (the start of the server and every
-- write read it); the history goes newest first, of every key or of one.
CREATE INDEX IF NOT EXISTS shop_settings_key_id_idx ON cartlify.shop_settings (key, id DESC);

----------------------------------------
-- USERS: the rights of an admin (to run the newsletters, to handle the money)
----------------------------------------
-- Only an admin has them (root needs none): they go off with the role (trg_users_clear_admin_rights,
-- db/05), and the checks keep a buyer from having one whoever sets it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_newsletter_manager_chk') THEN
    ALTER TABLE cartlify.users
      ADD CONSTRAINT users_newsletter_manager_chk
      CHECK (NOT "canManageNewsletters" OR role = 'ADMIN');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_money_manager_chk') THEN
    ALTER TABLE cartlify.users
      ADD CONSTRAINT users_money_manager_chk
      CHECK (NOT "canManageMoney" OR role = 'ADMIN');
  END IF;
END $$;

----------------------------------------
-- NEWSLETTER_SUBSCRIPTIONS: the address, the language, the source, the state
----------------------------------------
-- newsletter_subscriptions_email_chk: an address as the server writes it (lower case, no spaces
--   around it, one at sign, up to 254 characters); the format of an address is the API's to judge.
-- newsletter_subscriptions_locale_chk: a language is a code or none ("no language",
--   the language of the shop is used).
-- newsletter_subscriptions_source_chk: a subscription of an account names its account and has no
--   HMAC; a subscription of the form has no account, and the HMAC of its address (the key of the
--   blocklist) while it lives. One that ended or was stopped may have none: an admin who erased the
--   address (cartlify.newsletter_admin_erase_address) empties it, and the guard of db/05 lets
--   nothing else do so.
-- newsletter_subscriptions_ended_user_chk: the account whose deletion ended a subscription of the form
--   (endedUserId) is named only on a subscription of the form that ended.
-- newsletter_subscriptions_status_chk: what a state holds. A waiting one has the sha256 of the token
--   of its link and the deadline, and is not confirmed or ended; one in force or paused has no link
--   and no end; a stopped one has the time of the end and the reason bounced; an ended one has the
--   time and a reason other than the bounce. Each positive test starts with IS NOT NULL: a check that
--   reads NULL passes.
-- newsletter_subscriptions_tokens_chk: the hash of the link of management and the hash of the link of
--   the unsubscribe are sha256 in hex and two different ones (the token of the button of a mail client
--   opens nothing but the unsubscribe), the salt they are made from is a string of 16 to 128
--   characters.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_email_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_email_chk
      CHECK (
        email = lower(btrim(email))
        AND char_length(email) >= 3 AND char_length(email) <= 254
        AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_locale_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_locale_chk
      CHECK (locale IS NULL OR cartlify.locale_code_valid(locale));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_source_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_source_chk
      CHECK (
        CASE source
          WHEN 'account' THEN
            "userId" IS NOT NULL
            AND "emailHmac" IS NULL
          WHEN 'form' THEN
            "userId" IS NULL
            AND (
              ("emailHmac" IS NOT NULL AND "emailHmac" ~ '^[0-9a-f]{64}$')
              OR ("emailHmac" IS NULL AND status IN ('ended', 'stopped_bounce'))
            )
        END
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_status_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_status_chk
      CHECK (
        CASE status
          WHEN 'pending' THEN
            "confirmHash" IS NOT NULL
            AND "confirmHash" ~ '^[0-9a-f]{64}$'
            AND "confirmExpiresAt" IS NOT NULL
            AND "confirmedAt" IS NULL
            AND "endedAt" IS NULL
            AND "endReason" IS NULL
          WHEN 'active' THEN
            "confirmHash" IS NULL
            AND "confirmExpiresAt" IS NULL
            AND "endedAt" IS NULL
            AND "endReason" IS NULL
          WHEN 'paused_complaint' THEN
            "confirmHash" IS NULL
            AND "confirmExpiresAt" IS NULL
            AND "endedAt" IS NULL
            AND "endReason" IS NULL
          WHEN 'stopped_bounce' THEN
            "confirmHash" IS NULL
            AND "confirmExpiresAt" IS NULL
            AND "endedAt" IS NOT NULL
            AND "endReason" IS NOT NULL
            AND "endReason" = 'bounced'
          WHEN 'ended' THEN
            "confirmHash" IS NULL
            AND "confirmExpiresAt" IS NULL
            AND "endedAt" IS NOT NULL
            AND "endReason" IS NOT NULL
            AND "endReason" <> 'bounced'
        END
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_tokens_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_tokens_chk
      CHECK (
        "manageHash" ~ '^[0-9a-f]{64}$'
        AND "unsubscribeHash" ~ '^[0-9a-f]{64}$'
        AND "unsubscribeHash" <> "manageHash"
        AND char_length("manageSalt") >= 16 AND char_length("manageSalt") <= 128
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscriptions_ended_user_chk') THEN
    ALTER TABLE cartlify.newsletter_subscriptions
      ADD CONSTRAINT newsletter_subscriptions_ended_user_chk
      CHECK ("endedUserId" IS NULL OR (source = 'form' AND status = 'ended'));
  END IF;
END $$;

-- An address has at most one subscription that waits, is in force or is paused: the form and the
-- account share the place, and a second request finds the first. Ended and stopped subscriptions
-- stay beside it as the proof of the consent. The address is compared as written (lower case, by
-- the check above).
CREATE UNIQUE INDEX IF NOT EXISTS newsletter_subscriptions_live_email_uidx
  ON cartlify.newsletter_subscriptions (email)
  WHERE status IN ('pending', 'active', 'paused_complaint');

-- The link of a request that waits (the confirmation, "this was not me") finds the request by the
-- hash of its token. A token belongs to one request: the lookup never has two rows to choose from
-- (the steps read it into one row), and a second request given the same hash is refused. A request
-- that is not waiting has no hash (newsletter_subscriptions_status_chk).
CREATE UNIQUE INDEX IF NOT EXISTS newsletter_subscriptions_pending_confirm_uidx
  ON cartlify.newsletter_subscriptions ("confirmHash")
  WHERE status = 'pending';

-- The blocking of an address finds the requests of the address by its HMAC (a subscription of the
-- form keeps it, one of an account does not). The HMAC is no key: every row an address ever had
-- carries the same one.
CREATE INDEX IF NOT EXISTS newsletter_subscriptions_email_hmac_idx
  ON cartlify.newsletter_subscriptions ("emailHmac")
  WHERE "emailHmac" IS NOT NULL;

-- The export of an account reads an address among the rows of every state; the index of the live
-- addresses above holds only the live ones.
CREATE INDEX IF NOT EXISTS newsletter_subscriptions_email_idx
  ON cartlify.newsletter_subscriptions (email);

-- The list of subscribers for the people who run the newsletters looks for a part of an address with
-- ILIKE '%part%', in the rows of every state; a trigram index serves it from 3 characters on (as
-- users_email_trgm_idx does for the users). Addresses are kept in lower case.
CREATE INDEX IF NOT EXISTS newsletter_subscriptions_email_trgm_idx
  ON cartlify.newsletter_subscriptions USING gin (email cartlify.gin_trgm_ops);

-- the cleanup of the requests that were not confirmed in time
CREATE INDEX IF NOT EXISTS newsletter_subscriptions_pending_expiry_idx
  ON cartlify.newsletter_subscriptions ("confirmExpiresAt")
  WHERE status = 'pending';

-- the cleanup of the ended subscriptions whose term of keeping has passed
CREATE INDEX IF NOT EXISTS newsletter_subscriptions_ended_idx
  ON cartlify.newsletter_subscriptions ("endedAt")
  WHERE status IN ('ended', 'stopped_bounce');

----------------------------------------
-- NEWSLETTER_SUBSCRIPTION_EVENTS: the language, the version of the policy; the campaign
----------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscription_events_locale_chk') THEN
    ALTER TABLE cartlify.newsletter_subscription_events
      ADD CONSTRAINT newsletter_subscription_events_locale_chk
      CHECK (locale IS NULL OR cartlify.locale_code_valid(locale));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_subscription_events_privacy_chk') THEN
    ALTER TABLE cartlify.newsletter_subscription_events
      ADD CONSTRAINT newsletter_subscription_events_privacy_chk
      CHECK ("privacyVersion" IS NULL OR "privacyVersion" >= 1);
  END IF;
END $$;

-- the lines that name a campaign: the unsubscribes from its mails, and the check of the key when a
-- draft is deleted
CREATE INDEX IF NOT EXISTS newsletter_subscription_events_campaign_idx
  ON cartlify.newsletter_subscription_events ("campaignId", id)
  WHERE "campaignId" IS NOT NULL;

----------------------------------------
-- NEWSLETTER_CAMPAIGNS: the name, the text, the totals, the state
----------------------------------------
-- newsletter_campaigns_name_chk: a name the admins see, as the service trims it, up to 200
--   characters.
-- newsletter_campaigns_content_chk: the text is an object (a language to its subject, preview and
--   blocks; the schema of the route judges the rest), the data of the products is an object or a
--   list.
-- newsletter_campaigns_totals_chk: the totals are not negative.
-- newsletter_campaigns_cancel_reason_chk: the reason of a cancellation (the limit of the campaigns,
--   when the system cancelled it) belongs to a cancelled campaign only; one an admin cancelled has none.
-- newsletter_campaigns_status_chk: what a state holds. A draft and a scheduled campaign have not
--   started: no start, no end, no data of products, no total; a scheduled one has its time. A
--   sending one has its start; a finished one the start and the time it finished; a stopped one the
--   start and the time it was stopped; a cancelled one has its time and never started.
-- The lists of campaigns (newest first, and the ones that wait for their time) are served by the
-- indexes of the Prisma model (newsletter_campaigns_createdAt_id_idx,
-- newsletter_campaigns_status_scheduledAt_idx).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_campaigns_name_chk') THEN
    ALTER TABLE cartlify.newsletter_campaigns
      ADD CONSTRAINT newsletter_campaigns_name_chk
      CHECK (name = btrim(name) AND name <> '' AND char_length(name) <= 200);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_campaigns_content_chk') THEN
    ALTER TABLE cartlify.newsletter_campaigns
      ADD CONSTRAINT newsletter_campaigns_content_chk
      CHECK (
        jsonb_typeof(content) = 'object'
        AND ("productsSnapshot" IS NULL OR jsonb_typeof("productsSnapshot") IN ('object', 'array'))
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_campaigns_totals_chk') THEN
    ALTER TABLE cartlify.newsletter_campaigns
      ADD CONSTRAINT newsletter_campaigns_totals_chk
      CHECK (
        "plannedCount" >= 0 AND "sentCount" >= 0 AND "rejectedCount" >= 0
        AND "undeliveredCount" >= 0 AND "complaintCount" >= 0 AND "unsubscribedCount" >= 0
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_campaigns_cancel_reason_chk') THEN
    ALTER TABLE cartlify.newsletter_campaigns
      ADD CONSTRAINT newsletter_campaigns_cancel_reason_chk
      CHECK ("cancelReason" IS NULL OR status = 'cancelled');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_campaigns_status_chk') THEN
    ALTER TABLE cartlify.newsletter_campaigns
      ADD CONSTRAINT newsletter_campaigns_status_chk
      CHECK (
        CASE status
          WHEN 'draft' THEN
            "startedAt" IS NULL AND "finishedAt" IS NULL AND "stoppedAt" IS NULL
            AND "cancelledAt" IS NULL AND "productsSnapshot" IS NULL
            AND "plannedCount" = 0 AND "sentCount" = 0 AND "rejectedCount" = 0
            AND "undeliveredCount" = 0 AND "complaintCount" = 0 AND "unsubscribedCount" = 0
          WHEN 'scheduled' THEN
            "scheduledAt" IS NOT NULL
            AND "startedAt" IS NULL AND "finishedAt" IS NULL AND "stoppedAt" IS NULL
            AND "cancelledAt" IS NULL AND "productsSnapshot" IS NULL
            AND "plannedCount" = 0 AND "sentCount" = 0 AND "rejectedCount" = 0
            AND "undeliveredCount" = 0 AND "complaintCount" = 0 AND "unsubscribedCount" = 0
          WHEN 'sending' THEN
            "startedAt" IS NOT NULL
            AND "finishedAt" IS NULL AND "stoppedAt" IS NULL AND "cancelledAt" IS NULL
          WHEN 'finished' THEN
            "startedAt" IS NOT NULL AND "finishedAt" IS NOT NULL
            AND "stoppedAt" IS NULL AND "cancelledAt" IS NULL
          WHEN 'stopped' THEN
            "startedAt" IS NOT NULL AND "stoppedAt" IS NOT NULL
            AND "finishedAt" IS NULL AND "cancelledAt" IS NULL
          WHEN 'cancelled' THEN
            "cancelledAt" IS NOT NULL
            AND "startedAt" IS NULL AND "finishedAt" IS NULL AND "stoppedAt" IS NULL
        END
      );
  END IF;
END $$;

----------------------------------------
-- NEWSLETTER_RECIPIENTS: the language, the tries, the state
----------------------------------------
-- newsletter_recipients_status_chk: a mail that waits has not been sent and has no id; one that was
--   sent, and later bounced, dropped or complained about, has the time it was sent; one the provider
--   rejected has neither; one the sending left out (skipped: the person unsubscribed meanwhile, or
--   there was nothing to send) never went out and has neither.
-- newsletter_recipients_queue_idx: the mails that wait, in the order they are taken (the tries used,
--   then the id); the sending (newsletter_claim_recipients) reads only these, however many mails of
--   finished campaigns the table holds, and stops at the first rows that fit.
-- newsletter_recipients_sent_at_idx: the mails sent in a day (the daily limit of the newsletters
--   counts them).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_recipients_locale_chk') THEN
    ALTER TABLE cartlify.newsletter_recipients
      ADD CONSTRAINT newsletter_recipients_locale_chk
      CHECK (cartlify.locale_code_valid(locale));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_recipients_attempts_chk') THEN
    ALTER TABLE cartlify.newsletter_recipients
      ADD CONSTRAINT newsletter_recipients_attempts_chk
      CHECK (attempts >= 0 AND ("providerMessageId" IS NULL OR "providerMessageId" <> ''));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_recipients_status_chk') THEN
    ALTER TABLE cartlify.newsletter_recipients
      ADD CONSTRAINT newsletter_recipients_status_chk
      CHECK (
        CASE
          WHEN status = 'queued' THEN "sentAt" IS NULL AND "providerMessageId" IS NULL
          WHEN status IN ('sent', 'bounced', 'dropped', 'complained') THEN "sentAt" IS NOT NULL
          WHEN status = 'skipped' THEN "sentAt" IS NULL AND "providerMessageId" IS NULL
          ELSE true
        END
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS newsletter_recipients_queue_idx
  ON cartlify.newsletter_recipients (attempts, id)
  WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS newsletter_recipients_sent_at_idx
  ON cartlify.newsletter_recipients ("sentAt")
  WHERE "sentAt" IS NOT NULL;

----------------------------------------
-- NEWSLETTER_FORM_BLOCKLIST: the HMAC, who blocked, the reason
----------------------------------------
-- newsletter_form_blocklist_hmac_chk: the HMAC of an address is a sha256 in hex.
-- newsletter_form_blocklist_actor_chk: an entry is made by an admin (named) or by the person
--   (byPerson), exactly one of the two.
-- newsletter_form_blocklist_reason_chk: a reason is trimmed and not empty, up to 200 characters.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_form_blocklist_hmac_chk') THEN
    ALTER TABLE cartlify.newsletter_form_blocklist
      ADD CONSTRAINT newsletter_form_blocklist_hmac_chk
      CHECK ("emailHmac" ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_form_blocklist_actor_chk') THEN
    ALTER TABLE cartlify.newsletter_form_blocklist
      ADD CONSTRAINT newsletter_form_blocklist_actor_chk
      CHECK (("blockedById" IS NOT NULL) <> "byPerson");
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'newsletter_form_blocklist_reason_chk') THEN
    ALTER TABLE cartlify.newsletter_form_blocklist
      ADD CONSTRAINT newsletter_form_blocklist_reason_chk
      CHECK (reason IS NULL OR (reason = btrim(reason) AND reason <> ''));
  END IF;
END $$;

----------------------------------------
-- SHOP_COUNTRIES: the shape of the fields of a country
----------------------------------------
-- shop_countries_country_chk: the country is two capital letters.
-- shop_countries_texts_chk: the tax number, its label, the group of the threshold and the text of a
--   sale without tax are trimmed and not empty when given.
-- shop_countries_amounts_chk: the limit of a parcel and the threshold are above 0, at most what an
--   amount of the shop holds; a threshold ends after its period starts.
-- The rules between the fields (what each rule needs) and the rates are checked by
-- shop_countries_before_write (db/05), the countries of one group by shop_countries_group_check.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_countries_country_chk') THEN
    ALTER TABLE cartlify.shop_countries
      ADD CONSTRAINT shop_countries_country_chk
      CHECK (country ~ '^[A-Z]{2}$');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_countries_texts_chk') THEN
    ALTER TABLE cartlify.shop_countries
      ADD CONSTRAINT shop_countries_texts_chk
      CHECK (
        ("taxNumber" IS NULL OR ("taxNumber" = btrim("taxNumber") AND "taxNumber" <> ''))
        AND ("taxNumberLabel" IS NULL OR cartlify.texts_valid("taxNumberLabel", 30))
        AND ("thresholdGroup" IS NULL OR ("thresholdGroup" = btrim("thresholdGroup") AND "thresholdGroup" <> ''))
        AND ("exemptionText" IS NULL OR cartlify.texts_valid("exemptionText", 500))
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'shop_countries_amounts_chk') THEN
    ALTER TABLE cartlify.shop_countries
      ADD CONSTRAINT shop_countries_amounts_chk
      CHECK (
        ("parcelLimit" IS NULL OR ("parcelLimit" > 0 AND "parcelLimit" <= 99999999.99))
        AND ("thresholdAmount" IS NULL OR ("thresholdAmount" > 0 AND "thresholdAmount" <= 99999999.99))
      );
  END IF;
END $$;

----------------------------------------
-- TAX_GROUPS: the name of a group
----------------------------------------
-- tax_groups_name_chk: the name is trimmed, 1-100 characters (unique: tax_groups_name_key).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_groups_name_chk') THEN
    ALTER TABLE cartlify.tax_groups
      ADD CONSTRAINT tax_groups_name_chk
      CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 100);
  END IF;
END $$;

----------------------------------------
-- ORDER_ITEMS and ORDER_DELIVERIES: the tax the confirmation fixed
----------------------------------------
-- order_items_tax_chk: the fields of the tax come together (a rule, a country, the tax; a rate for
--   the rules that take one, no tax without it), the rate from 0 to 100, the tax from 0 to the price
--   of the line; the price of the catalog is given only above a lower unit price.
-- order_deliveries_tax_chk: the rule, the parts and the tax of the delivery come together, the tax
--   from 0 to its price.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_items_tax_chk') THEN
    ALTER TABLE cartlify.order_items
      ADD CONSTRAINT order_items_tax_chk
      CHECK (
        (
          "taxRule" IS NULL AND "taxCountry" IS NULL AND "taxGroupId" IS NULL
          AND "taxRate" IS NULL AND "taxAmount" IS NULL AND "listUnitPrice" IS NULL
        )
        OR (
          "taxRule" IS NOT NULL AND "taxCountry" ~ '^[A-Z]{2}$' AND "taxAmount" IS NOT NULL
          AND "taxAmount" >= 0 AND "taxAmount" <= "totalPrice"
          AND ("taxRate" IS NULL OR ("taxRate" >= 0 AND "taxRate" <= 100))
          AND (("taxRule" IN ('seller', 'recipient')) = ("taxRate" IS NOT NULL))
          AND ("taxRate" IS NOT NULL OR "taxAmount" = 0)
          AND ("listUnitPrice" IS NULL OR "listUnitPrice" > "unitPrice")
        )
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_deliveries_tax_chk') THEN
    ALTER TABLE cartlify.order_deliveries
      ADD CONSTRAINT order_deliveries_tax_chk
      CHECK (
        ("taxRule" IS NULL AND "taxLines" IS NULL AND "taxAmount" IS NULL)
        OR (
          "taxRule" IS NOT NULL AND jsonb_typeof("taxLines") = 'array' AND "taxAmount" IS NOT NULL
          AND "taxAmount" >= 0 AND "taxAmount" <= price
        )
      );
  END IF;
END $$;

----------------------------------------
-- TAX_DOCUMENTS: what each kind of document holds
----------------------------------------
-- tax_documents_number_chk: an invoice and a credit note have a series and a number from 1, a
--   receipt has neither.
-- tax_documents_corrects_chk: a credit note and a return receipt name what they correct.
-- tax_documents_receipt_chk: a receipt has its state and its tries, and its provider from its first
--   try (the worker of the receipts writes it), a document of ours has none of what a receipt keeps.
-- tax_documents_sums_chk: the net and the tax make the gross; an invoice and a receipt of a sale
--   are 0 or more, a credit note and a return receipt 0 or less; the tax has the sign of the gross.
-- tax_documents_shape_chk: the copies are objects and the lines and sums lists; the language and the
--   currency have their shapes.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_number_chk') THEN
    ALTER TABLE cartlify.tax_documents
      ADD CONSTRAINT tax_documents_number_chk
      CHECK (
        CASE
          WHEN kind IN ('invoice', 'credit_note') THEN series IS NOT NULL AND number IS NOT NULL AND number >= 1
          ELSE series IS NULL AND number IS NULL
        END
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_corrects_chk') THEN
    ALTER TABLE cartlify.tax_documents
      ADD CONSTRAINT tax_documents_corrects_chk
      CHECK (kind NOT IN ('credit_note', 'return_receipt') OR "correctsId" IS NOT NULL);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_receipt_chk') THEN
    ALTER TABLE cartlify.tax_documents
      ADD CONSTRAINT tax_documents_receipt_chk
      CHECK (
        CASE
          WHEN kind IN ('receipt', 'return_receipt') THEN
            (provider IS NOT NULL OR ("receiptState" = 'pending' AND "receiptAttempts" = 0))
            AND "receiptState" IS NOT NULL AND "receiptStateAt" IS NOT NULL
            AND "receiptAttempts" >= 0
            AND (("receiptState" = 'manual') = ("receiptConfirmedById" IS NOT NULL))
          ELSE
            provider IS NULL AND "receiptState" IS NULL AND "receiptStateAt" IS NULL
            AND "receiptNumber" IS NULL AND "receiptUrl" IS NULL AND "receiptCode" IS NULL
            AND "receiptText" IS NULL AND "receiptAttempts" = 0 AND "receiptError" IS NULL
            AND "receiptNextAt" IS NULL AND "receiptConfirmedById" IS NULL AND "documentId" IS NULL
        END
      );
  END IF;

  -- the link to check a receipt is shown to the buyer: https without spaces
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_receipt_url_chk') THEN
    ALTER TABLE cartlify.tax_documents DROP CONSTRAINT tax_documents_receipt_url_chk;
  END IF;
  ALTER TABLE cartlify.tax_documents
    ADD CONSTRAINT tax_documents_receipt_url_chk
    CHECK ("receiptUrl" IS NULL OR "receiptUrl" ~ '^https://[^[:space:]]+$');

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_sums_chk') THEN
    ALTER TABLE cartlify.tax_documents
      ADD CONSTRAINT tax_documents_sums_chk
      CHECK (
        net + tax = gross
        AND CASE
          WHEN kind IN ('invoice', 'receipt') THEN gross >= 0 AND tax >= 0
          ELSE gross <= 0 AND tax <= 0
        END
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_documents_shape_chk') THEN
    ALTER TABLE cartlify.tax_documents
      ADD CONSTRAINT tax_documents_shape_chk
      CHECK (
        jsonb_typeof(seller) = 'object' AND jsonb_typeof(buyer) = 'object'
        AND jsonb_typeof(lines) = 'array' AND jsonb_typeof(totals) = 'array'
        AND jsonb_typeof(details) = 'object'
        AND cartlify.locale_code_valid(locale) AND currency ~ '^[A-Z]{3}$'
        AND ("taxCountry" IS NULL OR "taxCountry" ~ '^[A-Z]{2}$')
      );
  END IF;
END $$;

-- the receipts the worker sends: the ones that wait, by the time of their next try
CREATE INDEX IF NOT EXISTS tax_documents_pending_receipts_idx
  ON cartlify.tax_documents ("receiptNextAt", id)
  WHERE "receiptState" = 'pending';

-- the report of the tax reads the documents of a period by the time they were made
CREATE INDEX IF NOT EXISTS tax_documents_created_idx ON cartlify.tax_documents ("createdAt", id);

----------------------------------------
-- ACCOUNT_LOG: the line of the failed logins on unknown emails, one an hour
----------------------------------------
-- account_log_shape_chk: a line names its account with its email and role and happened once, its
--   changes are a list; the
--   one line without an account counts the failed logins of an hour on unknown emails
--   (login.failed_unknown) and keeps no email, role, address or browser.
-- account_log_unknown_hour_key: one such line an hour (log_failed_login_unknown counts on it).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'account_log_shape_chk') THEN
    ALTER TABLE cartlify.account_log
      ADD CONSTRAINT account_log_shape_chk
      CHECK (
        count >= 1
        AND (meta IS NULL OR jsonb_typeof(meta) = 'array')
        AND (
          (
            "userId" IS NOT NULL AND email IS NOT NULL AND role IS NOT NULL AND count = 1
            AND "event" <> 'login.failed_unknown'
          )
          OR (
            "userId" IS NULL AND email IS NULL AND role IS NULL
            AND "ipAddress" IS NULL AND "userAgent" IS NULL
            AND "event" = 'login.failed_unknown'
          )
        )
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS account_log_unknown_hour_key
  ON cartlify.account_log ("event", (date_trunc('hour', "createdAt")))
  WHERE "userId" IS NULL;

----------------------------------------
-- SYSTEM_LOG: what did it, the outcome, the refused requests of an hour
----------------------------------------
-- system_log_source_chk: the source is written domain.name, like the event (stripe.webhook,
--   worker.order_timeout).
-- system_log_shape_chk: the changes are a list; a line done has no code, a failed one has its
--   code; only a refused request counts more than once.
-- system_log_rejected_hour_key: one line an hour for a source, an event and a code of the refused
--   requests (log_system_rejection counts on it).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'system_log_source_chk') THEN
    ALTER TABLE cartlify.system_log
      ADD CONSTRAINT system_log_source_chk
      CHECK (source ~ '^[a-z][a-z0-9_]*[.][a-z][a-z0-9_]*$');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'system_log_shape_chk') THEN
    ALTER TABLE cartlify.system_log
      ADD CONSTRAINT system_log_shape_chk
      CHECK (
        (meta IS NULL OR jsonb_typeof(meta) = 'array')
        AND count >= 1
        AND (outcome = 'rejected' OR count = 1)
        AND (outcome <> 'done' OR "errorCode" IS NULL)
        AND (outcome <> 'failed' OR "errorCode" IS NOT NULL)
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS system_log_rejected_hour_key
  ON cartlify.system_log (
    source, "event", (COALESCE("errorCode", '')), (date_trunc('hour', "createdAt"))
  )
  WHERE outcome = 'rejected';

----------------------------------------
-- PERSON_ACCESS_LOG: a card or a list
----------------------------------------
-- person_access_log_shape_chk: a card names its person and keeps what was seen in items, nothing of
--   a list; a list names its place and the key of its filter and keeps its people in personIds,
--   with no person and no items. The place is written lower case (users, orders, ...).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'person_access_log_shape_chk') THEN
    ALTER TABLE cartlify.person_access_log
      ADD CONSTRAINT person_access_log_shape_chk
      CHECK (
        jsonb_typeof(items) = 'array'
        AND "personIds" IS NOT NULL
        AND (
          (
            kind = 'card' AND "personId" IS NOT NULL AND place IS NULL AND filter IS NULL
            AND search IS NULL AND "filterKey" IS NULL AND "personIds" = '{}'::integer[]
          )
          OR (
            kind = 'list' AND "personId" IS NULL AND place ~ '^[a-z][a-z0-9_]*$'
            AND "filterKey" IS NOT NULL AND items = '[]'::jsonb
            AND (filter IS NULL OR jsonb_typeof(filter) = 'object')
          )
        )
      );
  END IF;
END $$;

----------------------------------------
-- USERS AND ORDERS: the counts and the times the journals no longer keep
----------------------------------------
-- users_removals_chk: the counts of the avatars and the reviews taken away are not below 0.
-- orders_step_back_chk: only a paid order has had a step of its shipping taken back.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_removals_chk') THEN
    ALTER TABLE cartlify.users
      ADD CONSTRAINT users_removals_chk
      CHECK ("avatarRemovals" >= 0 AND "reviewRemovals" >= 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_step_back_chk') THEN
    ALTER TABLE cartlify.orders
      ADD CONSTRAINT orders_step_back_chk
      CHECK ("stepBackAt" IS NULL OR "paidAt" IS NOT NULL);
  END IF;
END $$;

----------------------------------------
-- USERS: the addresses kept from a registration
----------------------------------------
-- A registration and a change of an email ask whether the address is kept for someone (email_held):
-- the address before a change of another account, and the hash of the address of a blocked account
-- (deleted or not). Few rows have either, so the indexes hold only those.
CREATE INDEX IF NOT EXISTS users_previous_email_idx
  ON cartlify.users ("previousEmail")
  WHERE "previousEmail" IS NOT NULL;

CREATE INDEX IF NOT EXISTS users_blocked_email_hash_idx
  ON cartlify.users ("blockedEmailHash")
  WHERE "blockedEmailHash" IS NOT NULL;
