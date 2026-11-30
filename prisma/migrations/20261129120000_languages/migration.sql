-- The languages and the currency of the shop (item 8, docs/languages.md): a code of a language may
-- name a region or a script (pt-BR, zh-Hant), and the texts of the catalog are of several languages,
-- one column of jsonb each ({ "<language>": text }). A text that was one string becomes the text of
-- English; the databases are empty, this only keeps the step whole.

-- AlterTable: the columns of a language take a full code
ALTER TABLE "tax_documents" ALTER COLUMN "locale" SET DATA TYPE VARCHAR(35);
ALTER TABLE "newsletter_subscriptions" ALTER COLUMN "locale" SET DATA TYPE VARCHAR(35);
ALTER TABLE "newsletter_subscription_events" ALTER COLUMN "locale" SET DATA TYPE VARCHAR(35);
ALTER TABLE "newsletter_recipients" ALTER COLUMN "locale" SET DATA TYPE VARCHAR(35);

-- what reads the columns of the texts as strings goes first; db/04 and db/06 make it again over
-- jsonb (the statistics of the admin, the checks of the directory of characteristics, the names
-- that were unique in one language)
DROP VIEW IF EXISTS "admin_stats_view";
ALTER TABLE "attribute_groups" DROP CONSTRAINT IF EXISTS "attribute_groups_values_chk";
ALTER TABLE "attributes" DROP CONSTRAINT IF EXISTS "attributes_values_chk";
ALTER TABLE "attribute_options" DROP CONSTRAINT IF EXISTS "attribute_options_values_chk";
ALTER TABLE "variant_attribute_values" DROP CONSTRAINT IF EXISTS "variant_attribute_values_value_chk";
DROP INDEX IF EXISTS "attribute_groups_name_uidx";
DROP INDEX IF EXISTS "attributes_name_uidx";
DROP INDEX IF EXISTS "attribute_options_name_uidx";
ALTER TABLE "shop_countries" DROP CONSTRAINT IF EXISTS "shop_countries_texts_chk";

-- AlterTable: the texts of the catalog and the name an order item keeps
ALTER TABLE "categories"
  ALTER COLUMN "name" SET DATA TYPE JSONB USING jsonb_build_object('en', "name"),
  ALTER COLUMN "description" SET DATA TYPE JSONB
    USING CASE WHEN "description" IS NULL THEN NULL ELSE jsonb_build_object('en', "description") END;
ALTER TABLE "attribute_groups" ALTER COLUMN "name" SET DATA TYPE JSONB USING jsonb_build_object('en', "name");
ALTER TABLE "attributes" ALTER COLUMN "name" SET DATA TYPE JSONB USING jsonb_build_object('en', "name");
ALTER TABLE "attribute_options" ALTER COLUMN "name" SET DATA TYPE JSONB USING jsonb_build_object('en', "name");
ALTER TABLE "products" ALTER COLUMN "description" SET DATA TYPE JSONB
  USING CASE WHEN "description" IS NULL THEN NULL ELSE jsonb_build_object('en', "description") END;
ALTER TABLE "variant_attribute_values" ALTER COLUMN "textValue" SET DATA TYPE JSONB
  USING CASE WHEN "textValue" IS NULL THEN NULL ELSE jsonb_build_object('en', "textValue") END;
ALTER TABLE "order_items" ALTER COLUMN "productName" SET DATA TYPE JSONB
  USING CASE WHEN "productName" IS NULL THEN NULL ELSE jsonb_build_object('en', "productName") END;
ALTER TABLE "shop_countries"
  ALTER COLUMN "exemptionText" SET DATA TYPE JSONB
    USING CASE WHEN "exemptionText" IS NULL THEN NULL ELSE jsonb_build_object('en', "exemptionText") END,
  ALTER COLUMN "taxNumberLabel" SET DATA TYPE JSONB
    USING CASE WHEN "taxNumberLabel" IS NULL THEN NULL ELSE jsonb_build_object('en', "taxNumberLabel") END;

-- the legal texts of several languages, with the sha256 of each language, and the language a consent
-- was given in
ALTER TABLE "legal_documents" DROP CONSTRAINT IF EXISTS "legal_documents_title_chk";
ALTER TABLE "legal_documents" DROP CONSTRAINT IF EXISTS "legal_documents_content_chk";
ALTER TABLE "legal_documents" DROP CONSTRAINT IF EXISTS "legal_documents_version_chk";
ALTER TABLE "legal_documents"
  ALTER COLUMN "title" SET DATA TYPE JSONB USING jsonb_build_object('en', "title"),
  ALTER COLUMN "content" SET DATA TYPE JSONB USING jsonb_build_object('en', "content"),
  ALTER COLUMN "sha256" SET DATA TYPE JSONB USING jsonb_build_object('en', "sha256");
ALTER TABLE "legal_acceptances" ADD COLUMN "locale" VARCHAR(35);
