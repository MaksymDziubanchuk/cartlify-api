BEGIN;

-- A busy table makes the script wait for its lock, and every request of the app waits behind
-- the script. After 5 s the script stops and is run again (db-run-sql.yml).
SET LOCAL lock_timeout = '5s';

-- Everything below is created and owned by cartlify_owner, whoever runs the script.
SET LOCAL ROLE cartlify_owner;

------------------------------------------------------------
-- MONEY
------------------------------------------------------------
-- The current value of a setting of the data of the shop (its latest row), for the steps of the
-- database that need one: null when root never set it. First in the file: the functions of sql that
-- read a setting (cartlify.variant_names) are checked against it when they are made.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_now (p_key text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT s.value FROM cartlify.shop_settings AS s WHERE s.key = p_key ORDER BY s.id DESC LIMIT 1;
$$;

-- The digits after the point of the money of the shop: 0 for a currency with no cents (the yen, the
-- won; src/config/currency.ts, CURRENCIES_WITHOUT_CENTS), 2 for any other. The server writes the
-- currency as the setting shopCurrency at each start (src/config/shopSettings.ts); before that, 2.
-- Every sum a function makes or checks is rounded to these digits; the columns hold two. plpgsql,
-- so it may be created before shop_setting_now, which it reads.
CREATE OR REPLACE FUNCTION cartlify.money_digits () RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  RETURN CASE
    WHEN lower(COALESCE(cartlify.shop_setting_now('shopCurrency') #>> '{}', '')) IN (
      'bif', 'clp', 'djf', 'gnf', 'isk', 'jpy', 'kmf', 'krw', 'mga',
      'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf'
    ) THEN 0
    ELSE 2
  END;
END;
$$;

------------------------------------------------------------
-- LANGUAGES AND TEXTS
------------------------------------------------------------
-- First in the file: the functions of sql that read a text of several languages are checked
-- against these when they are made.
-- The form of a code of a language (src/config/locales.ts, LOCALE_CODE): the language in two or
-- three small letters, then if needed the script (four letters, the first capital) and the region
-- (two capitals or three digits): en, uk, pt-BR, zh-Hant, sr-Latn, es-419. One pattern for every
-- column, setting and function that holds a language.
CREATE OR REPLACE FUNCTION cartlify.locale_code_pattern () RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$'::text;
$$;

CREATE OR REPLACE FUNCTION cartlify.locale_code_valid (p_code text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_code ~ cartlify.locale_code_pattern();
$$;

-- A text of several languages, the value of a column of jsonb (docs/languages.md): an object of at
-- least one language, each key a code of a language, each value a text that is not empty, with no
-- blank at its start or end, of at most p_max characters (null: no limit). Whether the language of
-- the shop is among them is the guard below: a CHECK cannot read the settings.
CREATE OR REPLACE FUNCTION cartlify.texts_valid (p_texts jsonb, p_max integer DEFAULT NULL) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(p_texts) = 'object'
    AND p_texts <> '{}'::jsonb
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each(p_texts) AS e
      WHERE NOT COALESCE(cartlify.locale_code_valid(e.key), false)
        OR jsonb_typeof(e.value) <> 'string'
        OR (e.value #>> '{}') = ''
        OR (e.value #>> '{}') ~ '^\s|\s$'
        OR (p_max IS NOT NULL AND char_length(e.value #>> '{}') > p_max)
    );
$$;

-- The same, for a text kept as it was sent (the text of a legal version, whose sha256 is of the
-- very words shown): blanks at its edges are part of it, a text of blanks only is none.
CREATE OR REPLACE FUNCTION cartlify.texts_as_sent_valid (p_texts jsonb, p_max integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(p_texts) = 'object'
    AND p_texts <> '{}'::jsonb
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each(p_texts) AS e
      WHERE NOT COALESCE(cartlify.locale_code_valid(e.key), false)
        OR jsonb_typeof(e.value) <> 'string'
        OR (e.value #>> '{}') !~ '[^[:space:]]'
        OR char_length(e.value #>> '{}') > p_max
    );
$$;

-- The text of the first of these languages it has, in their order (the one asked, its shorter forms,
-- the one of the shop: textInSql, src/helpers/texts.ts), else of the first by its code (a text has
-- the language of the shop, so this is only a floor).
CREATE OR REPLACE FUNCTION cartlify.text_in (p_texts jsonb, VARIADIC p_locales text[]) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    (
      SELECT p_texts ->> l.locale
      FROM unnest(p_locales) WITH ORDINALITY AS l(locale, n)
      WHERE p_texts ? l.locale
      ORDER BY l.n
      LIMIT 1
    ),
    (SELECT e.value FROM jsonb_each_text(p_texts) AS e ORDER BY e.key LIMIT 1)
  );
$$;

-- Every language of a text in one line, for a search that finds a word in any of them.
CREATE OR REPLACE FUNCTION cartlify.texts_search (p_texts jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT string_agg(e.value, ' ' ORDER BY e.key) FROM jsonb_each_text(p_texts) AS e;
$$;

------------------------------------------------------------
-- CONTEXT HELPERS
------------------------------------------------------------

-- The actor context lives in three settings that last until the end of the transaction
-- (cartlify.role, cartlify.user_id, cartlify.guest_id). The server sets them first in every
-- transaction (src/db/dbContext.service.ts); the policies and the system functions only read
-- them, through the helpers below.

-- Sets the actor of the transaction. A GUEST context carries a guest id, any other role carries
-- a user id. An ADMIN context without a user id is "the system" (see is_system).
CREATE OR REPLACE FUNCTION cartlify.set_current_context (
  p_role cartlify."Role",
  p_user_id integer DEFAULT NULL,
  p_guest_id uuid DEFAULT NULL
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('cartlify.role', COALESCE(p_role::text, ''), true);

  PERFORM set_config('cartlify.user_id',  '', true);
  PERFORM set_config('cartlify.guest_id', '', true);

  -- whom the system works for is said after the context it is for (log_return_step)
  PERFORM set_config('cartlify.works_for', '', true);
  PERFORM set_config('cartlify.works_for_buyer', '', true);

  IF p_role = 'GUEST' THEN
    PERFORM set_config('cartlify.guest_id', COALESCE(p_guest_id::text, ''), true);
  ELSE
    PERFORM set_config('cartlify.user_id', COALESCE(p_user_id::text, ''), true);
  END IF;
END;
$$;

-- Returns the user id of the context, or NULL for a guest, the system or no context.
CREATE OR REPLACE FUNCTION cartlify.current_actor_id () RETURNS integer LANGUAGE plpgsql STABLE AS $$
DECLARE
  uid_text text;
BEGIN
  uid_text := btrim(current_setting('cartlify.user_id', true));

  IF uid_text IS NULL OR uid_text = '' THEN
    RETURN NULL;
  END IF;

  IF uid_text ~ '^[0-9]+$' THEN
    RETURN uid_text::integer;
  END IF;

  RETURN NULL;
END;
$$;

-- Returns the guest id of the context, or NULL when it is empty or not a uuid.
CREATE OR REPLACE FUNCTION cartlify.current_guest_id () RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE gid_text text;
BEGIN
  gid_text := btrim(current_setting('cartlify.guest_id', true));
  IF gid_text IS NULL OR gid_text = '' THEN RETURN NULL; END IF;
  RETURN gid_text::uuid;
EXCEPTION WHEN invalid_text_representation THEN
  RETURN NULL;
END;
$$;

-- Returns the role of the context, or NULL when there is none or it is not a known role.
CREATE OR REPLACE FUNCTION cartlify.current_actor_role () RETURNS cartlify."Role" LANGUAGE plpgsql STABLE AS $$
DECLARE
  role_text text;
BEGIN
  role_text := btrim(current_setting('cartlify.role', true));

  IF role_text IS NULL OR role_text = '' THEN
    RETURN NULL;
  END IF;

  IF role_text IN ('GUEST', 'USER', 'ADMIN', 'ROOT') THEN
    RETURN role_text::cartlify."Role";
  END IF;

  RETURN NULL;
END;
$$;

-- True for ADMIN and ROOT, the system included; false without a context.
CREATE OR REPLACE FUNCTION cartlify.is_admin () RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  a_role cartlify."Role";
BEGIN
  a_role := cartlify.current_actor_role();

  IF a_role IS NULL THEN
    RETURN false;
  END IF;

  RETURN a_role IN ('ADMIN', 'ROOT');
END;
$$;

-- True for ROOT only.
CREATE OR REPLACE FUNCTION cartlify.is_root () RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  a_role cartlify."Role";
BEGIN
  a_role := cartlify.current_actor_role();

  IF a_role IS NULL THEN
    RETURN false;
  END IF;

  RETURN a_role = 'ROOT';
END;
$$;

-- True when the server acts as the system: the ADMIN role without a user id, as setAdminContext
-- sets it (the payment webhook, the reservation worker, the password reset, periodic jobs). A
-- signed-in admin always has an id.
CREATE OR REPLACE FUNCTION cartlify.is_system () RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN cartlify.current_actor_role() IS NOT DISTINCT FROM 'ADMIN'
    AND cartlify.current_actor_id() IS NULL;
END;
$$;

-- True when the signed-in actor has this user id.
CREATE OR REPLACE FUNCTION cartlify.is_owner (p_user_id integer) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
  a_id integer;
BEGIN
  a_id := cartlify.current_actor_id();

  IF a_id IS NULL OR p_user_id IS NULL THEN
    RETURN false;
  END IF;

  RETURN a_id = p_user_id;
END;
$$;

-- True for an admin or root, and for the owner of the row.
CREATE OR REPLACE FUNCTION cartlify.is_owner_or_admin (p_user_id integer) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN cartlify.is_admin() OR cartlify.is_owner(p_user_id);
END;
$$;

------------------------------------------------------------
-- AUTH AND USERS
------------------------------------------------------------

-- Reads the login data of an account by email (trimmed, lower case); no row when there is no
-- such account or it is deleted (the address a deleted account got is no way in). System
-- function: runs as the owner, a guest cannot read users. Only a guest may
-- call it, a login always starts from the guest context (LOGIN_LOOKUP_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.auth_get_user_for_login (p_email text) RETURNS TABLE (
  id int,
  password_hash text,
  role cartlify."Role",
  is_verified boolean,
  auth_provider cartlify."AuthProvider"
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF cartlify.current_actor_role() IS DISTINCT FROM 'GUEST' THEN
    RAISE EXCEPTION 'LOGIN_LOOKUP_FORBIDDEN';
  END IF;

  RETURN QUERY
  SELECT u.id, u."passwordHash", u.role, u."isVerified", u."authProvider"
  FROM cartlify.users u
  WHERE u.email = lower(btrim(p_email))
    AND u."deletedAt" IS NULL
  LIMIT 1;

END;
$$;

-- Reads the profile of an account by id. System function: runs as the owner, RLS shows a user
-- only their own row. Callable by a signed-in user, admin or root, never by a guest
-- (USER_PROFILE_READ_FORBIDDEN). A user gets the name, the avatar and the dates, the other
-- fields are null (the own email too, a user reads it from /users/me). An admin or root gets the
-- whole profile and also sees a deleted account; for everybody else it is no row. The password
-- hash, the provider id and the id of the avatar file are not in the result.
CREATE OR REPLACE FUNCTION cartlify.users_get_public_profile (p_user_id int) RETURNS TABLE (
  id int,
  created_at timestamptz,
  updated_at timestamptz,
  name text,
  avatar_url text,
  -- admin or root only
  email text,
  role cartlify."Role",
  auth_provider cartlify."AuthProvider",
  is_verified boolean,
  locale text,
  phone text,
  deleted_at timestamptz
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_admin boolean;
BEGIN
  IF cartlify.current_actor_role() IS NULL
     OR cartlify.current_actor_role() NOT IN ('USER', 'ADMIN', 'ROOT')
     OR cartlify.current_actor_id() IS NULL
  THEN
    RAISE EXCEPTION 'USER_PROFILE_READ_FORBIDDEN';
  END IF;

  v_admin := cartlify.is_admin();

  -- prisma keeps dates as utc in columns without a time zone, the result type wants
  -- timestamptz, so they are read as utc
  RETURN QUERY
  SELECT
    u.id,
    u."createdAt" AT TIME ZONE 'UTC',
    u."updatedAt" AT TIME ZONE 'UTC',
    u.name,
    u."avatarUrl",
    CASE WHEN v_admin THEN u.email END,
    CASE WHEN v_admin THEN u.role END,
    CASE WHEN v_admin THEN u."authProvider" END,
    CASE WHEN v_admin THEN u."isVerified" END,
    CASE WHEN v_admin THEN u.locale END,
    CASE WHEN v_admin THEN u.phone END,
    CASE WHEN v_admin THEN u."deletedAt" AT TIME ZONE 'UTC' END
  FROM cartlify.users u
  WHERE u.id = p_user_id
    AND (v_admin OR u."deletedAt" IS NULL)
  LIMIT 1;

END;
$$;

-- Takes the avatar of another account away (moderation). System function: runs as the owner,
-- because only root may change the row of another account by plain SQL; the policy for the
-- owner role lets this function update the row, and trg_users_update_columns limits the change to
-- the avatar fields and the time of the change, nothing else. Callable by a signed-in admin or root with an id, never by the system
-- (USER_AVATAR_REMOVE_FORBIDDEN, also when an admin aims at an account that is not a USER).
-- An admin takes the avatar of a USER account only, root of any account; the own avatar goes
-- through PATCH /api/users/me. The result says whether an avatar was taken, read under the lock
-- of the row: the id of its file (the server deletes the file after the commit) and its address.
-- removed is false when the account had none.
CREATE OR REPLACE FUNCTION cartlify.remove_user_avatar (p_user_id integer) RETURNS TABLE (
  removed boolean,
  public_id text,
  avatar_url text
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_role cartlify."Role";
  v_avatar_url text;
  v_public_id text;
BEGIN
  IF NOT cartlify.is_admin() OR cartlify.current_actor_id() IS NULL THEN
    RAISE EXCEPTION 'USER_AVATAR_REMOVE_FORBIDDEN';
  END IF;

  SELECT u.role, u."avatarUrl", u."publicId"
  INTO v_role, v_avatar_url, v_public_id
  FROM cartlify.users AS u
  WHERE u.id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  IF v_role <> 'USER' AND NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'USER_AVATAR_REMOVE_FORBIDDEN';
  END IF;

  -- read under the lock: of two moderators at once the second finds no avatar and takes nothing
  IF v_avatar_url IS NULL AND v_public_id IS NULL THEN
    RETURN QUERY SELECT false, NULL::text, NULL::text;
    RETURN;
  END IF;

  -- prisma keeps dates as utc in columns without a time zone
  UPDATE cartlify.users AS u
  SET
    "avatarUrl" = NULL,
    "publicId" = NULL,
    "avatarRemovals" = u."avatarRemovals" + 1,
    "updatedAt" = now() AT TIME ZONE 'UTC'
  WHERE u.id = p_user_id;

  RETURN QUERY SELECT true, v_public_id, v_avatar_url;
END;
$$;

-- A review an admin or root deletes is a removal of its author: the count of the account goes one
-- up (users.reviewRemovals; past the limit of the shop settings the mail asks the author to delete
-- the account). An author who deletes an own review counts nothing, and neither does a review that
-- goes with its product (a delete by a foreign key, deeper than the statement). Runs as the owner,
-- the author's row is not the admin's to change (trg_users_update_columns).
CREATE OR REPLACE FUNCTION cartlify.reviews_after_delete () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF pg_trigger_depth() = 1
     AND cartlify.current_actor_id() IS NOT NULL
     AND cartlify.current_actor_role() IN ('ADMIN', 'ROOT') THEN
    UPDATE cartlify.users AS u
    SET "reviewRemovals" = u."reviewRemovals" + 1
    WHERE u.id = OLD."userId";
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_after_delete ON cartlify.reviews;

CREATE TRIGGER trg_reviews_after_delete
AFTER DELETE ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.reviews_after_delete ();

------------------------------------------------------------
-- AUTH AND USER TOKENS
------------------------------------------------------------

-- Issues a new email verification link for an unverified account and closes the open ones, so
-- only the newest link works. p_token is the hash of the link: the database never keeps the
-- link itself, so an earlier link cannot be mailed again. No row comes back when the email is
-- unknown or of a deleted account, the account is verified, or an input is empty or already
-- expired. System function:
-- runs as the owner, a guest cannot read users or write tokens. Callable only by a guest, a
-- user asks for a new link before the first login (VERIFY_RESEND_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.auth_resend_verify (
  p_email text,
  p_token text,
  p_expires_at timestamptz
) RETURNS TABLE (user_id int, token text, expires_at timestamptz) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_user_id int;
  v_is_verified boolean;
BEGIN
  IF cartlify.current_actor_role() IS DISTINCT FROM 'GUEST' THEN
    RAISE EXCEPTION 'VERIFY_RESEND_FORBIDDEN';
  END IF;

  -- clean the inputs; an input that cannot work returns no row
  p_email := lower(btrim(p_email));
  p_token := btrim(p_token);

  IF p_email IS NULL OR p_email = '' THEN RETURN; END IF;
  IF p_token IS NULL OR p_token = '' THEN RETURN; END IF;
  IF p_expires_at IS NULL OR p_expires_at <= now() THEN RETURN; END IF;

  SELECT u.id, u."isVerified"
    INTO v_user_id, v_is_verified
  FROM cartlify.users u
  WHERE u.email = p_email
    AND u."deletedAt" IS NULL
  LIMIT 1;

  IF v_user_id IS NULL OR v_is_verified IS TRUE THEN
    RETURN;
  END IF;

  -- only the newest link works: the open ones are closed
  UPDATE cartlify.user_tokens ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut."userId" = v_user_id
    AND ut.type = 'VERIFY_EMAIL'::cartlify."UserTokenType"
    AND ut."usedAt" IS NULL;

  INSERT INTO cartlify.user_tokens ("userId", type, token, "expiresAt", "usedAt")
  VALUES (v_user_id, 'VERIFY_EMAIL'::cartlify."UserTokenType", p_token, p_expires_at AT TIME ZONE 'UTC', NULL);

  user_id := v_user_id;
  token := p_token;
  expires_at := p_expires_at;
  RETURN NEXT;
END;
$$;

-- Consumes an email verification link and marks the account verified. Returns true when the
-- link was open and not expired, false for an empty, unknown, used or expired one. p_token is
-- the hash of the link, the same value the registration and the resend store. System function:
-- runs as the owner, a guest cannot read tokens or verify a user. Callable only by a guest, the
-- link is opened before the first login (VERIFY_EMAIL_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.auth_verify_email (p_token text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_user_id int;
BEGIN
  IF cartlify.current_actor_role() IS DISTINCT FROM 'GUEST' THEN
    RAISE EXCEPTION 'VERIFY_EMAIL_FORBIDDEN';
  END IF;

  p_token := btrim(p_token);
  IF p_token IS NULL OR p_token = '' THEN
    RETURN false;
  END IF;

  BEGIN

    SELECT ut."userId"
      INTO v_user_id
    FROM cartlify.user_tokens ut
    WHERE ut.token = p_token
      AND ut.type = 'VERIFY_EMAIL'::cartlify."UserTokenType"
      AND ut."usedAt" IS NULL
      AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
    LIMIT 1;

    IF v_user_id IS NULL THEN

      RETURN false;
    END IF;

    UPDATE cartlify.user_tokens
    SET "usedAt" = (now() AT TIME ZONE 'UTC')
    WHERE token = p_token
      AND type = 'VERIFY_EMAIL'::cartlify."UserTokenType"
      AND "usedAt" IS NULL;

    UPDATE cartlify.users
    SET "isVerified" = true,
        "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE id = v_user_id
      AND "isVerified" = false;

    RETURN true;

  EXCEPTION WHEN OTHERS THEN

    RAISE;
  END;
END;
$$;


-- Takes the link of a password reset (RESET_PASSWORD, its sha256): closes it once and confirms the
-- email of its account, as the link of a verification does, the link came to that mailbox. Gives
-- the account, null for a link that is not open (unknown, used, past its deadline) or of an account
-- with no password to reset (one that signs in with a provider, which may have taken it over since
-- the link was mailed, or a deleted one). The reset takes
-- it under the system context before it knows the account; anybody else gets
-- PASSWORD_RESET_FORBIDDEN.
-- No session opens for a blocked account (decision 17 of the check of the logic): a login of any kind,
-- the second step and the renewal of a session all write a REFRESH_TOKEN row, and the row of a
-- blocked account is refused (ACCOUNT_BLOCKED). Trigger function: runs as the owner, it reads the
-- account whatever the context.
CREATE OR REPLACE FUNCTION cartlify.user_tokens_block_sessions () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NEW.type = 'REFRESH_TOKEN'::cartlify."UserTokenType" AND EXISTS (
    SELECT 1 FROM cartlify.users AS u WHERE u.id = NEW."userId" AND u."blockedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'ACCOUNT_BLOCKED' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_tokens_block_sessions ON cartlify.user_tokens;

CREATE TRIGGER trg_user_tokens_block_sessions
BEFORE INSERT ON cartlify.user_tokens FOR EACH ROW
EXECUTE FUNCTION cartlify.user_tokens_block_sessions ();

-- The change of the email of an account (decision 16 of the check of the logic). The link sent to the
-- new address (EMAIL_CHANGE, its hash p_token) confirms it: the address waiting (pendingEmail) is the
-- email of the account, the one before it is kept for the link "this is not me" sent to it
-- (previousEmail, EMAIL_CHANGE_UNDO); an address another account took meanwhile, or one kept for
-- another person (email_held), is EMAIL_ALREADY_IN_USE. A blocked account changes nothing
-- (ACCOUNT_BLOCKED), and no change is taken while the link "this is not me" of the change before it
-- is open (EMAIL_CHANGE_UNDO_OPEN): a second change would close the way back of the first. Every
-- link mailed to the address before closes with the change (a reset of the password, a
-- verification, the links of a change), and the contact of the statements of return of the account
-- (closed ones too) follows the address. System only (EMAIL_CHANGE_FORBIDDEN). Returns the id of the account,
-- null for a link that is no open one.
CREATE OR REPLACE FUNCTION cartlify.auth_confirm_email_change (p_token text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_user_id int;
  v_pending text;
  v_old     text;
  v_blocked boolean;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'EMAIL_CHANGE_FORBIDDEN';
  END IF;

  UPDATE cartlify.user_tokens AS ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut.type = 'EMAIL_CHANGE'::cartlify."UserTokenType"
    AND ut."usedAt" IS NULL
    AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
    AND ut.token = p_token
  RETURNING ut."userId" INTO v_user_id;

  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT u."pendingEmail", u.email, u."blockedAt" IS NOT NULL INTO v_pending, v_old, v_blocked
  FROM cartlify.users AS u
  WHERE u.id = v_user_id AND u."deletedAt" IS NULL
  FOR UPDATE;

  IF v_pending IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_blocked THEN
    RAISE EXCEPTION 'ACCOUNT_BLOCKED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cartlify.user_tokens AS ut
    WHERE ut."userId" = v_user_id AND ut.type = 'EMAIL_CHANGE_UNDO'::cartlify."UserTokenType"
      AND ut."usedAt" IS NULL AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
  ) THEN
    RAISE EXCEPTION 'EMAIL_CHANGE_UNDO_OPEN';
  END IF;

  IF EXISTS (SELECT 1 FROM cartlify.users AS o WHERE o.email = v_pending AND o.id <> v_user_id)
     OR cartlify.email_held (v_pending, NULL, v_user_id) THEN
    RAISE EXCEPTION 'EMAIL_ALREADY_IN_USE';
  END IF;

  UPDATE cartlify.users AS u
  SET "previousEmail" = u.email,
      email = v_pending,
      "pendingEmail" = NULL,
      "updatedAt" = (now() AT TIME ZONE 'UTC')
  WHERE u.id = v_user_id;

  UPDATE cartlify.user_tokens AS ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut."userId" = v_user_id
    AND ut.type IN (
      'EMAIL_CHANGE'::cartlify."UserTokenType", 'EMAIL_CHANGE_UNDO'::cartlify."UserTokenType",
      'RESET_PASSWORD'::cartlify."UserTokenType", 'VERIFY_EMAIL'::cartlify."UserTokenType"
    )
    AND ut."usedAt" IS NULL;

  PERFORM cartlify.returns_follow_email (v_user_id, v_old, v_pending);

  RETURN v_user_id;
END;
$$;

-- The link "this is not me" sent to the address before a change (EMAIL_CHANGE_UNDO, its hash
-- p_token): the address before is the email of the account again; one another account took
-- meanwhile is EMAIL_ALREADY_IN_USE (while the link is open nothing takes it: email_held). A blocked
-- account changes nothing (ACCOUNT_BLOCKED). The links mailed to the address the account leaves
-- close, and the contact of its statements of return follows the address back. System only
-- (EMAIL_CHANGE_FORBIDDEN). Returns the id of the account, null for a link that is no open one.
CREATE OR REPLACE FUNCTION cartlify.auth_undo_email_change (p_token text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_user_id  int;
  v_previous text;
  v_left     text;
  v_blocked  boolean;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'EMAIL_CHANGE_FORBIDDEN';
  END IF;

  UPDATE cartlify.user_tokens AS ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut.type = 'EMAIL_CHANGE_UNDO'::cartlify."UserTokenType"
    AND ut."usedAt" IS NULL
    AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
    AND ut.token = p_token
  RETURNING ut."userId" INTO v_user_id;

  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT u."previousEmail", u.email, u."blockedAt" IS NOT NULL INTO v_previous, v_left, v_blocked
  FROM cartlify.users AS u
  WHERE u.id = v_user_id AND u."deletedAt" IS NULL
  FOR UPDATE;

  IF v_previous IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_blocked THEN
    RAISE EXCEPTION 'ACCOUNT_BLOCKED';
  END IF;

  IF EXISTS (SELECT 1 FROM cartlify.users AS o WHERE o.email = v_previous AND o.id <> v_user_id) THEN
    RAISE EXCEPTION 'EMAIL_ALREADY_IN_USE';
  END IF;

  UPDATE cartlify.users AS u
  SET email = v_previous,
      "previousEmail" = NULL,
      "pendingEmail" = NULL,
      "updatedAt" = (now() AT TIME ZONE 'UTC')
  WHERE u.id = v_user_id;

  UPDATE cartlify.user_tokens AS ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut."userId" = v_user_id
    AND ut.type IN (
      'EMAIL_CHANGE'::cartlify."UserTokenType", 'RESET_PASSWORD'::cartlify."UserTokenType",
      'VERIFY_EMAIL'::cartlify."UserTokenType"
    )
    AND ut."usedAt" IS NULL;

  PERFORM cartlify.returns_follow_email (v_user_id, v_left, v_previous);

  RETURN v_user_id;
END;
$$;

-- The contact of the statements of return of the orders of an account follows its email: the
-- statements that named the address the account leaves (p_old) name the new one (p_new), the closed
-- ones too (a statement opens again when the bank sends a refund back, and its mail asks the buyer
-- for the way to pay them). A contact an admin wrote for another address stays. The statement keeps
-- its time of the last change (the list sorts by it): the address that follows is no step of it, so
-- the return log has no line of it either. The orders of the account and the statements that follow
-- forget the mails that did not arrive at the address before (returns_before_update for the
-- statements). Internal step of the change of the email.
CREATE OR REPLACE FUNCTION cartlify.returns_follow_email (
  p_user_id integer,
  p_old text,
  p_new text
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.returns AS r
  SET "contactEmail" = p_new
  FROM cartlify.orders AS o
  WHERE o.id = r."orderId"
    AND o."userId" = p_user_id
    AND lower(r."contactEmail") = lower(p_old);

  -- a bounce of the address before, told late, is no news
  UPDATE cartlify.orders AS o
  SET "bouncedMails" = '[]'::jsonb,
    "mailsReached" = o."mailsReached"
      || jsonb_build_object('*', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  WHERE o."userId" = p_user_id;
END;
$$;

-- Whether an address is kept from a registration and from a change of an email though no account
-- has it now: the address before a change of another account while its link "this is not me" is
-- open (it must be able to come back), or the mailbox of a blocked account, deleted or not (the
-- keyed hash the server makes of it, p_hash, written by the block; none given: not asked): the account
-- that has the very address answers for itself (a registration or a login of it is its own refusal).
-- p_except is the account that asks (its own address before a change is no one else's). System only
-- (EMAIL_CHANGE_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.email_held (
  p_email text,
  p_hash text,
  p_except integer DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'EMAIL_CHANGE_FORBIDDEN';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM cartlify.users AS u
    WHERE u."previousEmail" = lower(btrim(p_email))
      AND u.id IS DISTINCT FROM p_except
      AND u."deletedAt" IS NULL
      AND EXISTS (
        SELECT 1 FROM cartlify.user_tokens AS ut
        WHERE ut."userId" = u.id AND ut.type = 'EMAIL_CHANGE_UNDO'::cartlify."UserTokenType"
          AND ut."usedAt" IS NULL AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
      )
  ) OR (
    p_hash IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM cartlify.users AS u
      WHERE u."blockedEmailHash" = p_hash AND u.email <> lower(btrim(p_email))
    )
  );
END;
$$;

-- The subscription to the newsletters follows a change of the email of its account (the address
-- before the step is p_old): what is in force on the old address - the subscription of the account,
-- and, on the change itself (p_back false), one of the form when the account proved the address -
-- ends there (the line unsubscribed, by the system), and the account is subscribed at its new address
-- in the language it had (the line subscribed; a subscription already in force there stays as it
-- is). The subscription of the account in force the change ends has the reason email_changed (the
-- line of its journal says unsubscribed); any other it ends, unsubscribed. The step back by the link
-- "this is not me" (p_back true) leaves the address of whoever made the change: a subscription of the
-- form there is not the account's. When the account has no subscription of its own to take back (the
-- change found one of the form on the new address in force already, so the account was not
-- subscribed there), the step back gives it again the one the change ended on the address it comes
-- back to, by its reason email_changed: never one paused by a complaint, nor one the person ended
-- after the change. One paused by a complaint only ends. The salt and the hashes are the ones the server derived for the new subscription, as for
-- newsletter_subscribe_account. System only (NEWSLETTER_FORBIDDEN). Returns whether a subscription
-- moved.
CREATE OR REPLACE FUNCTION cartlify.newsletter_follow_email_change (
  p_user_id integer,
  p_old text,
  p_manage_salt text,
  p_manage_hash text,
  p_unsubscribe_hash text,
  p_back boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_old      text := lower(btrim(p_old));
  v_verified boolean;
  v_row      record;
  v_move     boolean := false;
  v_locale   text;
  v_email    text;
  v_since    timestamp;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT u."isVerified", u.email INTO v_verified, v_email
  FROM cartlify.users AS u
  WHERE u.id = p_user_id AND u."deletedAt" IS NULL;

  IF NOT FOUND OR v_old IS NULL THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_old));

  FOR v_row IN
    SELECT s.id, s.status, s.locale, s."userId"
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s.status IN ('active', 'paused_complaint')
      AND (
        s."userId" = p_user_id
        OR (v_verified AND NOT COALESCE(p_back, false) AND s.email = v_old AND s."userId" IS NULL)
      )
    ORDER BY s.id
    FOR UPDATE
  LOOP
    PERFORM cartlify.newsletter_end_subscription (
      v_row.id,
      CASE
        WHEN NOT COALESCE(p_back, false) AND v_row.status = 'active' AND v_row."userId" = p_user_id
          THEN 'email_changed'
        ELSE 'unsubscribed'
      END,
      'unsubscribed', 'system', NULL, NULL
    );
    IF v_row.status = 'active' AND NOT v_move THEN
      v_move := true;
      v_locale := v_row.locale;
    END IF;
  END LOOP;

  -- the step back: the subscription of the account the change ended on the address it comes back to
  -- (in the step of the change: the moment its link was taken, the same moment of its transaction)
  IF COALESCE(p_back, false) AND NOT v_move THEN
    SELECT max(ut."usedAt") INTO v_since
    FROM cartlify.user_tokens AS ut
    WHERE ut."userId" = p_user_id AND ut.type = 'EMAIL_CHANGE'::cartlify."UserTokenType";

    SELECT s.locale INTO v_locale
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s."userId" = p_user_id AND s.email = v_email AND s.status = 'ended'
      AND s."endReason" = 'email_changed' AND s."endedAt" >= v_since
    ORDER BY s."endedAt" DESC, s.id DESC
    LIMIT 1;
    v_move := FOUND AND v_since IS NOT NULL;
  END IF;

  IF NOT v_move OR NOT v_verified THEN
    RETURN false;
  END IF;

  PERFORM cartlify.newsletter_subscribe_account (
    p_user_id, v_locale, p_manage_salt, p_manage_hash, p_unsubscribe_hash, 'profile', NULL, NULL
  );

  RETURN true;
END;
$$;

-- The addresses of a change of the email are kept only while their links are open: the address
-- before a change while its link "this is not me" is, the address waiting for its confirmation while
-- the link sent to it is (it may be the address of another person). After that no account keeps
-- them (personal data). Maintenance, for the periodic tasks (item 10 of the plan): the system runs
-- it (RETENTION_CLEANUP_FORBIDDEN). Returns how many accounts it emptied an address of.
CREATE OR REPLACE FUNCTION cartlify.cleanup_previous_emails () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM cartlify.retention_now();

  WITH open AS (
    SELECT u.id,
      EXISTS (
        SELECT 1 FROM cartlify.user_tokens AS ut
        WHERE ut."userId" = u.id AND ut.type = 'EMAIL_CHANGE_UNDO'::cartlify."UserTokenType"
          AND ut."usedAt" IS NULL AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
      ) AS undo,
      EXISTS (
        SELECT 1 FROM cartlify.user_tokens AS ut
        WHERE ut."userId" = u.id AND ut.type = 'EMAIL_CHANGE'::cartlify."UserTokenType"
          AND ut."usedAt" IS NULL AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
      ) AS change
    FROM cartlify.users AS u
    WHERE u."previousEmail" IS NOT NULL OR u."pendingEmail" IS NOT NULL
  )
  UPDATE cartlify.users AS u
  SET "previousEmail" = CASE WHEN o.undo THEN u."previousEmail" END,
      "pendingEmail" = CASE WHEN o.change THEN u."pendingEmail" END
  FROM open AS o
  WHERE o.id = u.id
    AND ((u."previousEmail" IS NOT NULL AND NOT o.undo) OR (u."pendingEmail" IS NOT NULL AND NOT o.change));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- The keyed hash of the address of a blocked account that was deleted is kept for the term of the
-- privacy policy (retentionBlockedEmailsDays, from the deletion): after it the address is free
-- again. Maintenance, for the periodic tasks (item 10 of the plan). Returns how many it emptied.
CREATE OR REPLACE FUNCTION cartlify.cleanup_blocked_emails () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionBlockedEmailsDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE cartlify.users AS u
  SET "blockedEmailHash" = NULL
  WHERE u."blockedEmailHash" IS NOT NULL
    AND u."deletedAt" IS NOT NULL
    AND u."deletedAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionBlockedEmailsDays', u."deletedAt", u."deletedAt", v_now);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.auth_take_reset_link (p_token text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_user_id int;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'PASSWORD_RESET_FORBIDDEN';
  END IF;

  UPDATE cartlify.user_tokens AS ut
  SET "usedAt" = (now() AT TIME ZONE 'UTC')
  WHERE ut.type = 'RESET_PASSWORD'::cartlify."UserTokenType"
    AND ut."usedAt" IS NULL
    AND ut."expiresAt" > (now() AT TIME ZONE 'UTC')
    AND ut.token = p_token
    AND EXISTS (
      SELECT 1
      FROM cartlify.users AS u
      WHERE u.id = ut."userId"
        AND u."deletedAt" IS NULL
    )
  RETURNING ut."userId" INTO v_user_id;

  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE cartlify.users
  SET "isVerified" = true,
      "updatedAt" = (now() AT TIME ZONE 'UTC')
  WHERE id = v_user_id
    AND "isVerified" = false
    AND "deletedAt" IS NULL;

  RETURN v_user_id;
END;
$$;

-- Keeps the email in lower case without spaces around it: the login and the password reset
-- look an account up in that form, and the unique email then holds one account per address. An
-- email that does not change is not touched, so older rows keep theirs.
CREATE OR REPLACE FUNCTION cartlify.users_before_write_email () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.email IS DISTINCT FROM OLD.email THEN
    NEW.email := lower(btrim(NEW.email));
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_before_write_email ON cartlify.users;

CREATE TRIGGER trg_users_before_write_email
BEFORE INSERT OR UPDATE OF email ON cartlify.users FOR EACH ROW
EXECUTE FUNCTION cartlify.users_before_write_email ();

------------------------------------------------------------
-- CATEGORIES
------------------------------------------------------------

-- Blocks a loop in the tree of categories (CATEGORY_PARENT_CYCLE). The tree goes one way, from
-- the top down: a category never goes inside its own branch (under itself or under one of its
-- subcategories), that would make a loop with no top. Changes of the tree wait for each other
-- (an advisory lock for the transaction), so two moves at the same time cannot make a loop
-- that neither of them makes alone. The walk up stops at a row it has seen, so a loop that
-- already exists cannot hold it forever.
CREATE OR REPLACE FUNCTION cartlify.categories_before_parent_change () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."parentId" IS NULL THEN
    RETURN NEW;
  END IF;

  -- a new row is not in the table yet, the walk up would not find it
  IF NEW."parentId" = NEW.id THEN
    RAISE EXCEPTION 'CATEGORY_PARENT_CYCLE';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.categories.tree'));

  IF EXISTS (
    WITH RECURSIVE up AS (
      SELECT c.id, c."parentId"
      FROM cartlify.categories AS c
      WHERE c.id = NEW."parentId"
      UNION
      SELECT c.id, c."parentId"
      FROM cartlify.categories AS c
      JOIN up ON c.id = up."parentId"
    )
    SELECT 1
    FROM up
    WHERE up.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'CATEGORY_PARENT_CYCLE';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_categories_before_parent_change ON cartlify.categories;

CREATE TRIGGER trg_categories_before_parent_change
BEFORE INSERT OR UPDATE OF "parentId" ON cartlify.categories FOR EACH ROW
EXECUTE FUNCTION cartlify.categories_before_parent_change ();

------------------------------------------------------------
-- PRODUCTS
------------------------------------------------------------

-- Gives the price a product sells at now: the sale price while the end of the sale is ahead,
-- the price otherwise. A sale that is over keeps its fields until the next sale writes over
-- them or the price goes down to them (product_variants_before_price_change), but it is no price any
-- more. The order items, the price check of confirm_order and the catalog (sort, filters) take
-- this price. Prisma keeps dates as utc in columns without a time zone, so the end is compared
-- in utc.
CREATE OR REPLACE FUNCTION cartlify.product_current_price (
  p_price numeric,
  p_sale_price numeric,
  p_sale_ends_at timestamp
) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_sale_price IS NOT NULL AND p_sale_ends_at > (now() AT TIME ZONE 'UTC') THEN p_sale_price
    ELSE p_price
  END
$$;

-- Recalculates the average rating and the number of reviews with a comment of a product.
-- Internal: only the trigger of the reviews calls it, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.recalc_product_rating (p_product_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_avg   numeric(3, 2);
  v_count integer;
BEGIN
  SELECT
    COALESCE((AVG(r.rating) FILTER (WHERE r."rating" IS NOT NULL))::numeric(3, 2), 0),
    (COUNT(*) FILTER (WHERE r."comment" IS NOT NULL AND btrim(r."comment") <> ''))::integer
  INTO v_avg, v_count
  FROM cartlify.reviews AS r
  WHERE r."productId" = p_product_id;

  UPDATE cartlify.products AS p
  SET
    "avgRating"    = v_avg,
    "reviewsCount" = v_count
  WHERE p.id = p_product_id;
END;
$$;

-- Stock and batches. The stock of a variant is what its batches have left; every step that
-- changes one changes the other in the same transaction: a batch taken in, a sale, a write-off,
-- a cancel. Only the functions below change them, the batches and the stock are closed for plain
-- changes (db/03). Costs go into the admin log as text without a trailing zero (trim_scale:
-- 1.50 becomes 1.5).

-- Gives the day of the shop: the server sets it with the context of every transaction
-- (cartlify.shop_today, yyyy-mm-dd, by the time zone of the shop), without it the day is the
-- utc day. It tells which batches are over; it gives no right to anybody, the policies never
-- read it.
CREATE OR REPLACE FUNCTION cartlify.shop_today () RETURNS date LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(
    NULLIF(current_setting('cartlify.shop_today', true), '')::date,
    (now() AT TIME ZONE 'UTC')::date
  );
$$;

-- The names of variants and the values that tell them apart: the one rule of the name. A name is
-- the name of the product, then a dash, then the labels of the characteristics that DIFFER between
-- the variants of the product (a book with one variant has the plain name of the product). The
-- variants compared are the visible ones (for sale and showing a picture); a variant that is not
-- visible itself is compared with the live ones (not taken out of sale) and with itself, so an admin
-- reads a name for it as well. A characteristic differs when the variants compared do not all hold
-- the same value of it (a variant that holds none counts as another value). The labels come main
-- characteristics first, then by the place of the group and of the characteristic in the directory:
-- a text as it is, a number without trailing zeros and with its unit ("256 GB"), a choice by the
-- name of its value (several: the names joined with a comma in the order of the values), a yes by the
-- name of the characteristic and a no not at all (a variant that does not have it is told apart by
-- the others having it). The name is of several languages, { "<language>": name }: each language of
-- the texts of the characteristics shown and the language of the shop, a part with no text in a
-- language taken in the language of the shop (cartlify.text_in); a variant with nothing to tell it
-- apart is the name of the product in the language of the shop ("und" before root sets one).
-- "values" is the same list as json, [{attributeId, name, value}]: the name the texts of the
-- characteristic, the value the texts of a text or of the values of a list, the number with its unit,
-- or true/false. Order items keep the name (order_items_before_ins_upd and confirm_order), the card
-- shows the same one: the application reads names only here. Runs with the rights of the caller:
-- all the tables it reads are read by everybody.
CREATE OR REPLACE FUNCTION cartlify.variant_names (p_variant_ids integer[]) RETURNS TABLE (variant_id integer, name jsonb, "values" jsonb) LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  WITH shop AS (
    SELECT cartlify.shop_setting_now('shopLocale') #>> '{}' AS locale
  ),
  asked AS (
    SELECT v.id, v."productId" AS product_id, p.name AS product_name,
           (v."deletedAt" IS NULL AND EXISTS (
             SELECT 1 FROM cartlify.variant_images AS i WHERE i."variantId" = v.id
           )) AS visible
    FROM cartlify.product_variants AS v
    JOIN cartlify.products AS p ON p.id = v."productId"
    WHERE v.id = ANY (p_variant_ids)
  ),
  siblings AS (
    SELECT s.id, s."productId" AS product_id, (s."deletedAt" IS NULL) AS live,
           (s."deletedAt" IS NULL AND EXISTS (
             SELECT 1 FROM cartlify.variant_images AS i WHERE i."variantId" = s.id
           )) AS visible
    FROM cartlify.product_variants AS s
    WHERE s."productId" IN (SELECT product_id FROM asked)
  ),
  compared AS (
    SELECT a.id AS variant_id, s.id AS member_id
    FROM asked AS a
    JOIN siblings AS s ON s.product_id = a.product_id
    WHERE s.id = a.id OR CASE WHEN a.visible THEN s.visible ELSE s.live END
  ),
  sizes AS (
    SELECT c.variant_id, count(*) AS n FROM compared AS c GROUP BY c.variant_id
  ),
  held AS (
    SELECT x."variantId" AS variant_id, x."attributeId" AS attribute_id,
           string_agg(
             CASE
               WHEN x."textValue" IS NOT NULL
                 THEN 't' || COALESCE(cartlify.text_in(x."textValue", sh.locale, sh.locale), '')
               WHEN x."numberValue" IS NOT NULL THEN 'n' || trim_scale(x."numberValue")::text
               WHEN x."boolValue" IS NOT NULL THEN 'b' || x."boolValue"::text
               ELSE 'o' || x."optionId"::text
             END,
             ',' ORDER BY x."optionId"
           ) AS signature
    FROM cartlify.variant_attribute_values AS x
    CROSS JOIN shop AS sh
    WHERE x."variantId" IN (SELECT id FROM siblings)
    GROUP BY x."variantId", x."attributeId"
  ),
  differing AS (
    SELECT c.variant_id, h.attribute_id
    FROM compared AS c
    JOIN held AS h ON h.variant_id = c.member_id
    JOIN sizes AS z ON z.variant_id = c.variant_id
    GROUP BY c.variant_id, h.attribute_id, z.n
    HAVING count(DISTINCT h.signature) > 1 OR count(*) < z.n
  ),
  shown AS (
    SELECT d.variant_id, a.id AS attribute_id, a.name AS attribute_name, a.type,
           a."isMain" AS is_main, g.position AS group_position, a.position AS attribute_position,
           own.text_value, own.number_label, own.bool_value, own.option_names
    FROM differing AS d
    JOIN cartlify.attributes AS a ON a.id = d.attribute_id
    JOIN cartlify.attribute_groups AS g ON g.id = a."groupId"
    CROSS JOIN LATERAL (
      SELECT count(*) AS n,
             (array_agg(x."textValue") FILTER (WHERE x."textValue" IS NOT NULL))[1] AS text_value,
             trim_scale(max(x."numberValue"))::text || COALESCE(' ' || a.unit, '') AS number_label,
             bool_or(x."boolValue") AS bool_value,
             jsonb_agg(o.name ORDER BY o.position, o.id) FILTER (WHERE o.id IS NOT NULL) AS option_names
      FROM cartlify.variant_attribute_values AS x
      LEFT JOIN cartlify.attribute_options AS o ON o.id = x."optionId"
      WHERE x."variantId" = d.variant_id AND x."attributeId" = d.attribute_id
    ) AS own
    WHERE own.n > 0
  ),
  langs AS (
    SELECT s.variant_id, k.key AS locale
    FROM shown AS s
    CROSS JOIN LATERAL (
      SELECT jsonb_object_keys(s.attribute_name) AS key
      UNION
      SELECT jsonb_object_keys(s.text_value) WHERE s.text_value IS NOT NULL
      UNION
      SELECT jsonb_object_keys(e.value) FROM jsonb_array_elements(COALESCE(s.option_names, '[]'::jsonb)) AS e
    ) AS k
    UNION
    SELECT a.id, sh.locale FROM asked AS a CROSS JOIN shop AS sh WHERE sh.locale IS NOT NULL
  ),
  part AS (
    SELECT s.variant_id, l.locale, s.attribute_id, s.is_main, s.group_position, s.attribute_position,
           CASE s.type
             WHEN 'text' THEN cartlify.text_in(s.text_value, l.locale, sh.locale)
             WHEN 'number' THEN s.number_label
             WHEN 'boolean' THEN
               CASE WHEN s.bool_value THEN cartlify.text_in(s.attribute_name, l.locale, sh.locale) END
             ELSE (
               SELECT string_agg(cartlify.text_in(e.value, l.locale, sh.locale), ', ' ORDER BY e.ord)
               FROM jsonb_array_elements(s.option_names) WITH ORDINALITY AS e(value, ord)
             )
           END AS label
    FROM shown AS s
    JOIN langs AS l ON l.variant_id = s.variant_id
    CROSS JOIN shop AS sh
  ),
  named AS (
    SELECT p.variant_id, p.locale,
           string_agg(
             p.label, ', ' ORDER BY p.is_main DESC, p.group_position, p.attribute_position, p.attribute_id
           ) FILTER (WHERE p.label IS NOT NULL) AS labels
    FROM part AS p
    GROUP BY p.variant_id, p.locale
  ),
  names AS (
    SELECT a.id, jsonb_object_agg(n.locale, a.product_name || COALESCE(' ' || chr(8212) || ' ' || n.labels, '')) AS name
    FROM asked AS a
    JOIN named AS n ON n.variant_id = a.id
    GROUP BY a.id
  ),
  folded AS (
    SELECT s.variant_id,
           jsonb_agg(
             jsonb_build_object(
               'attributeId', s.attribute_id,
               'name', s.attribute_name,
               'value', CASE s.type
                 WHEN 'text' THEN s.text_value
                 WHEN 'number' THEN to_jsonb(s.number_label)
                 WHEN 'boolean' THEN to_jsonb(s.bool_value)
                 ELSE (
                   SELECT jsonb_object_agg(p.locale, p.label)
                   FROM part AS p
                   WHERE p.variant_id = s.variant_id AND p.attribute_id = s.attribute_id
                 )
               END
             )
             ORDER BY s.is_main DESC, s.group_position, s.attribute_position, s.attribute_id
           ) AS values_json
    FROM shown AS s
    GROUP BY s.variant_id
  )
  SELECT a.id,
         COALESCE(nm.name, jsonb_build_object(COALESCE(sh.locale, 'und'), a.product_name)),
         COALESCE(f.values_json, '[]'::jsonb)
  FROM asked AS a
  CROSS JOIN shop AS sh
  LEFT JOIN names AS nm ON nm.id = a.id
  LEFT JOIN folded AS f ON f.variant_id = a.id;
$$;

-- The name of one variant: the same rule as variant_names (its single implementation).
CREATE OR REPLACE FUNCTION cartlify.variant_display_name (p_variant_id integer) RETURNS jsonb LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT n.name FROM cartlify.variant_names(ARRAY[p_variant_id]) AS n;
$$;

-- Counts the units of a variant that sit in batches whose last good day is over. They are not
-- sold, so they are no free units; an admin writes them off. Runs as the owner: a buyer sees
-- no batch.
CREATE OR REPLACE FUNCTION cartlify.variant_expired_units (p_variant_id integer) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM(b.remaining), 0)::integer
  FROM cartlify.product_batches AS b
  WHERE b."variantId" = p_variant_id
    AND b.remaining > 0
    AND b."expiresAt" < cartlify.shop_today();
$$;

-- Counts the units of every product sold in a period: the orders paid in [p_from, p_to) that were
-- not cancelled. It holds no data of a person, only a product and a number. Runs as the owner: a
-- buyer reads no order but the own ones, and the catalog sorts its products by it.
CREATE OR REPLACE FUNCTION cartlify.units_sold_in_period (p_from timestamp, p_to timestamp) RETURNS TABLE (product_id integer, units bigint) LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT i."productId", SUM(i.quantity)::bigint
  FROM cartlify.order_items AS i
  JOIN cartlify.orders AS o ON o.id = i."orderId"
  WHERE o."paidAt" >= p_from
    AND o."paidAt" < p_to
    AND o.status IN ('paid', 'shipped', 'delivered')
  GROUP BY i."productId";
$$;

-- Takes units out of the batches of a variant: first the batch that ends first, then the ones
-- without an end, the oldest first. Returns what each batch gave and its cost of a unit. A sale
-- skips the batches that are over (p_skip_expired), a write-off takes them first. Raises
-- STOCK_QTY_INVALID for a quantity below 1 and VARIANT_BATCHES_SHORT when the batches hold
-- less than asked. Internal step: runs with the caller rights, only the system functions
-- reach the batches (db/03); the app has no execute right (db/01). The caller holds the lock of
-- the variant row.
CREATE OR REPLACE FUNCTION cartlify.take_from_batches (
  p_variant_id integer,
  p_qty integer,
  p_skip_expired boolean
) RETURNS TABLE (
  taken_batch_id integer,
  taken_quantity integer,
  taken_unit_cost numeric
) LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_left integer := p_qty;
  v_take integer;
  v_today date := cartlify.shop_today();

  r record;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'STOCK_QTY_INVALID';
  END IF;

  FOR r IN
    SELECT b.id, b.remaining, b."unitCost"
    FROM cartlify.product_batches AS b
    WHERE b."variantId" = p_variant_id
      AND b.remaining > 0
      AND (NOT p_skip_expired OR b."expiresAt" IS NULL OR b."expiresAt" >= v_today)
    ORDER BY b."expiresAt" ASC NULLS LAST, b."createdAt" ASC, b.id ASC
    FOR UPDATE
  LOOP
    EXIT WHEN v_left = 0;

    v_take := LEAST(v_left, r.remaining);

    UPDATE cartlify.product_batches AS b
    SET remaining = b.remaining - v_take
    WHERE b.id = r.id;

    taken_batch_id := r.id;
    taken_quantity := v_take;
    taken_unit_cost := r."unitCost";
    RETURN NEXT;

    v_left := v_left - v_take;
  END LOOP;

  -- the stock is the sum of the batches: less in them than the stock says is a broken state
  IF v_left > 0 THEN
    RAISE EXCEPTION 'VARIANT_BATCHES_SHORT';
  END IF;
END;
$$;

-- Writes a line of the stock log: the change of the stock of a variant and what made it
-- (p_event, see src/config/journalEvents.ts), with the stock after it and the operation the change
-- belongs to (a delivery, a write-off or an order; at most one of the three). The lines of a
-- statement of return (stock.return, stock.return_write_off) also name its row (p_return_item_id). p_meta is an array of
-- {field, old, new} objects (STOCK_LOG_CHANGES_NOT_ARRAY): the batches with their costs, the reason
-- of a write-off, the supplier, the invoice and the note of a delivery. Raises VARIANT_NOT_FOUND.
-- The actor is the one of the context; the system (the admin context without a user id, such as
-- the payment webhook) has none, and neither has its role. The time is utc without a zone, as the
-- other dates the database writes (orders.paidAt); the address and the browser of the request come
-- from the context of the transaction (empty without a request). Internal step: runs with the
-- caller rights, and the policy of the log (stock_log_insert_owner, db/03) lets only the system
-- functions that run as the owner write; the app has no execute right (db/01). Each function that
-- changes the stock calls it in the same transaction, a variant at a time.
CREATE OR REPLACE FUNCTION cartlify.log_stock_change (
  p_variant_id integer,
  p_event text,
  p_quantity_change integer,
  p_stock_after integer,
  p_meta jsonb,
  p_delivery_id uuid,
  p_write_off_id uuid,
  p_order_id integer,
  p_return_item_id integer DEFAULT NULL
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
  v_actor_id   integer := cartlify.current_actor_id();
BEGIN
  IF p_meta IS NOT NULL AND jsonb_typeof(p_meta) <> 'array' THEN
    RAISE EXCEPTION 'STOCK_LOG_CHANGES_NOT_ARRAY'
      USING HINT = 'expected an array of {field, old, new} objects';
  END IF;

  SELECT v."productId"
  INTO v_product_id
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  INSERT INTO cartlify.stock_log (
    "actorId",
    "actorRole",
    "productId",
    "variantId",
    event,
    "quantityChange",
    "stockAfter",
    meta,
    "deliveryId",
    "writeOffId",
    "orderId",
    "returnItemId",
    ip,
    "userAgent",
    "createdAt"
  )
  VALUES (
    v_actor_id,
    CASE WHEN v_actor_id IS NULL THEN NULL ELSE cartlify.current_actor_role() END,
    v_product_id,
    p_variant_id,
    p_event,
    p_quantity_change,
    p_stock_after,
    p_meta,
    p_delivery_id,
    p_write_off_id,
    p_order_id,
    p_return_item_id,
    nullif(current_setting('cartlify.request_ip', true), ''),
    nullif(current_setting('cartlify.request_user_agent', true), ''),
    now() AT TIME ZONE 'UTC'
  );
END;
$$;

-- Takes in a batch of a variant and returns its id: the stock grows by it, and the stock log
-- keeps a line (stock.delivery) with the delivery it came with, the batch with its cost, the
-- supplier, the invoice and the note. The line of the admin log, one for the whole delivery, is
-- the server's. System function: runs as the owner, the batches and the stock are closed for plain
-- changes (db/03). Callable only by a signed-in admin or root, the line of the log is in their
-- name (STOCK_RECEIVE_FORBIDDEN). A variant that is deleted takes in nothing (VARIANT_NOT_FOUND).
CREATE OR REPLACE FUNCTION cartlify.receive_variant_batch (
  p_delivery_id uuid,
  p_variant_id integer,
  p_source cartlify."StockSource",
  p_quantity integer,
  p_unit_cost numeric,
  p_expires_at date,
  p_supplier_batch_number text,
  p_supplier text,
  p_document text,
  p_note text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_id integer := cartlify.current_actor_id();
  v_number   text := NULLIF(btrim(p_supplier_batch_number), '');
  v_supplier text := NULLIF(btrim(p_supplier), '');
  v_document text := NULLIF(btrim(p_document), '');
  v_note     text := NULLIF(btrim(p_note), '');
  v_stock    integer;
  v_product_id integer;
  v_batch_id integer;
BEGIN
  IF v_actor_id IS NULL OR NOT cartlify.is_admin() THEN
    RAISE EXCEPTION 'STOCK_RECEIVE_FORBIDDEN';
  END IF;

  IF p_delivery_id IS NULL OR p_source IS NULL THEN
    RAISE EXCEPTION 'DELIVERY_INVALID';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'BATCH_QUANTITY_INVALID';
  END IF;

  -- a cost in cents, of the currency of the shop; a gift or a sample costs 0
  IF p_unit_cost IS NULL OR p_unit_cost < 0 OR p_unit_cost <> round(p_unit_cost, cartlify.money_digits()) THEN
    RAISE EXCEPTION 'BATCH_UNIT_COST_INVALID';
  END IF;

  -- the last good day is today or later, by the calendar of the shop
  IF p_expires_at IS NOT NULL AND p_expires_at < cartlify.shop_today() THEN
    RAISE EXCEPTION 'BATCH_EXPIRES_AT_INVALID';
  END IF;

  IF char_length(v_supplier) > 200
     OR char_length(v_document) > 100
     OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'STOCK_TEXT_TOO_LONG';
  END IF;

  -- lock variant row
  SELECT v."stock", v."productId"
  INTO v_stock, v_product_id
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id
    AND v."deletedAt" IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  INSERT INTO cartlify.product_batches (
    "productId",
    "variantId",
    "deliveryId",
    source,
    "supplierBatchNumber",
    "unitCost",
    quantity,
    remaining,
    "expiresAt"
  )
  VALUES (
    v_product_id,
    p_variant_id,
    p_delivery_id,
    p_source,
    v_number,
    p_unit_cost,
    p_quantity,
    p_quantity,
    p_expires_at
  )
  RETURNING id INTO v_batch_id;

  UPDATE cartlify.product_variants AS v
  SET "stock" = v_stock + p_quantity
  WHERE v.id = p_variant_id;

  PERFORM cartlify.log_stock_change(
    p_variant_id,
    'stock.delivery',
    p_quantity,
    v_stock + p_quantity,
    jsonb_build_array(
      jsonb_build_object(
        'field', 'batches',
        'old', NULL,
        'new', jsonb_build_array(
          jsonb_build_object(
            'batchId', v_batch_id,
            'quantity', p_quantity,
            'unitCost', trim_scale(p_unit_cost)::text
          )
        )
      ),
      jsonb_build_object('field', 'source', 'old', NULL, 'new', p_source)
    )
    || CASE WHEN v_supplier IS NULL THEN '[]'::jsonb
         ELSE jsonb_build_array(jsonb_build_object('field', 'supplier', 'old', NULL, 'new', v_supplier))
       END
    || CASE WHEN v_document IS NULL THEN '[]'::jsonb
         ELSE jsonb_build_array(jsonb_build_object('field', 'document', 'old', NULL, 'new', v_document))
       END
    || CASE WHEN v_note IS NULL THEN '[]'::jsonb
         ELSE jsonb_build_array(jsonb_build_object('field', 'note', 'old', NULL, 'new', v_note))
       END,
    p_delivery_id,
    NULL,
    NULL
  );

  RETURN v_batch_id;
END;
$$;

-- Corrects a batch written wrong at its delivery, for root only (STOCK_BATCH_FORBIDDEN): the cost of
-- a unit (p_unit_cost, null keeps it; BATCH_UNIT_COST_INVALID as at the delivery) and the last good
-- day (p_set_expires true sets p_expires_at, null for none: the real day, past or not), with the
-- reason (STOCK_BATCH_NOTE_REQUIRED, STOCK_TEXT_TOO_LONG above 500). The cost changes only while no
-- unit of the batch left it (STOCK_BATCH_COST_LOCKED: a unit sold, written off or held by a paid order
-- went at the old cost, and a period that is over keeps it); a correction that changes nothing is
-- refused (STOCK_BATCH_CORRECTION_EMPTY). The stock log keeps a line stock.batch_correct with no units:
-- a new cost moves the value of the units in the period of the correction (the batches: the units at
-- the new cost in, the same units at the old cost out), the old and the new values and the reason
-- beside. STOCK_BATCH_NOT_FOUND for no such batch. Returns the id of that line (the line of the admin
-- log names it). System function: runs as the owner.
CREATE OR REPLACE FUNCTION cartlify.correct_product_batch (
  p_batch_id integer,
  p_unit_cost numeric,
  p_set_expires boolean,
  p_expires_at date,
  p_note text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_batch    record;
  v_stock    integer;
  v_cost     boolean;
  v_expires  boolean;
  v_note     text := NULLIF(btrim(p_note), '');
  v_meta     jsonb := '[]'::jsonb;
BEGIN
  IF NOT cartlify.is_root () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'STOCK_BATCH_FORBIDDEN';
  END IF;
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'STOCK_BATCH_NOTE_REQUIRED';
  END IF;
  IF char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'STOCK_TEXT_TOO_LONG';
  END IF;
  IF p_unit_cost IS NOT NULL
     AND (p_unit_cost < 0 OR p_unit_cost > 99999999.99 OR p_unit_cost <> round(p_unit_cost, cartlify.money_digits())) THEN
    RAISE EXCEPTION 'BATCH_UNIT_COST_INVALID';
  END IF;

  -- the variant first, as every step of the stock locks it
  SELECT v.stock INTO v_stock
  FROM cartlify.product_variants AS v
  WHERE v.id = (SELECT b."variantId" FROM cartlify.product_batches AS b WHERE b.id = p_batch_id)
  FOR UPDATE;

  SELECT b.* INTO v_batch FROM cartlify.product_batches AS b WHERE b.id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'STOCK_BATCH_NOT_FOUND';
  END IF;

  v_cost := p_unit_cost IS NOT NULL AND p_unit_cost <> v_batch."unitCost";
  v_expires := COALESCE(p_set_expires, false) AND p_expires_at IS DISTINCT FROM v_batch."expiresAt";

  IF NOT v_cost AND NOT v_expires THEN
    RAISE EXCEPTION 'STOCK_BATCH_CORRECTION_EMPTY';
  END IF;
  IF v_cost AND (
    v_batch.remaining <> v_batch.quantity
    OR EXISTS (SELECT 1 FROM cartlify.order_batch_allocations AS a WHERE a."batchId" = p_batch_id)
  ) THEN
    RAISE EXCEPTION 'STOCK_BATCH_COST_LOCKED';
  END IF;

  UPDATE cartlify.product_batches AS b
  SET "unitCost" = CASE WHEN v_cost THEN p_unit_cost ELSE b."unitCost" END,
      "expiresAt" = CASE WHEN v_expires THEN p_expires_at ELSE b."expiresAt" END
  WHERE b.id = p_batch_id;

  IF v_cost THEN
    v_meta := v_meta || jsonb_build_array(
      jsonb_build_object(
        'field', 'batches',
        'old', NULL,
        'new', jsonb_build_array(
          jsonb_build_object('batchId', p_batch_id, 'quantity', v_batch.quantity, 'unitCost', trim_scale(p_unit_cost)::text),
          jsonb_build_object('batchId', p_batch_id, 'quantity', -v_batch.quantity, 'unitCost', trim_scale(v_batch."unitCost")::text)
        )
      ),
      jsonb_build_object('field', 'unitCost', 'old', trim_scale(v_batch."unitCost")::text, 'new', trim_scale(p_unit_cost)::text)
    );
  END IF;
  IF v_expires THEN
    v_meta := v_meta || jsonb_build_array(
      jsonb_build_object('field', 'expiresAt', 'old', v_batch."expiresAt", 'new', p_expires_at)
    );
  END IF;
  v_meta := v_meta || jsonb_build_array(
    jsonb_build_object('field', 'batchId', 'old', NULL, 'new', p_batch_id),
    jsonb_build_object('field', 'note', 'old', NULL, 'new', v_note)
  );

  PERFORM cartlify.log_stock_change (
    v_batch."variantId", 'stock.batch_correct', 0, v_stock, v_meta, NULL, NULL, NULL
  );

  -- the line just written: the last id this session took of the log
  RETURN currval(pg_get_serial_sequence('cartlify.stock_log', 'id'));
END;
$$;

-- Writes off free units of a variant: from the batch an admin names, or from the batches in the
-- order a sale takes them (the one that ends first, then the oldest). The stock log keeps a line
-- (stock.write_off) with the reason, the batches and their costs; the batches also come back as
-- the result. The line of the admin log, one for the whole write-off, is the server's. The units that waiting orders hold are never written off
-- (INSUFFICIENT_AVAILABLE_STOCK). A variant that is deleted keeps its units until they
-- are written off, so it can be written off too. System function: runs as the owner; callable
-- only by a signed-in admin or root (STOCK_WRITE_OFF_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.write_off_variant_stock (
  p_write_off_id uuid,
  p_variant_id integer,
  p_batch_id integer,
  p_quantity integer,
  p_reason text,
  p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_id  integer := cartlify.current_actor_id();
  v_note      text := NULLIF(btrim(p_note), '');
  v_stock     integer;
  v_reserved  integer;
  v_remaining integer;
  v_cost      numeric;
  v_expires   date;
  v_taken     jsonb;
BEGIN
  IF v_actor_id IS NULL OR NOT cartlify.is_admin() THEN
    RAISE EXCEPTION 'STOCK_WRITE_OFF_FORBIDDEN';
  END IF;

  IF p_write_off_id IS NULL THEN
    RAISE EXCEPTION 'WRITE_OFF_INVALID';
  END IF;

  -- shortage: what an inventory did not find; returned_to_supplier: goods sent back
  IF p_reason IS NULL
     OR p_reason NOT IN ('damaged', 'defective', 'expired', 'shortage', 'returned_to_supplier', 'other') THEN
    RAISE EXCEPTION 'WRITE_OFF_REASON_INVALID';
  END IF;

  IF p_reason = 'other' AND v_note IS NULL THEN
    RAISE EXCEPTION 'WRITE_OFF_NOTE_REQUIRED';
  END IF;

  IF char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'STOCK_TEXT_TOO_LONG';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'WRITE_OFF_QUANTITY_INVALID';
  END IF;

  -- lock variant row
  SELECT v."stock", v."reservedStock"
  INTO v_stock, v_reserved
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  IF v_stock - v_reserved < p_quantity THEN
    RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_STOCK';
  END IF;

  IF p_batch_id IS NOT NULL THEN
    SELECT b.remaining, b."unitCost", b."expiresAt"
    INTO v_remaining, v_cost, v_expires
    FROM cartlify.product_batches AS b
    WHERE b.id = p_batch_id
      AND b."variantId" = p_variant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'BATCH_NOT_FOUND';
    END IF;

    IF v_remaining < p_quantity THEN
      RAISE EXCEPTION 'BATCH_INSUFFICIENT';
    END IF;

    -- The reserve of the waiting orders is made of good units. A good batch named here may give
    -- only the good units that no order holds. A batch that is over, and units taken without a
    -- named batch (the ones that are over go first), cannot cut into the reserve.
    IF (v_expires IS NULL OR v_expires >= cartlify.shop_today())
       AND v_stock - cartlify.variant_expired_units(p_variant_id) - v_reserved < p_quantity THEN
      RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_STOCK';
    END IF;

    UPDATE cartlify.product_batches AS b
    SET remaining = b.remaining - p_quantity
    WHERE b.id = p_batch_id;

    v_taken := jsonb_build_array(
      jsonb_build_object(
        'batchId', p_batch_id,
        'quantity', p_quantity,
        'unitCost', trim_scale(v_cost)::text
      )
    );
  ELSE
    SELECT jsonb_agg(
             jsonb_build_object(
               'batchId', t.taken_batch_id,
               'quantity', t.taken_quantity,
               'unitCost', trim_scale(t.taken_unit_cost)::text
             )
             ORDER BY t.n
           )
    INTO v_taken
    FROM cartlify.take_from_batches(p_variant_id, p_quantity, false)
      WITH ORDINALITY AS t(taken_batch_id, taken_quantity, taken_unit_cost, n);
  END IF;

  UPDATE cartlify.product_variants AS v
  SET "stock" = v_stock - p_quantity
  WHERE v.id = p_variant_id;

  PERFORM cartlify.log_stock_change(
    p_variant_id,
    'stock.write_off',
    -p_quantity,
    v_stock - p_quantity,
    jsonb_build_array(
      jsonb_build_object('field', 'reason', 'old', NULL, 'new', p_reason),
      jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_taken)
    )
    || CASE WHEN v_note IS NULL THEN '[]'::jsonb
         ELSE jsonb_build_array(jsonb_build_object('field', 'note', 'old', NULL, 'new', v_note))
       END,
    NULL,
    p_write_off_id,
    NULL
  );

  RETURN v_taken;
END;
$$;

-- Marks a delivery or a write-off by its id (deliveryId, writeOffId: the one the client gave in the
-- body, or the one the server made), so that a repeat of the request (an answer lost on the way) or
-- an id copied from an earlier answer takes in or writes off nothing.
-- Returns true for the first mark of the id and false for a repeat; two requests of the same id
-- at once wait for each other on the primary key, the second gets false once the first commits
-- (and true when the first rolled back). The mark is written in the transaction of the delivery
-- or the write-off, so a step that fails leaves no mark. Callable only by a signed-in admin or
-- root (STOCK_MARK_FORBIDDEN); an unknown kind or no id is STOCK_MARK_INVALID.
CREATE OR REPLACE FUNCTION cartlify.mark_stock_request (p_kind text, p_id uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_id integer := cartlify.current_actor_id();
BEGIN
  IF v_actor_id IS NULL OR NOT cartlify.is_admin() THEN
    RAISE EXCEPTION 'STOCK_MARK_FORBIDDEN';
  END IF;

  IF p_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('delivery', 'write_off') THEN
    RAISE EXCEPTION 'STOCK_MARK_INVALID';
  END IF;

  INSERT INTO cartlify.stock_marks (kind, id)
  VALUES (p_kind, p_id)
  ON CONFLICT (kind, id) DO NOTHING;

  RETURN FOUND;
END;
$$;

-- Checks that the stock of a variant equals what its batches have left. It runs at the end of
-- the transaction (the triggers below are deferred), because a step changes the stock and the
-- batches one after the other. Raises VARIANT_STOCK_BATCHES_MISMATCH (check_violation). A
-- variant with stock and no batches (a copy of prod restored to dev, a reseed) fails at the
-- next change of its stock. A variant removed for good in the same transaction has nothing to
-- check. Runs as the owner: it reads the batches.
CREATE OR REPLACE FUNCTION cartlify.check_variant_stock_batches () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_variant_id integer;
  v_stock      integer;
BEGIN
  IF TG_TABLE_NAME = 'product_variants' THEN
    v_variant_id := NEW.id;
  ELSE
    v_variant_id := NEW."variantId";
  END IF;

  SELECT v."stock"
  INTO v_stock
  FROM cartlify.product_variants AS v
  WHERE v.id = v_variant_id;

  -- a variant removed for good in the same transaction takes its batches with it
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_stock <> (
    SELECT COALESCE(SUM(b.remaining), 0)
    FROM cartlify.product_batches AS b
    WHERE b."variantId" = v_variant_id
  ) THEN
    RAISE EXCEPTION 'VARIANT_STOCK_BATCHES_MISMATCH'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

-- The check runs after a change of the stock and after a change of the batches.
DROP TRIGGER IF EXISTS trg_product_variants_stock_batches ON cartlify.product_variants;

CREATE CONSTRAINT TRIGGER trg_product_variants_stock_batches
AFTER INSERT OR UPDATE OF "stock" ON cartlify.product_variants
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.check_variant_stock_batches ();

DROP TRIGGER IF EXISTS trg_product_batches_stock ON cartlify.product_batches;

CREATE CONSTRAINT TRIGGER trg_product_batches_stock
AFTER INSERT OR UPDATE OF remaining ON cartlify.product_batches
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.check_variant_stock_batches ();

-- Reserves units of a variant for an order that is being confirmed. Free units are the stock
-- minus the reserve minus the units of batches that are over. Raises VARIANT_NOT_FOUND (also
-- for a variant that is deleted) and INSUFFICIENT_AVAILABLE_STOCK. Internal step: runs
-- with caller rights; trg_product_variants_update_columns lets only the steps of the database
-- change the stock columns, and the app has no execute right (db/01); confirm_order and
-- pay_order call it as the owner.
CREATE OR REPLACE FUNCTION cartlify.reserve_variant_stock (p_variant_id int, p_qty int) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF p_variant_id IS NULL OR p_variant_id <= 0 THEN
    RAISE EXCEPTION 'VARIANT_ID_INVALID';
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'RESERVE_QTY_INVALID';
  END IF;

  -- reserve only available stock: the units of batches that are over are not sold, and a variant a
  -- buyer does not see (no picture) is not for sale, as the app holds it before the confirmation
  UPDATE cartlify.product_variants v
  SET "reservedStock" = v."reservedStock" + p_qty
  WHERE v.id = p_variant_id
    AND v."deletedAt" IS NULL
    AND EXISTS (SELECT 1 FROM cartlify.variant_images AS vi WHERE vi."variantId" = v.id)
    AND (v.stock - v."reservedStock" - cartlify.variant_expired_units(v.id)) >= p_qty;

  -- no row changed: tell a missing variant (or one without a picture) from a lack of free units
  IF NOT FOUND THEN
    IF NOT EXISTS (
      SELECT 1
      FROM cartlify.product_variants v
      WHERE v.id = p_variant_id
        AND v."deletedAt" IS NULL
        AND EXISTS (SELECT 1 FROM cartlify.variant_images AS vi WHERE vi."variantId" = v.id)
    ) THEN
      RAISE EXCEPTION 'VARIANT_NOT_FOUND';
    END IF;

    RAISE EXCEPTION 'INSUFFICIENT_AVAILABLE_STOCK';
  END IF;
END;
$$;

-- Releases the reserve of units after an unconfirm, a cancelled payment or an expired
-- reservation. Returns the reserve that is left. Raises VARIANT_NOT_FOUND and
-- INSUFFICIENT_RESERVED_STOCK. Internal step: runs with caller rights;
-- trg_product_variants_update_columns lets only the steps of the database change the stock
-- columns, and the app has no execute right (db/01); unconfirm_order, cancel_order_payment and
-- expire_order_reservation call it.
CREATE OR REPLACE FUNCTION cartlify.release_variant_stock (p_variant_id int, p_qty int) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_reserved_stock integer;
BEGIN
  IF p_variant_id IS NULL OR p_variant_id <= 0 THEN
    RAISE EXCEPTION 'VARIANT_ID_INVALID';
  END IF;

  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'RELEASE_QTY_INVALID';
  END IF;

  -- lock variant row
  SELECT v."reservedStock"
  INTO v_reserved_stock
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  IF v_reserved_stock < p_qty THEN
    RAISE EXCEPTION 'INSUFFICIENT_RESERVED_STOCK';
  END IF;

  v_reserved_stock := v_reserved_stock - p_qty;

  UPDATE cartlify.product_variants AS v
  SET "reservedStock" = v_reserved_stock
  WHERE v.id = p_variant_id;

  RETURN v_reserved_stock;
END;
$$;

-- Turns the reserve of a paid order into a sale: takes the units out of the batches that are
-- still good (a sale skips the batches that are over) and keeps in order_batch_allocations which
-- batch gave how many, which is the cost of goods of the order. The stock log keeps a line
-- (stock.sale, with the order and the batches, no actor when the system pays). Returns the stock
-- that is left.
-- Raises STOCK_CONSUME_FORBIDDEN unless the role is ADMIN or ROOT (the system is an admin
-- context). Internal step: runs with caller rights; trg_product_variants_update_columns lets only
-- the steps of the database change the stock columns, and the app has no execute right (db/01);
-- pay_order calls it as the owner.
CREATE OR REPLACE FUNCTION cartlify.consume_variant_stock (p_order_id integer, p_variant_id integer, p_qty integer) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_role           text;
  v_stock          integer;
  v_reserved_stock integer;
  v_product_id     integer;
  v_taken          jsonb := '[]'::jsonb;

  r record;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'STOCK_QTY_INVALID';
  END IF;

  v_role := cartlify.current_actor_role();

  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'ROOT') THEN
    RAISE EXCEPTION 'STOCK_CONSUME_FORBIDDEN';
  END IF;

  -- lock variant row
  SELECT v."stock", v."reservedStock", v."productId"
  INTO v_stock, v_reserved_stock, v_product_id
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  -- reserved units must exist before final consume
  IF v_reserved_stock < p_qty THEN
    RAISE EXCEPTION 'INSUFFICIENT_RESERVED_STOCK';
  END IF;

  -- defensive check for broken state
  IF v_stock < p_qty THEN
    RAISE EXCEPTION 'INSUFFICIENT_STOCK';
  END IF;

  v_stock := v_stock - p_qty;
  v_reserved_stock := v_reserved_stock - p_qty;

  UPDATE cartlify.product_variants AS v
  SET
    "stock" = v_stock,
    "reservedStock" = v_reserved_stock
  WHERE v.id = p_variant_id;

  -- the batches give their units in the order of a sale; the line of the log names them in it
  FOR r IN
    SELECT t.taken_batch_id, t.taken_quantity, t.taken_unit_cost
    FROM cartlify.take_from_batches(p_variant_id, p_qty, true) AS t
  LOOP
    INSERT INTO cartlify.order_batch_allocations ("orderId", "productId", "variantId", "batchId", quantity)
    VALUES (p_order_id, v_product_id, p_variant_id, r.taken_batch_id, r.taken_quantity);

    v_taken := v_taken || jsonb_build_array(
      jsonb_build_object(
        'batchId', r.taken_batch_id,
        'quantity', r.taken_quantity,
        'unitCost', trim_scale(r.taken_unit_cost)::text
      )
    );
  END LOOP;

  PERFORM cartlify.log_stock_change(
    p_variant_id,
    'stock.sale',
    -p_qty,
    v_stock,
    jsonb_build_array(jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_taken)),
    NULL,
    NULL,
    p_order_id
  );

  RETURN v_stock;
END;
$$;

-- Recalculates the popularity of a product. While a manual override is set and its end is ahead,
-- the override is the popularity. Otherwise it is a weighted sum of ln(1 + count) of the views of
-- all time and, for the last 30 days, the favorites, the cart adds (items of orders not
-- confirmed yet), the purchases (items of orders paid in the 30 days and not cancelled: an order
-- that waits for its payment is no purchase) and the reviews. Internal: only the
-- popularity triggers and recalc_all_products_popularity call it, the app has no execute right
-- (db/01).
CREATE OR REPLACE FUNCTION cartlify.recalc_product_popularity (p_product_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_views           integer;
  v_favs_30d        integer;
  v_cart_adds_30d   integer;
  v_purchases_30d   integer;
  v_reviews_30d     integer;

  v_score           numeric;
  v_override        integer;
  v_override_until  timestamp;
  v_now             timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  SELECT
    p."views",
    p."popularityOverride",
    p."popularityOverrideUntil"
  INTO
    v_views,
    v_override,
    v_override_until
  FROM cartlify.products AS p
  WHERE p.id = p_product_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- the row is written only when the value changes: a write locks the row of the product to the
  -- end of the transaction, and every cart of a busy product would wait for it
  IF v_override IS NOT NULL
     AND v_override_until IS NOT NULL
     AND v_now < v_override_until THEN
    UPDATE cartlify.products AS p
    SET "popularity" = v_override
    WHERE p.id = p_product_id
      AND p."popularity" IS DISTINCT FROM v_override;

    RETURN;
  END IF;

  -- a person with several variants of the product among the favorites counts once
  SELECT COUNT(DISTINCT COALESCE(f."userId"::text, f."guestId"::text))::integer
  INTO v_favs_30d
  FROM cartlify.favorites AS f
  WHERE f."productId" = p_product_id
    AND f."createdAt" >= v_now - INTERVAL '30 days';

  SELECT COUNT(*)::integer
  INTO v_cart_adds_30d
  FROM cartlify.order_items AS oi
  JOIN cartlify.orders      AS o ON o.id = oi."orderId"
  WHERE oi."productId" = p_product_id
    AND o."confirmed" = false
    AND oi."createdAt" >= v_now - INTERVAL '30 days';

  SELECT COUNT(*)::integer
  INTO v_purchases_30d
  FROM cartlify.order_items AS oi
  JOIN cartlify.orders      AS o ON o.id = oi."orderId"
  WHERE oi."productId" = p_product_id
    AND o."paidAt" IS NOT NULL
    AND o.status <> 'cancelled'
    AND o."paidAt" >= v_now - INTERVAL '30 days';

  SELECT COUNT(*)::integer
  INTO v_reviews_30d
  FROM cartlify.reviews AS r
  WHERE r."productId" = p_product_id
    AND r."createdAt" >= v_now - INTERVAL '30 days';

  v_views          := COALESCE(v_views, 0);
  v_favs_30d       := COALESCE(v_favs_30d, 0);
  v_cart_adds_30d  := COALESCE(v_cart_adds_30d, 0);
  v_purchases_30d  := COALESCE(v_purchases_30d, 0);
  v_reviews_30d    := COALESCE(v_reviews_30d, 0);

  v_score :=
        1  * LN(1 + v_views)
      + 4  * LN(1 + v_favs_30d)
      + 6  * LN(1 + v_cart_adds_30d)
      + 12 * LN(1 + v_purchases_30d)
      + 3  * LN(1 + v_reviews_30d);

  UPDATE cartlify.products AS p
  SET "popularity" = COALESCE(round(v_score)::integer, 0)
  WHERE p.id = p_product_id
    AND p."popularity" IS DISTINCT FROM COALESCE(round(v_score)::integer, 0);
END;
$$;

-- Recalculates the popularity of every product. The counts of the last 30 days and the end of a
-- manual override move with time, not with an event, so this has to run now and then. Maintenance: the app has no execute right (db/01); until a periodic job exists, run it
-- by hand as the owner:
--   psql "$MIGRATION_DATABASE_URL" -c 'SELECT cartlify.recalc_all_products_popularity();'
CREATE OR REPLACE FUNCTION cartlify.recalc_all_products_popularity () RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN
  FOR v_product_id IN
    SELECT id
    FROM cartlify.products
  LOOP
    PERFORM cartlify.recalc_product_popularity(v_product_id);
  END LOOP;
END;
$$;

-- Keeps the average rating and the review count of a product in step with its reviews. Fires
-- after a review is added or removed, or its rating or comment changes. Trigger function: runs
-- as the owner, the recalc function it calls is internal and closed for the app; it cannot be
-- called directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.reviews_after_mod_rating () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN
  -- avgRating comes from ratings and reviewsCount from comments, skip only when neither changed
  IF TG_OP = 'UPDATE'
    AND NEW."rating" IS NOT DISTINCT FROM OLD."rating"
    AND NEW."comment" IS NOT DISTINCT FROM OLD."comment"
  THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_product_id := NEW."productId";
  ELSE
    v_product_id := OLD."productId";
  END IF;

  PERFORM cartlify.recalc_product_rating(v_product_id);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_after_mod_rating ON cartlify.reviews;

CREATE TRIGGER trg_reviews_after_mod_rating
AFTER INSERT OR DELETE OR UPDATE OF "rating", "comment" ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.reviews_after_mod_rating ();

-- Limits who changes the views of a product: a guest or a user may raise them by one only
-- (PRODUCT_VIEWS_UPDATE_FORBIDDEN). Other roles are not limited here.
CREATE OR REPLACE FUNCTION cartlify.products_before_views_change () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."views" IS DISTINCT FROM OLD."views"
     AND cartlify.current_actor_role() IN ('GUEST', 'USER')
     AND NEW."views" IS DISTINCT FROM OLD."views" + 1
  THEN
    RAISE EXCEPTION 'PRODUCT_VIEWS_UPDATE_FORBIDDEN';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_before_views_change ON cartlify.products;

CREATE TRIGGER trg_products_before_views_change
BEFORE UPDATE ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.products_before_views_change ();

-- A product that is removed from the catalog takes its live variants with it (the same time), so
-- a variant of a removed product is never sold and lets its article number and barcode go; a
-- restore of the product brings back the variants that went with it (the same time) and leaves
-- the ones an admin removed earlier. Runs as the owner: the variants are closed for plain changes
-- of the removal mark by anybody but admin and the system (db/05, product_variants_update_columns).
CREATE OR REPLACE FUNCTION cartlify.products_after_deleted_change () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NEW."deletedAt" IS NOT NULL AND OLD."deletedAt" IS NULL THEN
    UPDATE cartlify.product_variants AS v
    SET "deletedAt" = NEW."deletedAt"
    WHERE v."productId" = NEW.id
      AND v."deletedAt" IS NULL;
  ELSIF NEW."deletedAt" IS NULL AND OLD."deletedAt" IS NOT NULL THEN
    UPDATE cartlify.product_variants AS v
    SET "deletedAt" = NULL
    WHERE v."productId" = NEW.id
      AND v."deletedAt" = OLD."deletedAt";
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_after_deleted_change ON cartlify.products;

CREATE TRIGGER trg_products_after_deleted_change
AFTER UPDATE OF "deletedAt" ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.products_after_deleted_change ();

-- Keeps the sale of a variant valid, whatever way the row changes (before an update of the
-- price, the sale price or the end of the sale). A sale that is set or changed must end in the
-- future (VARIANT_SALE_ENDS_AT_INVALID). A price changed down to the sale price or below ends
-- the sale: its fields and the lowest price of the 30 days before it go empty. A sale that was
-- still on gets a line of its end in the admin log (PRODUCT_SALE, event product.sale_end_by_price,
-- about the variant, with a change entry event = ended_by_price) in the
-- name of the admin who changed the price; the system has no id, so it is refused
-- (VARIANT_SALE_ACTOR_REQUIRED). The log of prices has the change of the price itself. Prices go
-- to the log as text without a trailing zero (trim_scale: 15.50 becomes 15.5), dates as iso utc.
-- Only an update is checked: rows copied in (dev restored from a copy of prod) keep their sales,
-- ended ones too. Prisma keeps dates as utc in columns without a time zone.
CREATE OR REPLACE FUNCTION cartlify.product_variants_before_price_change () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_actor_id integer := cartlify.current_actor_id();
BEGIN
  IF NEW."salePrice" IS NOT NULL
     AND (
       NEW."salePrice" IS DISTINCT FROM OLD."salePrice"
       OR NEW."saleEndsAt" IS DISTINCT FROM OLD."saleEndsAt"
     )
     AND (NEW."saleEndsAt" IS NULL OR NEW."saleEndsAt" <= v_now)
  THEN
    RAISE EXCEPTION 'VARIANT_SALE_ENDS_AT_INVALID';
  END IF;

  IF NEW."price" IS DISTINCT FROM OLD."price"
     AND NEW."salePrice" IS NOT NULL
     AND NEW."price" <= NEW."salePrice"
  THEN
    IF NEW."saleEndsAt" > v_now THEN
      IF v_actor_id IS NULL OR NOT cartlify.is_admin() THEN
        RAISE EXCEPTION 'VARIANT_SALE_ACTOR_REQUIRED';
      END IF;

      PERFORM cartlify.log_admin_action(
        v_actor_id,
        cartlify.current_actor_role(),
        'variant',
        NEW.id,
        'PRODUCT_SALE',
        'product.sale_end_by_price',
        jsonb_build_array(
          jsonb_build_object('field', 'event', 'old', NULL, 'new', 'ended_by_price'),
          jsonb_build_object(
            'field', 'price',
            'old', trim_scale(OLD."price")::text,
            'new', trim_scale(NEW."price")::text
          ),
          jsonb_build_object(
            'field', 'salePrice',
            'old', trim_scale(NEW."salePrice")::text,
            'new', NULL
          ),
          jsonb_build_object(
            'field', 'saleEndsAt',
            'old', to_char(NEW."saleEndsAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'new', NULL
          )
        )
      );
    END IF;

    NEW."salePrice" := NULL;
    NEW."saleEndsAt" := NULL;
    NEW."salePriorPrice" := NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_product_variants_before_price_change ON cartlify.product_variants;

CREATE TRIGGER trg_product_variants_before_price_change
BEFORE UPDATE OF "price", "salePrice", "saleEndsAt" ON cartlify.product_variants FOR EACH ROW
EXECUTE FUNCTION cartlify.product_variants_before_price_change ();

-- Recalculates the popularity after the views of a product change. Views enter the score through
-- a logarithm, so one view rarely changes it: recalculate while the counter is small (up to 20),
-- on every tenth view and on any change that is not a single view. Trigger function: runs as the
-- owner, the recalc function it calls is internal and closed for the app; it cannot be called
-- directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.products_after_views_change () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NEW."views" IS DISTINCT FROM OLD."views"
     AND (
       NEW."views" <= 20
       OR NEW."views" % 10 = 0
       OR NEW."views" IS DISTINCT FROM OLD."views" + 1
     )
  THEN
    PERFORM cartlify.recalc_product_popularity(NEW.id);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_after_views_change ON cartlify.products;

CREATE TRIGGER trg_products_after_views_change
AFTER UPDATE ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.products_after_views_change ();

-- Recalculates the popularity of a product after a favorite is added or removed. Trigger
-- function: runs as the owner, the recalc function it calls is internal and closed for the app;
-- it cannot be called directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.favorites_after_mod_popularity () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_product_id := NEW."productId";
  ELSE
    v_product_id := OLD."productId";
  END IF;

  PERFORM cartlify.recalc_product_popularity(v_product_id);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_favorites_after_mod_popularity ON cartlify.favorites;

CREATE TRIGGER trg_favorites_after_mod_popularity
AFTER INSERT OR DELETE ON cartlify.favorites FOR EACH ROW
EXECUTE FUNCTION cartlify.favorites_after_mod_popularity ();

-- Recalculates the popularity of a product after an order item is added, removed, or moved to
-- another order or product. The score counts the items, not their quantity or price. Trigger
-- function: runs as the owner, the recalc function it calls is internal and closed for the app;
-- it cannot be called directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.order_items_after_mod_popularity () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_product_id := NEW."productId";
  ELSE
    v_product_id := OLD."productId";
  END IF;

  PERFORM cartlify.recalc_product_popularity(v_product_id);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_after_mod_popularity ON cartlify.order_items;

CREATE TRIGGER trg_order_items_after_mod_popularity
AFTER INSERT OR DELETE OR UPDATE OF "orderId", "productId" ON cartlify.order_items FOR EACH ROW
EXECUTE FUNCTION cartlify.order_items_after_mod_popularity ();

-- Recalculates the popularity of a product after a review is added or removed. The score counts
-- the reviews, not their votes or texts. Trigger function: runs as the owner, the recalc
-- function it calls is internal and closed for the app; it cannot be called directly, only the
-- trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.reviews_after_mod_popularity () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_product_id := NEW."productId";
  ELSE
    v_product_id := OLD."productId";
  END IF;

  PERFORM cartlify.recalc_product_popularity(v_product_id);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_after_mod_popularity ON cartlify.reviews;

CREATE TRIGGER trg_reviews_after_mod_popularity
AFTER INSERT OR DELETE ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.reviews_after_mod_popularity ();

-- Recalculates the popularity of the products of an order when its confirmed flag, its payment or
-- its cancel changes.
-- Trigger function: runs as the owner, the recalc function it calls is internal and closed for
-- the app; it cannot be called directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.orders_after_update_popularity () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_product_id integer;
BEGIN

  -- an item counts as in a cart by the confirmed flag of its order, as bought by its payment while
  -- the order is not cancelled: a step of the shipping starts no recalculation; the window of the
  -- purchases follows orders."paidAt"
  IF NEW."confirmed" IS DISTINCT FROM OLD."confirmed"
     OR NEW."paidAt" IS DISTINCT FROM OLD."paidAt"
     OR (NEW.status = 'cancelled') IS DISTINCT FROM (OLD.status = 'cancelled') THEN

    FOR v_product_id IN
      SELECT DISTINCT oi."productId"
      FROM cartlify.order_items AS oi
      WHERE oi."orderId" = NEW.id
    LOOP
      PERFORM cartlify.recalc_product_popularity(v_product_id);
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_after_update_popularity ON cartlify.orders;

CREATE TRIGGER trg_orders_after_update_popularity
AFTER UPDATE ON cartlify.orders FOR EACH ROW
EXECUTE FUNCTION cartlify.orders_after_update_popularity ();

------------------------------------------------------------
-- ORDERS AND ITEMS
------------------------------------------------------------

-- Sets the total of an order to the sum of its items. Until the order is confirmed the total is
-- only the items; the confirmation adds the delivery price (orders_before_update), and a
-- confirmed order refuses a new total. Internal: only the order items trigger calls it, the app
-- has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.recalc_order_total (p_order_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_total cartlify.orders.total%TYPE;
BEGIN
  SELECT COALESCE(SUM(oi."totalPrice"), 0)
  INTO v_total
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id;

  UPDATE cartlify.orders AS o
  SET "total" = v_total
  WHERE o.id = p_order_id;
END;
$$;

-- Refreshes the item prices of an order from the prices its variants sell at now
-- (product_current_price: the sale price while the sale lasts). Returns the number of items
-- whose price changed: the price of the catalog an item was priced at (listUnitPrice when the tax
-- rule of a confirmation lowered it). An item that keeps the tax of an earlier confirmation (the
-- order is a cart again) is at the price of the catalog again too (order_items_before_ins_upd),
-- with no change counted for it. Runs with caller rights: RLS lets only the owner change items,
-- and only before the confirmation.
CREATE OR REPLACE FUNCTION cartlify.refresh_order_prices (p_order_id integer) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_changed integer;
BEGIN
  -- a confirmed order keeps its prices (the update below changes none of its items, RLS hides them)
  SELECT count(*)::integer
  INTO v_changed
  FROM cartlify.order_items AS oi
  JOIN cartlify.product_variants AS v ON v.id = oi."variantId"
  JOIN cartlify.orders AS o ON o.id = oi."orderId" AND NOT o.confirmed
  WHERE oi."orderId" = p_order_id
    AND COALESCE(oi."listUnitPrice", oi."unitPrice") IS DISTINCT FROM
      cartlify.product_current_price(v."price", v."salePrice", v."saleEndsAt");

  UPDATE cartlify.order_items AS oi
  SET "unitPrice" = cartlify.product_current_price(v."price", v."salePrice", v."saleEndsAt")
  FROM cartlify.product_variants AS v
  WHERE oi."orderId" = p_order_id
    AND v.id = oi."variantId"
    AND (
      oi."unitPrice" IS DISTINCT FROM
        cartlify.product_current_price(v."price", v."salePrice", v."saleEndsAt")
      OR oi."taxRule" IS NOT NULL
    );

  RETURN v_changed;
END;
$$;

-- Gives what the buyer pays for the delivery: the manual method and a carrier cost the price the
-- server gives (the price of the zone of the country for the manual one, the price of the delivery
-- provider for the carrier the buyer picked), and nothing from the free-from sum of the items of
-- the zone on (that sum itself is free); a pickup, and no price, cost nothing. Pure arithmetic, no
-- table is read.
CREATE OR REPLACE FUNCTION cartlify.delivery_price (
  p_method cartlify."DeliveryMethod",
  p_items_total numeric,
  p_flat numeric,
  p_free_from numeric
) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_method IS NULL OR p_method NOT IN ('manual', 'carrier') OR p_flat IS NULL THEN 0::numeric
    WHEN p_free_from IS NOT NULL AND p_items_total >= p_free_from THEN 0::numeric
    ELSE p_flat
  END
$$;

-- Confirms an order: reserves the stock, checks the prices, fixes the delivery price and sets the
-- reservation deadline (the status becomes waiting). System function: runs as the owner, acts
-- only for a USER (ORDER_CONFIRM_FORBIDDEN) and only on an order of their own: the order of
-- another user is not found (ORDER_NOT_FOUND). The delivery of the order
-- (order_deliveries) must be written before. Its price is fixed here by the rule in the
-- arguments (the flat price and the free-from sum come from the settings of the server). When
-- the buyer sent the price he saw (p_expected_delivery_price) and the rule gives another one,
-- the confirmation is refused (ORDER_DELIVERY_PRICE_CHANGED); an item price that is not the
-- price its variant sells at now refuses it too (ORDER_PRICES_CHANGED). The order keeps the days
-- to withdraw and who pays the way back of the contract in force, its latest version. The function
-- holds the shared lock of the contract kind until the commit, as a consent does, so a contract
-- published meanwhile waits and the consent written after it is to the version the order kept (a
-- consent to an older one is refused, LEGAL_DOCUMENT_NOT_CURRENT). The server takes that lock
-- before it reads the versions the buyer accepted, so the order never keeps a contract its buyer
-- did not accept. Both stay empty while no contract is published.
-- The tax of the order is the server's (the kind tax, docs/taxes.md), given in p_tax:
-- { items: [{ id, rule, country, groupId, rate, unitPrice, tax }], delivery: { rule, parts:
-- [{ rate, gross, tax }] } }, every item of the order once (ORDER_TAX_INVALID). The confirmation
-- keeps it: each item its rule, country, group, rate and tax with the unit price the rule leaves
-- (order_items_before_ins_upd checks the arithmetic), the delivery its parts (they make its price,
-- each holds its tax half up); the free-from sum is counted with the prices the rule leaves. A tax
-- of an earlier confirmation goes first. p_tax null, or a rule null: no tax (a shop that takes
-- none). p_invoice_requested: the buyer asked for an invoice (orders.invoiceRequested).
CREATE OR REPLACE FUNCTION cartlify.confirm_order (
  p_order_id integer,
  p_reserve_for interval,
  p_delivery_flat numeric DEFAULT NULL,
  p_delivery_free_from numeric DEFAULT NULL,
  p_expected_delivery_price numeric DEFAULT NULL,
  p_tax jsonb DEFAULT NULL,
  p_invoice_requested boolean DEFAULT false
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_role text;
  v_actor_id   integer;

  v_confirmed  boolean;
  v_status     text;

  v_method         cartlify."DeliveryMethod";
  v_items_total    numeric;
  v_delivery_price numeric;

  v_withdrawal_days integer;
  v_return_payer    cartlify."ReturnShippingPayer";

  v_item  jsonb;
  v_parts jsonb;
  v_items integer;

  r record;
BEGIN
  v_actor_role := cartlify.current_actor_role();
  v_actor_id   := cartlify.current_actor_id();

  -- only real USER
  IF v_actor_role IS DISTINCT FROM 'USER' OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'ORDER_CONFIRM_FORBIDDEN';
  END IF;

  -- validate reservation duration
  IF p_reserve_for IS NULL OR p_reserve_for <= interval '0 seconds' THEN
    RAISE EXCEPTION 'ORDER_RESERVATION_DURATION_INVALID';
  END IF;

  -- lock order row; orders of other users stay hidden, as they were under rls
  SELECT o.confirmed, o.status
  INTO v_confirmed, v_status
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
    AND o."userId" = v_actor_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF v_confirmed THEN
    RAISE EXCEPTION 'ORDER_ALREADY_CONFIRMED';
  END IF;

  IF v_status NOT IN ('pending', 'unconfirmed') THEN
    RAISE EXCEPTION 'ORDER_STATUS_NOT_ALLOWED';
  END IF;

  -- lock all order items to freeze the cart at confirm moment
  PERFORM 1
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_ITEMS_REQUIRED';
  END IF;

  -- reserve stock (deterministic lock order by variantId)
  FOR r IN
    SELECT oi."variantId" AS variant_id,
           SUM(oi.quantity)::integer AS qty
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
    GROUP BY oi."variantId"
    ORDER BY oi."variantId"
  LOOP
    PERFORM cartlify.reserve_variant_stock(r.variant_id, r.qty);
  END LOOP;

  -- the reservation above locked the variant rows, so prices cannot change until the commit:
  -- refuse when an item price differs from the price its variant sells at now (a sale that just
  -- ended counts), the buyer must confirm the amount he sees; an item an earlier confirmation
  -- lowered by its tax rule is compared by its price of the catalog
  IF EXISTS (
    SELECT 1
    FROM cartlify.order_items AS oi
    JOIN cartlify.product_variants AS v ON v.id = oi."variantId"
    WHERE oi."orderId" = p_order_id
      AND COALESCE(oi."listUnitPrice", oi."unitPrice") IS DISTINCT FROM
        cartlify.product_current_price(v."price", v."salePrice", v."saleEndsAt")
  ) THEN
    RAISE EXCEPTION 'ORDER_PRICES_CHANGED';
  END IF;

  -- the items keep the names their variants have now, the history shows what was bought; the
  -- update goes through order_items_before_ins_upd while the order is not confirmed yet
  UPDATE cartlify.order_items AS oi
  SET "productName" = cartlify.variant_display_name(oi."variantId")
  WHERE oi."orderId" = p_order_id
    AND oi."productName" IS DISTINCT FROM cartlify.variant_display_name(oi."variantId");

  -- the rule of withdrawal each item keeps is the one of this moment, whatever the cart kept from
  -- before; the update goes through order_items_before_ins_upd, which sets the same value
  UPDATE cartlify.order_items AS oi
  SET "withdrawal" = w.rule
  FROM cartlify.product_withdrawals(
    (SELECT array_agg(DISTINCT i."productId") FROM cartlify.order_items AS i WHERE i."orderId" = p_order_id)
  ) AS w
  WHERE oi."orderId" = p_order_id
    AND oi."productId" = w."productId"
    AND oi."withdrawal" IS DISTINCT FROM w.rule;

  -- the tax of an earlier confirmation goes: the items are at the prices of the catalog again
  UPDATE cartlify.order_items AS oi
  SET "taxRule" = NULL
  WHERE oi."orderId" = p_order_id
    AND (oi."taxRule" IS NOT NULL OR oi."listUnitPrice" IS NOT NULL);

  -- the tax of this one, every item once
  IF p_tax IS NOT NULL THEN
    SELECT count(*)::integer INTO v_items FROM cartlify.order_items AS oi WHERE oi."orderId" = p_order_id;

    IF jsonb_typeof(p_tax -> 'items') IS DISTINCT FROM 'array'
       OR jsonb_array_length(p_tax -> 'items') <> v_items
       OR (SELECT count(DISTINCT e ->> 'id') FROM jsonb_array_elements(p_tax -> 'items') AS e) <> v_items
       OR EXISTS (
         SELECT 1
         FROM jsonb_array_elements(p_tax -> 'items') AS e
         WHERE NOT EXISTS (
           SELECT 1
           FROM cartlify.order_items AS oi
           WHERE oi."orderId" = p_order_id AND oi.id::text = e ->> 'id'
         )
       ) THEN
      RAISE EXCEPTION 'ORDER_TAX_INVALID';
    END IF;

    FOR v_item IN SELECT e FROM jsonb_array_elements(p_tax -> 'items') AS e LOOP
      CONTINUE WHEN v_item ->> 'rule' IS NULL;

      UPDATE cartlify.order_items AS oi
      SET
        "taxRule" = (v_item ->> 'rule')::cartlify."TaxRule",
        "taxCountry" = v_item ->> 'country',
        "taxGroupId" = (v_item ->> 'groupId')::integer,
        "taxRate" = (v_item ->> 'rate')::numeric,
        "taxAmount" = (v_item ->> 'tax')::numeric,
        "unitPrice" = (v_item ->> 'unitPrice')::numeric
      WHERE oi."orderId" = p_order_id AND oi.id = (v_item ->> 'id')::integer;
    END LOOP;
  END IF;

  -- where the order goes is written before the confirmation; its price is fixed now, from what
  -- the items cost, and the total that the update below sets holds it
  SELECT d.method
  INTO v_method
  FROM cartlify.order_deliveries AS d
  WHERE d."orderId" = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_DELIVERY_REQUIRED';
  END IF;

  -- a carrier costs what the delivery provider prices it at, the manual delivery what the zone of
  -- its country costs, which the server gives: without a price nothing is confirmed (no price
  -- would be a delivery for nothing, a silent zero)
  IF v_method IN ('carrier', 'manual') AND p_delivery_flat IS NULL THEN
    RAISE EXCEPTION 'ORDER_DELIVERY_PRICE_REQUIRED';
  END IF;

  SELECT COALESCE(SUM(oi."totalPrice"), 0)
  INTO v_items_total
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id;

  v_delivery_price := cartlify.delivery_price(
    v_method, v_items_total, p_delivery_flat, p_delivery_free_from
  );

  IF p_expected_delivery_price IS NOT NULL
     AND p_expected_delivery_price IS DISTINCT FROM v_delivery_price THEN
    RAISE EXCEPTION 'ORDER_DELIVERY_PRICE_CHANGED';
  END IF;

  UPDATE cartlify.order_deliveries AS d
  SET "price" = v_delivery_price
  WHERE d."orderId" = p_order_id
    AND d."price" IS DISTINCT FROM v_delivery_price;

  -- the tax the price of the delivery holds: its parts make the price, each holds its tax half up;
  -- no parts is no tax (a rule without one, a delivery for nothing)
  IF p_tax IS NOT NULL AND (p_tax -> 'delivery' ->> 'rule') IS NOT NULL THEN
    v_parts := COALESCE(p_tax -> 'delivery' -> 'parts', '[]'::jsonb);

    IF jsonb_typeof(v_parts) <> 'array'
       OR (
         jsonb_array_length(v_parts) > 0
         AND (
           (SELECT SUM((e ->> 'gross')::numeric) FROM jsonb_array_elements(v_parts) AS e)
             IS DISTINCT FROM v_delivery_price
           OR EXISTS (
             SELECT 1
             FROM jsonb_array_elements(v_parts) AS e
             WHERE (e ->> 'rate')::numeric NOT BETWEEN 0 AND 100
               OR (e ->> 'tax')::numeric IS DISTINCT FROM round(
                 (e ->> 'gross')::numeric * (e ->> 'rate')::numeric / (100 + (e ->> 'rate')::numeric),
                 cartlify.money_digits()
               )
           )
         )
       ) THEN
      RAISE EXCEPTION 'ORDER_TAX_INVALID';
    END IF;

    UPDATE cartlify.order_deliveries AS d
    SET
      "taxRule" = (p_tax -> 'delivery' ->> 'rule')::cartlify."TaxRule",
      "taxLines" = v_parts,
      "taxAmount" = (SELECT COALESCE(SUM((e ->> 'tax')::numeric), 0) FROM jsonb_array_elements(v_parts) AS e)
    WHERE d."orderId" = p_order_id;
  ELSE
    UPDATE cartlify.order_deliveries AS d
    SET "taxRule" = NULL, "taxLines" = NULL, "taxAmount" = NULL
    WHERE d."orderId" = p_order_id
      AND (d."taxRule" IS NOT NULL OR d."taxLines" IS NOT NULL OR d."taxAmount" IS NOT NULL);
  END IF;

  -- the contract in force: its days to withdraw and its payer of the way back stay with the order;
  -- none published leaves both empty
  PERFORM pg_advisory_xact_lock_shared(hashtext('cartlify.legal_documents:contract'));

  SELECT d."withdrawalDays", d."returnShippingPaidBy"
  INTO v_withdrawal_days, v_return_payer
  FROM cartlify.legal_documents AS d
  WHERE d.kind = 'contract'
  ORDER BY d.version DESC
  LIMIT 1;

  -- confirm order and set reservation deadline
  UPDATE cartlify.orders AS o
  SET
    confirmed = true,
    status = 'waiting',
    "reservationExpiresAt" = (clock_timestamp() AT TIME ZONE 'UTC') + p_reserve_for,
    "withdrawalDays" = v_withdrawal_days,
    "returnShippingPaidBy" = v_return_payer,
    "invoiceRequested" = COALESCE(p_invoice_requested, false)
  WHERE o.id = p_order_id;
END;
$$;

-- Takes a confirmed order that waits for payment back to unconfirmed and releases its reserved
-- stock. System function: only the system (the admin context without a user id) may call it, a
-- signed-in admin is refused (ORDER_UNCONFIRM_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.unconfirm_order (p_order_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_confirmed  boolean;
  v_status     text;

  r record;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_UNCONFIRM_FORBIDDEN';
  END IF;

  -- lock order row
  SELECT o.confirmed, o.status
  INTO v_confirmed, v_status
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF NOT v_confirmed THEN
    RAISE EXCEPTION 'ORDER_NOT_CONFIRMED';
  END IF;

  IF v_status IS DISTINCT FROM 'waiting' THEN
    RAISE EXCEPTION 'ORDER_STATUS_NOT_WAITING';
  END IF;

  -- lock all order items
  PERFORM 1
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_ITEMS_REQUIRED';
  END IF;

  -- release reserved stock (deterministic lock order by variantId)
  FOR r IN
    SELECT oi."variantId" AS variant_id,
           SUM(oi.quantity)::integer AS qty
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
    GROUP BY oi."variantId"
    ORDER BY oi."variantId"
  LOOP
    PERFORM cartlify.release_variant_stock(r.variant_id, r.qty);
  END LOOP;

  -- rollback order state
  UPDATE cartlify.orders AS o
  SET
    confirmed = false,
    status = 'unconfirmed',
    "reservationExpiresAt" = NULL
  WHERE o.id = p_order_id;
END;
$$;

-- The owner cancels the payment of an order that waits for it: the reservation is released and
-- the order becomes unconfirmed, with its items and delivery data kept, so the owner can change
-- them and confirm it again. System function: runs as the owner, the reserved stock is closed for
-- the app. Callable only by the USER who owns the order (ORDER_CANCEL_PAYMENT_FORBIDDEN). The
-- server closes the payment page of the provider before the call, so no payment can come for
-- this reservation any more.
CREATE OR REPLACE FUNCTION cartlify.cancel_order_payment (p_order_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_id   integer;
  v_confirmed  boolean;
  v_status     text;

  r record;
BEGIN
  v_actor_id := cartlify.current_actor_id();

  -- only a real USER, and only for an own order
  IF cartlify.current_actor_role() IS DISTINCT FROM 'USER' OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'ORDER_CANCEL_PAYMENT_FORBIDDEN';
  END IF;

  -- read state without a lock: a paid order is not lockable for system updates of a user;
  -- orders of other users stay hidden, as they are under rls
  SELECT o.confirmed, o.status
  INTO v_confirmed, v_status
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
    AND o."userId" = v_actor_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  -- the payment came first: there is nothing to cancel
  IF v_status = 'paid' THEN
    RAISE EXCEPTION 'ORDER_ALREADY_PAID';
  END IF;

  IF NOT v_confirmed OR v_status IS DISTINCT FROM 'waiting' THEN
    RAISE EXCEPTION 'ORDER_STATUS_NOT_WAITING';
  END IF;

  -- lock order row
  PERFORM 1
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
    AND o."userId" = v_actor_id
    AND o.confirmed = true
    AND o.status = 'waiting'
  FOR UPDATE;

  IF NOT FOUND THEN
    -- the order changed while waiting for the lock: paid by a payment of this moment,
    -- or unconfirmed by the reservation timer
    SELECT o.status
    INTO v_status
    FROM cartlify.orders AS o
    WHERE o.id = p_order_id;

    IF v_status = 'paid' THEN
      RAISE EXCEPTION 'ORDER_ALREADY_PAID';
    END IF;

    RAISE EXCEPTION 'ORDER_STATUS_NOT_WAITING';
  END IF;

  -- lock all order items
  PERFORM 1
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_ITEMS_REQUIRED';
  END IF;

  -- release reserved stock (deterministic lock order by variantId)
  FOR r IN
    SELECT oi."variantId" AS variant_id,
           SUM(oi.quantity)::integer AS qty
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
    GROUP BY oi."variantId"
    ORDER BY oi."variantId"
  LOOP
    PERFORM cartlify.release_variant_stock(r.variant_id, r.qty);
  END LOOP;

  UPDATE cartlify.orders AS o
  SET
    confirmed = false,
    status = 'unconfirmed',
    "reservationExpiresAt" = NULL
  WHERE o.id = p_order_id;
END;
$$;

-- The mark of the items of an order: its variants, their units and the price of a unit, sorted, as
-- the sha256 of one text in hex. A payment page carries the mark of the items it was opened for
-- (its metadata), and pay_order compares it with the items when the payment comes: an order whose
-- items changed since (the reservation ended and the buyer changed it, the sum the same or not) does
-- not take the money of the old page. Runs with the rights of the caller: the payment page reads the
-- order of its buyer, pay_order runs as the owner.
CREATE OR REPLACE FUNCTION cartlify.order_items_mark (p_order_id integer) RETURNS text LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT encode(
    sha256(convert_to(COALESCE(string_agg(
      oi."variantId"::text || ':' || oi.quantity::text || ':' || oi."unitPrice"::text,
      ',' ORDER BY oi."variantId", oi.quantity, oi."unitPrice"
    ), ''), 'UTF8')),
    'hex'
  )
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id
$$;

-- Records a payment that a provider confirmed (the payment webhook) and turns the order into a
-- paid one. It returns a text, not an error, so the server decides what to do with the money:
--   PAID                        the order is paid now
--   ALREADY_PAID_SAME_PAYMENT   a repeated delivery of the payment that is already recorded
--   ALREADY_PAID_OTHER_PAYMENT  another payment for an order that is paid already
--   ORDER_NOT_FOUND             there is no such order
--   ORDER_NOT_PAYABLE           the order cannot be paid (no items, no delivery)
--   AMOUNT_MISMATCH             the amount is not the items plus the delivery price
--   ITEMS_CHANGED               the items are not the ones the page was opened for (p_items_mark)
--   OUT_OF_STOCK                the units are gone, also from a batch that went over since the
--                               reservation
-- The same payment is the same provider with the same payment id. Two paths: a waiting order
-- consumes the stock it reserved; a pending or unconfirmed order, whose reservation is gone,
-- reserves and consumes it now, only when every item is still available. System function:
-- only the system (the admin context without a user id) may call it, a signed-in admin is
-- refused (ORDER_PAY_FORBIDDEN). p_currency is the currency the provider charged in: the lines of
-- the payment keep it, and every later line of the money of the payment takes it from them
-- (log_money_change). p_items_mark is the mark of the items the page of the payment was opened for
-- (order_items_mark), compared after the amount: every page carries it, a page without it is not
-- a page of this order (ITEMS_CHANGED).
-- The versions of this function before: the one without p_items_mark (a parameter added makes
-- another function) and the one with defaults for p_currency and p_items_mark (a default cannot be
-- taken off in place) go once, and the right to be called comes back with db/01. Temporary: gone
-- once dev and prod have the new one and their check against the snapshot is green.
DO $$
BEGIN
  IF to_regprocedure('cartlify.pay_order(integer, cartlify."PaymentProvider", text, numeric, text)') IS NOT NULL THEN
    DROP FUNCTION cartlify.pay_order (integer, cartlify."PaymentProvider", text, numeric, text);
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'cartlify' AND p.proname = 'pay_order' AND p.pronargdefaults > 0
  ) THEN
    DROP FUNCTION cartlify.pay_order (integer, cartlify."PaymentProvider", text, numeric, text, text);
  END IF;
END $$;
CREATE OR REPLACE FUNCTION cartlify.pay_order (
  p_order_id integer,
  p_payment_provider cartlify."PaymentProvider",
  p_payment_id text,
  p_paid_amount numeric,
  p_currency text,
  p_items_mark text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_confirmed         boolean;
  v_status            text;
  v_recorded_provider cartlify."PaymentProvider";
  v_recorded_payment  text;
  v_items_total       numeric;
  v_delivery_price    numeric;
  v_withdrawal_days   integer;
  v_return_payer      cartlify."ReturnShippingPayer";

  r record;
BEGIN
  -- only the system (the payment webhook): the admin context without a user id, a signed-in
  -- admin is refused, a payment comes only from a provider
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PAY_FORBIDDEN';
  END IF;

  IF p_payment_provider IS NULL THEN
    RAISE EXCEPTION 'ORDER_PAYMENT_PROVIDER_REQUIRED';
  END IF;

  IF p_payment_id IS NULL OR btrim(p_payment_id) = '' THEN
    RAISE EXCEPTION 'ORDER_PAYMENT_ID_REQUIRED';
  END IF;

  -- read state without a lock, to answer with the reason
  SELECT o.status, o."paymentProvider", o."paymentId"
  INTO v_status, v_recorded_provider, v_recorded_payment
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RETURN 'ORDER_NOT_FOUND';
  END IF;

  -- already paid: same payment is a repeated delivery, another one is a second charge. The
  -- recorded payment decides, not the status: a paid order that was shipped, delivered or
  -- cancelled since keeps its payment, and a provider delivers an event again days later as well
  IF v_recorded_payment IS NOT NULL THEN
    IF v_recorded_provider IS NOT DISTINCT FROM p_payment_provider
       AND v_recorded_payment = p_payment_id THEN
      RETURN 'ALREADY_PAID_SAME_PAYMENT';
    END IF;

    RETURN 'ALREADY_PAID_OTHER_PAYMENT';
  END IF;

  -- one payment has one fate: the lock of the payment first (record_late_payment takes it too,
  -- the same order of the locks), then the order row; the payment is read again with them
  PERFORM cartlify.lock_money_payment (p_payment_id);

  SELECT o.confirmed, o.status, o."paymentProvider", o."paymentId"
  INTO v_confirmed, v_status, v_recorded_provider, v_recorded_payment
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
  FOR UPDATE;

  -- another delivery of the event at the same moment recorded this payment as late (the stock was
  -- gone for it): its money goes back, the order does not take it
  IF EXISTS (
    SELECT 1 FROM cartlify.money_log AS l
    WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id
  ) THEN
    RETURN 'PAYMENT_LATE';
  END IF;

  -- the first look took no lock: a delivery of the same event at the same moment may have paid
  -- the order while this one waited for the lock, the locked row is the version it committed
  IF FOUND AND v_recorded_payment IS NOT NULL THEN
    IF v_recorded_provider IS NOT DISTINCT FROM p_payment_provider
       AND v_recorded_payment = p_payment_id THEN
      RETURN 'ALREADY_PAID_SAME_PAYMENT';
    END IF;

    RETURN 'ALREADY_PAID_OTHER_PAYMENT';
  END IF;

  IF NOT FOUND THEN
    -- order changed while waiting for the lock and is no longer open for system updates
    SELECT o.status, o."paymentProvider", o."paymentId"
    INTO v_status, v_recorded_provider, v_recorded_payment
    FROM cartlify.orders AS o
    WHERE o.id = p_order_id;

    IF v_recorded_payment IS NOT NULL THEN
      IF v_recorded_provider IS NOT DISTINCT FROM p_payment_provider
         AND v_recorded_payment = p_payment_id THEN
        RETURN 'ALREADY_PAID_SAME_PAYMENT';
      END IF;

      RETURN 'ALREADY_PAID_OTHER_PAYMENT';
    END IF;

    RETURN 'ORDER_NOT_PAYABLE';
  END IF;

  -- lock all order items
  PERFORM 1
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'ORDER_NOT_PAYABLE';
  END IF;

  -- paid amount must match the items being sold and the price of the delivery fixed at the last
  -- confirmation (an order that was never confirmed has no delivery and is refused below)
  SELECT COALESCE(SUM(oi."totalPrice"), 0)
  INTO v_items_total
  FROM cartlify.order_items AS oi
  WHERE oi."orderId" = p_order_id;

  SELECT d."price"
  INTO v_delivery_price
  FROM cartlify.order_deliveries AS d
  WHERE d."orderId" = p_order_id;

  IF p_paid_amount IS NULL OR p_paid_amount <> v_items_total + COALESCE(v_delivery_price, 0) THEN
    RETURN 'AMOUNT_MISMATCH';
  END IF;

  -- the page was opened for other items (the order changed after it, the sum the same), or carries
  -- no mark: its money is not the payment of this order. The items are locked above
  IF p_items_mark IS DISTINCT FROM cartlify.order_items_mark (p_order_id) THEN
    RETURN 'ITEMS_CHANGED';
  END IF;

  IF v_confirmed AND v_status = 'waiting' THEN
    -- regular path: stock is still reserved for this order. A batch may be over since the
    -- reservation: what is over is never sold, the money goes back
    BEGIN
      FOR r IN
        SELECT oi."variantId" AS variant_id,
               SUM(oi.quantity)::integer AS qty
        FROM cartlify.order_items AS oi
        WHERE oi."orderId" = p_order_id
        GROUP BY oi."variantId"
        ORDER BY oi."variantId"
      LOOP
        PERFORM cartlify.consume_variant_stock(p_order_id, r.variant_id, r.qty);
      END LOOP;
    EXCEPTION
      WHEN raise_exception THEN
        -- all or nothing: stock changes made in this block are rolled back
        IF SQLERRM = 'VARIANT_BATCHES_SHORT' THEN
          RETURN 'OUT_OF_STOCK';
        END IF;

        RAISE;
    END;
  ELSIF NOT v_confirmed AND v_status IN ('pending', 'unconfirmed') THEN
    -- emergency path: reservation is gone, sell only when every item is still available
    -- the order becomes confirmed, so it needs what the confirm trigger requires: where it goes
    IF v_delivery_price IS NULL THEN
      RETURN 'ORDER_NOT_PAYABLE';
    END IF;

    -- the tax the confirmation fixed has to be on every item still (a write of the cart since takes
    -- it off, docs/taxes.md): an order that was taxed (a shop that takes the tax gives every item a
    -- rule, a pickup too; the delivery tells it of a shop that takes none at home) and lost it is not
    -- sold by this payment, which goes back as one the order cannot take
    IF (
         cartlify.shop_setting_now('vatPayer') = 'true'::jsonb
         OR EXISTS (
           SELECT 1 FROM cartlify.order_deliveries AS d
           WHERE d."orderId" = p_order_id AND d."taxRule" IS NOT NULL
         )
       )
       AND EXISTS (
         SELECT 1 FROM cartlify.order_items AS oi
         WHERE oi."orderId" = p_order_id AND oi."taxRule" IS NULL
       ) THEN
      RETURN 'ORDER_NOT_PAYABLE';
    END IF;

    BEGIN
      FOR r IN
        SELECT oi."variantId" AS variant_id,
               SUM(oi.quantity)::integer AS qty
        FROM cartlify.order_items AS oi
        WHERE oi."orderId" = p_order_id
        GROUP BY oi."variantId"
        ORDER BY oi."variantId"
      LOOP
        PERFORM cartlify.reserve_variant_stock(r.variant_id, r.qty);
        PERFORM cartlify.consume_variant_stock(p_order_id, r.variant_id, r.qty);
      END LOOP;
    EXCEPTION
      WHEN raise_exception THEN
        -- all or nothing: stock changes made in this block are rolled back
        IF SQLERRM IN ('INSUFFICIENT_AVAILABLE_STOCK', 'VARIANT_NOT_FOUND', 'VARIANT_BATCHES_SHORT') THEN
          RETURN 'OUT_OF_STOCK';
        END IF;

        RAISE;
    END;

    -- the order is confirmed by its payment: it keeps the term and the payer of the way back of
    -- the contract in force now, as confirm_order does (the unconfirm took the old ones away)
    PERFORM pg_advisory_xact_lock_shared(hashtext('cartlify.legal_documents:contract'));

    SELECT d."withdrawalDays", d."returnShippingPaidBy"
    INTO v_withdrawal_days, v_return_payer
    FROM cartlify.legal_documents AS d
    WHERE d.kind = 'contract'
    ORDER BY d.version DESC
    LIMIT 1;
  ELSE
    RETURN 'ORDER_NOT_PAYABLE';
  END IF;

  -- mark order as paid together with the payment that paid it, who took it and when: the reports
  -- of a period count a sale from this time; utc without a zone, as prisma writes the dates
  UPDATE cartlify.orders AS o
  SET
    confirmed = true,
    status = 'paid',
    "reservationExpiresAt" = NULL,
    "paymentProvider" = p_payment_provider,
    "paymentId" = p_payment_id,
    "paidAt" = now() AT TIME ZONE 'UTC',
    "withdrawalDays" = CASE WHEN v_confirmed THEN o."withdrawalDays" ELSE v_withdrawal_days END,
    "returnShippingPaidBy" = CASE WHEN v_confirmed THEN o."returnShippingPaidBy" ELSE v_return_payer END
  WHERE o.id = p_order_id;

  -- the money of the payment, in two lines of one payment: the goods and the delivery (what was
  -- paid less the price of the delivery fixed at the confirmation), written with the payment
  PERFORM cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.payment',
      'purpose', 'order',
      'part', 'goods',
      'amount', p_paid_amount - COALESCE(d.price, 0),
      'currency', NULLIF(lower(btrim(p_currency)), ''),
      'orderId', o.id,
      'userId', o."userId",
      'provider', p_payment_provider,
      'paymentId', p_payment_id
    )
  )
  FROM cartlify.orders AS o
  LEFT JOIN cartlify.order_deliveries AS d ON d."orderId" = o.id
  WHERE o.id = p_order_id AND p_paid_amount - COALESCE(d.price, 0) <> 0;

  PERFORM cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.payment',
      'purpose', 'order',
      'part', 'delivery',
      'amount', d.price,
      'currency', NULLIF(lower(btrim(p_currency)), ''),
      'orderId', o.id,
      'userId', o."userId",
      'provider', p_payment_provider,
      'paymentId', p_payment_id
    )
  )
  FROM cartlify.orders AS o
  JOIN cartlify.order_deliveries AS d ON d."orderId" = o.id
  WHERE o.id = p_order_id AND d.price > 0;

  -- the invoice of the sale, of the line of money of the payment (the goods, else the delivery),
  -- when the shop makes one (docs/taxes.md)
  PERFORM cartlify.make_order_invoice(p_order_id, m.id)
  FROM (
    SELECT l.id
    FROM cartlify.money_log AS l
    WHERE l."orderId" = p_order_id AND l.event = 'money.payment' AND l."paymentId" = p_payment_id
    ORDER BY l.id
    LIMIT 1
  ) AS m;

  RETURN 'PAID';
END;
$$;

-- Keeps on the order a label the provider made that the shop could not keep (the order changed while
-- it was made) and its carrier cannot be asked to void: it lives only in the dashboard of the carrier,
-- the alert parcels_void_pending holds the order until an admin confirms it is cancelled there
-- (confirm_unkept_parcel). The system or the admin who asked for the parcel, once a label
-- (ORDER_UNKEPT_PARCEL_FORBIDDEN). The answer is whether the order is there.
CREATE OR REPLACE FUNCTION cartlify.add_unkept_parcel (
  p_order_id integer,
  p_parcel_id text,
  p_carrier text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT (cartlify.is_system() OR cartlify.is_admin()) THEN
    RAISE EXCEPTION 'ORDER_UNKEPT_PARCEL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(btrim(p_parcel_id), '') = '' OR COALESCE(btrim(p_carrier), '') = '' THEN
    RAISE EXCEPTION 'ORDER_UNKEPT_PARCEL_INVALID';
  END IF;

  UPDATE cartlify.orders AS o
  SET "unkeptParcels" = o."unkeptParcels" || jsonb_build_array(jsonb_build_object(
    'parcelId', btrim(p_parcel_id),
    'carrierName', btrim(p_carrier),
    'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ))
  WHERE o.id = p_order_id
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(o."unkeptParcels") AS e
      WHERE e.value ->> 'parcelId' = btrim(p_parcel_id)
    );

  RETURN EXISTS (SELECT 1 FROM cartlify.orders AS o WHERE o.id = p_order_id);
END;
$$;

-- An admin cancelled a label not kept in the dashboard of its carrier: the order marks it confirmed
-- (confirmedAt; the alert no longer holds the order, the label is never taken). Admin and root
-- (ORDER_UNKEPT_PARCEL_FORBIDDEN); a label the order does not keep, or one confirmed already, is
-- ORDER_UNKEPT_PARCEL_NOT_FOUND.
CREATE OR REPLACE FUNCTION cartlify.confirm_unkept_parcel (p_order_id integer, p_parcel_id text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_admin() OR cartlify.current_actor_id() IS NULL THEN
    RAISE EXCEPTION 'ORDER_UNKEPT_PARCEL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- the label stays on the order with the moment it was confirmed: the next parcel of the order is
  -- asked under the same number, and the provider still finds this one under it (cancelled at the
  -- carrier, with the old address): it is never taken (fable-recheck4, 18)
  UPDATE cartlify.orders AS o
  SET "unkeptParcels" = (
    SELECT jsonb_agg(
      CASE
        WHEN e.value ->> 'parcelId' = p_parcel_id AND NOT (e.value ? 'confirmedAt')
          THEN e.value || jsonb_build_object(
            'confirmedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
        ELSE e.value
      END
      ORDER BY e.ordinality
    )
    FROM jsonb_array_elements(o."unkeptParcels") WITH ORDINALITY AS e (value, ordinality)
  )
  WHERE o.id = p_order_id
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(o."unkeptParcels") AS e
      WHERE e.value ->> 'parcelId' = p_parcel_id AND NOT (e.value ? 'confirmedAt')
    );

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_UNKEPT_PARCEL_NOT_FOUND';
  END IF;
END;
$$;

-- The mails of a buyer whose bounce is watched (decision 8 of the final check,
-- src/services/email/buyerMails.ts): an event of the provider about one of them. A bounce (the mail
-- did not arrive, for good) is kept on its order or statement (bouncedMails: its kind, when, the text
-- of the provider without the address; one entry a kind, the latest), an older event of the kind or
-- the same event again changes nothing; a delivery of the kind forgets the bounces of it before it.
-- The provider keeps no order between its batches and sends a batch again (item 9 of the last round
-- of the logic): the row keeps when the mails arrived (mailsReached: the latest delivery of each
-- kind, and "*" when an admin reached the buyer another way or the email changed), and a bounce not
-- later than them is no news. The order or the statement keeps its time: the mails are no step of
-- it. System only
-- (MAIL_BOUNCE_FORBIDDEN). The answer: applied, unchanged, or unknown (no such order or statement).
CREATE OR REPLACE FUNCTION cartlify.apply_buyer_mail_event (
  p_order_id integer,
  p_return_id integer,
  p_mail text,
  p_event text,
  p_reason text,
  p_at timestamp
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_list    jsonb;
  v_reached jsonb;
  v_next    jsonb;
  v_marks   jsonb;
  v_at text := to_char(p_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'MAIL_BOUNCE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF (p_order_id IS NULL) = (p_return_id IS NULL) OR COALESCE(btrim(p_mail), '') = ''
     OR p_event IS NULL OR p_event NOT IN ('bounced', 'delivered') OR p_at IS NULL THEN
    RAISE EXCEPTION 'MAIL_BOUNCE_INVALID';
  END IF;

  IF p_order_id IS NOT NULL THEN
    SELECT o."bouncedMails", o."mailsReached" INTO v_list, v_reached
    FROM cartlify.orders AS o WHERE o.id = p_order_id FOR UPDATE;
  ELSE
    SELECT r."bouncedMails", r."mailsReached" INTO v_list, v_reached
    FROM cartlify.returns AS r WHERE r.id = p_return_id FOR UPDATE;
  END IF;
  IF v_list IS NULL THEN
    RETURN 'unknown';
  END IF;

  IF p_event = 'bounced' THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_list) AS e
      WHERE e.value ->> 'mail' = p_mail
        AND ((e.value ->> 'at')::timestamptz AT TIME ZONE 'UTC') >= p_at
    ) OR EXISTS (
      SELECT 1 FROM jsonb_each_text(v_reached) AS m
      WHERE m.key IN (p_mail, '*') AND (m.value::timestamptz AT TIME ZONE 'UTC') >= p_at
    ) THEN
      RETURN 'unchanged';
    END IF;
    v_next := COALESCE((
      SELECT jsonb_agg(e.value ORDER BY e.ordinality)
      FROM jsonb_array_elements(v_list) WITH ORDINALITY AS e (value, ordinality)
      WHERE e.value ->> 'mail' <> p_mail
    ), '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'mail', p_mail, 'at', v_at, 'reason', left(p_reason, 300)
    ));
  ELSE
    v_next := COALESCE((
      SELECT jsonb_agg(e.value ORDER BY e.ordinality)
      FROM jsonb_array_elements(v_list) WITH ORDINALITY AS e (value, ordinality)
      WHERE NOT (
        e.value ->> 'mail' = p_mail
        AND ((e.value ->> 'at')::timestamptz AT TIME ZONE 'UTC') <= p_at
      )
    ), '[]'::jsonb);
    -- the latest delivery of the kind, kept for a bounce that comes after it
    IF v_reached ? p_mail
       AND ((v_reached ->> p_mail)::timestamptz AT TIME ZONE 'UTC') >= p_at THEN
      v_marks := v_reached;
    ELSE
      v_marks := v_reached || jsonb_build_object(p_mail, v_at);
    END IF;
    IF p_order_id IS NOT NULL THEN
      UPDATE cartlify.orders AS o SET "mailsReached" = v_marks
      WHERE o.id = p_order_id AND o."mailsReached" IS DISTINCT FROM v_marks;
    ELSE
      UPDATE cartlify.returns AS r SET "mailsReached" = v_marks
      WHERE r.id = p_return_id AND r."mailsReached" IS DISTINCT FROM v_marks;
    END IF;
    IF v_next = v_list THEN
      RETURN 'unchanged';
    END IF;
  END IF;

  IF p_order_id IS NOT NULL THEN
    UPDATE cartlify.orders AS o SET "bouncedMails" = v_next WHERE o.id = p_order_id;
  ELSE
    UPDATE cartlify.returns AS r SET "bouncedMails" = v_next WHERE r.id = p_return_id;
  END IF;
  RETURN 'applied';
END;
$$;

-- An admin reached the buyer of an order another way about the mails that did not arrive: the order
-- and its statements forget them. Admin and root (MAIL_BOUNCE_FORBIDDEN); an order that is not there
-- is ORDER_NOT_FOUND. The answer is what was forgotten, each with its statement (null: the order),
-- for the line of the admin log; an empty list when there was nothing.
CREATE OR REPLACE FUNCTION cartlify.clear_bounced_mails (p_order_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_gone jsonb;
  v_at   text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
BEGIN
  IF NOT cartlify.is_admin() OR cartlify.current_actor_id() IS NULL THEN
    RAISE EXCEPTION 'MAIL_BOUNCE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM cartlify.orders AS o WHERE o.id = p_order_id) THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  SELECT COALESCE(jsonb_agg(x.entry ORDER BY x.at, x.entry ->> 'mail'), '[]'::jsonb)
  INTO v_gone
  FROM (
    SELECT e.value || jsonb_build_object('returnId', NULL) AS entry, e.value ->> 'at' AS at
    FROM cartlify.orders AS o
    CROSS JOIN LATERAL jsonb_array_elements(o."bouncedMails") AS e
    WHERE o.id = p_order_id
    UNION ALL
    SELECT e.value || jsonb_build_object('returnId', r.id), e.value ->> 'at'
    FROM cartlify.returns AS r
    CROSS JOIN LATERAL jsonb_array_elements(r."bouncedMails") AS e
    WHERE r."orderId" = p_order_id
  ) AS x;

  -- the moment of the admin is kept: a bounce of before it, told late or again, is no news
  UPDATE cartlify.orders AS o
  SET "bouncedMails" = '[]'::jsonb,
    "mailsReached" = o."mailsReached" || jsonb_build_object('*', v_at)
  WHERE o.id = p_order_id;
  UPDATE cartlify.returns AS r
  SET "bouncedMails" = '[]'::jsonb,
    "mailsReached" = r."mailsReached" || jsonb_build_object('*', v_at)
  WHERE r."orderId" = p_order_id;

  RETURN v_gone;
END;
$$;

-- Keeps the link of the payment page open for the reservation of an order (provider:id), beside
-- the one of Redis, or forgets it (null): the sweep of the database closes the page from it when
-- Redis lost its data. The page is the system's: the order may wait for its payment, the policies of
-- the app reach no such row. System only (ORDER_PAYMENT_PAGE_FORBIDDEN). The answer is whether the
-- order is there.
CREATE OR REPLACE FUNCTION cartlify.set_order_payment_page (p_order_id integer, p_link text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PAYMENT_PAGE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE cartlify.orders AS o
  SET "paymentPage" = NULLIF(btrim(COALESCE(p_link, '')), '')
  WHERE o.id = p_order_id
    AND o."paymentPage" IS DISTINCT FROM NULLIF(btrim(COALESCE(p_link, '')), '');

  RETURN EXISTS (SELECT 1 FROM cartlify.orders AS o WHERE o.id = p_order_id);
END;
$$;

-- Marks the reminder of a pickup ready at the shop and not collected (pickups.service.ts, decision 14
-- of the check of the logic): once, on a pickup still ready, at the moment the worker gives (never of
-- the future of the database). The refusal of the system comes as many days after it. System only
-- (ORDER_PICKUP_FORBIDDEN). The answer is whether it was marked now: the caller mails the buyer then.
CREATE OR REPLACE FUNCTION cartlify.mark_pickup_reminded (p_order_id integer, p_at timestamp) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PICKUP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE cartlify.orders AS o
  SET "pickupRemindedAt" = LEAST(COALESCE(p_at, now() AT TIME ZONE 'UTC'), now() AT TIME ZONE 'UTC')
  WHERE o.id = p_order_id AND o.status = 'shipped'
    AND o."pickupReadyAt" IS NOT NULL AND o."pickupRemindedAt" IS NULL;

  RETURN FOUND;
END;
$$;

-- A pickup the shop cannot hand over (order_pickup_holds: a dispute, a refund by hand root has not
-- decided on, a warning of fraud) gives the buyer no days to collect it (decision 3 of the third
-- check): while it is held, its moment of readiness is the time of each run of the worker (never of
-- the future of the database) and its reminder is gone, so once the hold goes the count starts anew
-- (a new reminder after the days of the shop, the refusal as many days after it). System only
-- (ORDER_PICKUP_FORBIDDEN). The answer is how many pickups it moved.
CREATE OR REPLACE FUNCTION cartlify.restart_held_pickups (p_at timestamp) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_at    timestamp := LEAST(COALESCE(p_at, now() AT TIME ZONE 'UTC'), now() AT TIME ZONE 'UTC');
  v_count integer;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PICKUP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE cartlify.orders AS o
  SET "pickupReadyAt" = v_at,
      "pickupRemindedAt" = NULL
  WHERE o.status = 'shipped'
    AND o."pickupReadyAt" IS NOT NULL
    AND (o."pickupReadyAt" < v_at OR o."pickupRemindedAt" IS NOT NULL)
    AND cardinality(cartlify.order_pickup_holds(o.id)) > 0;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Marks the mail of the payment of an order sent (sendOrderPaidEmail): once, on a paid order, the
-- worker of the money sends it again until then. The order may be cancelled meanwhile, the policies
-- of the app reach no such row. System only (ORDER_PAID_MAIL_FORBIDDEN). The answer is whether it
-- was marked now.
CREATE OR REPLACE FUNCTION cartlify.mark_order_paid_mail (p_order_id integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PAID_MAIL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE cartlify.orders AS o
  SET "paidMailAt" = now() AT TIME ZONE 'UTC'
  WHERE o.id = p_order_id AND o."paidAt" IS NOT NULL AND o."paidMailAt" IS NULL;

  RETURN FOUND;
END;
$$;

-- Gives up the mails of the payment that did not go for as long as the worker tries (p_days from
-- the payment, a week): each such order of an account that lives is marked once (paidMailFailedAt),
-- at most p_limit a call, and the caller writes its line mail.failed of the system log. System only
-- (ORDER_PAID_MAIL_FORBIDDEN). The answer is the ids of the orders marked now.
CREATE OR REPLACE FUNCTION cartlify.give_up_order_paid_mails (p_days integer, p_limit integer) RETURNS SETOF integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_PAID_MAIL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  UPDATE cartlify.orders AS o
  SET "paidMailFailedAt" = now() AT TIME ZONE 'UTC'
  WHERE o.id IN (
    SELECT g.id
    FROM cartlify.orders AS g
    JOIN cartlify.users AS u ON u.id = g."userId"
    WHERE g."paidAt" IS NOT NULL AND g."paidMailAt" IS NULL AND g."paidMailFailedAt" IS NULL
      AND u."deletedAt" IS NULL
      AND g."paidAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_days, 1))
    ORDER BY g.id
    LIMIT GREATEST(p_limit, 1)
    FOR UPDATE OF g SKIP LOCKED
  )
  RETURNING o.id;
END;
$$;

-- Ends the reservation of a waiting order whose time is over: releases the reserved stock and
-- puts the order back to unconfirmed. Returns true when it did, false when there was nothing to
-- expire (the order is gone, is not waiting, or its time has not come: a stale timer). System
-- function: runs as the owner, it changes orders and stock of any user. Callable only by the
-- system (the admin context without a user id), the order timeout worker sets it before the call
-- (ORDER_EXPIRE_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.expire_order_reservation (p_order_id integer) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_confirmed      boolean;
  v_status         text;
  v_reserve_until  timestamp;

  r record;
BEGIN
  -- only the system (the reservation worker): the admin context without a user id
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ORDER_EXPIRE_FORBIDDEN';
  END IF;

  BEGIN
    -- read state without a lock, to answer with the reason
    SELECT o.confirmed, o.status, o."reservationExpiresAt"
    INTO v_confirmed, v_status, v_reserve_until
    FROM cartlify.orders AS o
    WHERE o.id = p_order_id;

    -- the owner deleted the order: its timer is a stale job like any other
    IF NOT FOUND THEN
      RETURN false;
    END IF;

    -- stale job or nothing to expire
    IF NOT v_confirmed
       OR v_status IS DISTINCT FROM 'waiting'
       OR v_reserve_until IS NULL
       OR v_reserve_until > clock_timestamp() AT TIME ZONE 'UTC' THEN

      RETURN false;
    END IF;

    -- lock order row
    SELECT o.confirmed, o.status, o."reservationExpiresAt"
    INTO v_confirmed, v_status, v_reserve_until
    FROM cartlify.orders AS o
    WHERE o.id = p_order_id
    FOR UPDATE;

    -- order changed while waiting for the lock
    IF NOT FOUND THEN
      RETURN false;
    END IF;

    IF NOT v_confirmed
       OR v_status IS DISTINCT FROM 'waiting'
       OR v_reserve_until IS NULL
       OR v_reserve_until > clock_timestamp() AT TIME ZONE 'UTC' THEN

      RETURN false;
    END IF;

    -- lock all order items
    PERFORM 1
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ORDER_ITEMS_REQUIRED';
    END IF;

    -- release reserved stock (deterministic lock order by variantId)
    FOR r IN
      SELECT oi."variantId" AS variant_id,
             SUM(oi.quantity)::integer AS qty
      FROM cartlify.order_items AS oi
      WHERE oi."orderId" = p_order_id
      GROUP BY oi."variantId"
      ORDER BY oi."variantId"
    LOOP
      PERFORM cartlify.release_variant_stock(r.variant_id, r.qty);
    END LOOP;

    -- rollback expired reservation
    UPDATE cartlify.orders AS o
    SET
      confirmed = false,
      status = 'unconfirmed',
      "reservationExpiresAt" = NULL
    WHERE o.id = p_order_id;

    RETURN true;
  EXCEPTION
    WHEN OTHERS THEN

      RAISE;
  END;
END;
$$;

-- The rule of withdrawal of each product asked, and where it comes from. A product has the rule of
-- its own; without one it takes the rule of the nearest category above it that has one (its own
-- category first, then each parent up the tree); without any it is allowed. source is product,
-- category (categoryId names it) or default. The one rule for every reader: the card of an admin,
-- the cart, the confirmation of an order, the mails. It runs as the owner and reads nothing but
-- the rule, so a buyer gets it for a product they cannot see in the catalog any more (one that was
-- taken out while it lay in their cart); a product that is not there gives no row. It checks no
-- actor on purpose: the rule is shown to everybody in the card of a product, and the function
-- returns nothing else.
CREATE OR REPLACE FUNCTION cartlify.product_withdrawals (p_product_ids integer[])
RETURNS TABLE ("productId" integer, rule cartlify."WithdrawalRule", source text, "categoryId" integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  WITH RECURSIVE up AS (
    SELECT p.id AS product_id, c.id AS category_id, c.withdrawal, c."parentId", 0 AS depth
    FROM cartlify.products AS p
    JOIN cartlify.categories AS c ON c.id = p."categoryId"
    WHERE p.id = ANY (p_product_ids)
    UNION ALL
    SELECT up.product_id, c.id, c.withdrawal, c."parentId", up.depth + 1
    FROM up
    JOIN cartlify.categories AS c ON c.id = up."parentId"
    WHERE up.depth < 100
  ),
  nearest AS (
    SELECT DISTINCT ON (u.product_id) u.product_id, u.category_id, u.withdrawal
    FROM up AS u
    WHERE u.withdrawal IS NOT NULL
    ORDER BY u.product_id, u.depth
  )
  SELECT
    p.id,
    COALESCE(p.withdrawal, n.withdrawal, 'allowed'::cartlify."WithdrawalRule"),
    CASE
      WHEN p.withdrawal IS NOT NULL THEN 'product'
      WHEN n.withdrawal IS NOT NULL THEN 'category'
      ELSE 'default'
    END,
    CASE WHEN p.withdrawal IS NULL THEN n.category_id END
  FROM cartlify.products AS p
  LEFT JOIN nearest AS n ON n.product_id = p.id
  WHERE p.id = ANY (p_product_ids);
$$;

-- Takes the unit price and the name from the variant and calculates the total price of an item
-- (before an insert or update). The price is the one the variant sells at now, never one from
-- the caller. The order must be one the actor can change: RLS hides foreign and confirmed orders
-- (ORDER_NOT_EDITABLE), a confirmed order seen by an admin refuses too (ORDER_ALREADY_CONFIRMED).
-- The rule of withdrawal of the product comes from the database too (product_withdrawals), never
-- from the caller. The confirmation fixes the price, the name and the rule, because items of a
-- confirmed order cannot change.
-- The tax of an item is written by the confirmation only (confirm_order, a step of the database):
-- one update that gives the rule and the unit price the rule leaves, before the order is confirmed.
-- The price may only come down, for a rule that takes no tax of the seller (the price of the
-- catalog is kept beside it), and the tax is the one the line holds, half up to the cent
-- (ORDER_TAX_INVALID). Any other write is of a cart: the price of the catalog, no tax.
CREATE OR REPLACE FUNCTION cartlify.order_items_before_ins_upd () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_confirmed boolean;
  v_price cartlify.product_variants.price%TYPE;
  v_name jsonb;
  v_deleted_at cartlify.product_variants."deletedAt"%TYPE;
BEGIN

  SELECT o."confirmed"
  INTO v_confirmed
  FROM cartlify.orders AS o
  WHERE o.id = NEW."orderId"
  FOR UPDATE;

  -- rls hides orders the actor cannot change (foreign or confirmed): treat as forbidden
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_EDITABLE'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_confirmed THEN
    RAISE EXCEPTION 'ORDER_ALREADY_CONFIRMED'
      USING ERRCODE = 'check_violation';
  END IF;

  -- unit price always comes from the variant, never from the caller: the price it sells at now
  SELECT cartlify.product_current_price(v."price", v."salePrice", v."saleEndsAt"),
         cartlify.variant_display_name(v.id),
         v."deletedAt"
  INTO v_price, v_name, v_deleted_at
  FROM cartlify.product_variants AS v
  WHERE v.id = NEW."variantId";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  -- a variant that is deleted (a product that is deleted takes its variants with it) goes into
  -- no order; an item that holds one since before the removal keeps it, the app drops such items
  -- when it reads the order
  IF v_deleted_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW."variantId" IS DISTINCT FROM OLD."variantId") THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  NEW."productName" := v_name;

  -- the rule of the product as it is now; a product that is not there leaves the default
  NEW."withdrawal" := COALESCE(
    (SELECT w.rule FROM cartlify.product_withdrawals(ARRAY[NEW."productId"]) AS w),
    'allowed'
  );

  IF current_user = 'cartlify_owner'
     AND TG_OP = 'UPDATE'
     AND OLD."taxRule" IS NULL
     AND NEW."taxRule" IS NOT NULL THEN
    IF NEW.quantity IS DISTINCT FROM OLD.quantity
       OR NEW."variantId" IS DISTINCT FROM OLD."variantId"
       OR NEW."unitPrice" IS NULL
       OR NEW."unitPrice" < 0
       OR NEW."unitPrice" > v_price
       OR (NEW."unitPrice" < v_price AND NEW."taxRule" NOT IN ('none', 'buyer_at_receipt'))
       OR NEW."taxAmount" IS DISTINCT FROM (
         CASE
           WHEN NEW."taxRate" IS NULL THEN 0
           ELSE round(NEW."unitPrice" * NEW.quantity * NEW."taxRate" / (100 + NEW."taxRate"), cartlify.money_digits())
         END
       ) THEN
      RAISE EXCEPTION 'ORDER_TAX_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    NEW."totalPrice" := NEW."unitPrice" * NEW."quantity";
    NEW."listUnitPrice" := CASE WHEN NEW."unitPrice" < v_price THEN v_price END;

    RETURN NEW;
  END IF;

  NEW."unitPrice" := v_price;
  NEW."totalPrice" := NEW."unitPrice" * NEW."quantity";
  NEW."taxRule" := NULL;
  NEW."taxCountry" := NULL;
  NEW."taxGroupId" := NULL;
  NEW."taxRate" := NULL;
  NEW."taxAmount" := NULL;
  NEW."listUnitPrice" := NULL;

  RETURN NEW;
  
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_before_ins_upd ON cartlify.order_items;

CREATE TRIGGER trg_order_items_before_ins_upd
BEFORE INSERT OR UPDATE ON cartlify.order_items FOR EACH ROW
EXECUTE FUNCTION cartlify.order_items_before_ins_upd ();

-- Recalculates the total of an order after its items change. Trigger function: runs as the
-- owner, the recalc function it calls is internal and closed for the app; it cannot be called
-- directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.order_items_after_mod () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
BEGIN

  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_order_id := NEW."orderId";
  ELSE
    v_order_id := OLD."orderId";
  END IF;

  PERFORM cartlify.recalc_order_total(v_order_id);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_after_mod ON cartlify.order_items;

CREATE TRIGGER trg_order_items_after_mod
AFTER INSERT OR UPDATE OR DELETE ON cartlify.order_items FOR EACH ROW
EXECUTE FUNCTION cartlify.order_items_after_mod ();

-- Guards the updates of an order. It stamps updatedAt, except for a change of the return status
-- alone. It owns deliveredAt (the step to delivered may give the day the carrier delivered): the step to
-- delivered stamps it, every other state has none, and what a statement writes there is
-- overwritten. Going back to unconfirmed (the payment was cancelled or the reservation ended)
-- makes the total the items again and forgets the term of the contract the confirmation kept;
-- the delivery is priced again at the next confirmation. A confirmed order keeps its owner and
-- its total (ORDER_CONFIRMED_CHANGE_FORBIDDEN). At the confirmation the delivery must be written
-- (ORDER_DELIVERY_REQUIRED) and the total becomes the items plus the delivery price.
CREATE OR REPLACE FUNCTION cartlify.orders_before_update () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_total cartlify.orders.total%TYPE;
  v_delivery_price numeric;
BEGIN
  -- prisma stamps updatedAt only in its own queries, the db functions (pay, confirm, cancel,
  -- expire) change orders too; the column holds utc time without a zone, as prisma writes it.
  -- Where the order stands as to its statements (refresh_return_state) is a summary, no change of
  -- the order: it keeps its time (a shipped order keeps the time it was sent, the alerts count
  -- from it)
  IF to_jsonb(NEW) - 'returnStatus' - 'pickupReadyAt' - 'pickupRemindedAt' - 'bouncedMails' - 'mailsReached' - 'statusMails' - 'updatedAt'
     = to_jsonb(OLD) - 'returnStatus' - 'pickupReadyAt' - 'pickupRemindedAt' - 'bouncedMails' - 'mailsReached' - 'statusMails' - 'updatedAt' THEN
    NEW."updatedAt" := OLD."updatedAt";
  ELSE
    NEW."updatedAt" := now() AT TIME ZONE 'UTC';
  END IF;

  -- the time of the delivery: the step to delivered stamps it, or keeps the moment given (the
  -- latest delivery of the parcels delivered, follow_order_parcels; the moment an admin gives for a
  -- pickup collected): not before the send of a parcel that reached the buyer or is on its way (one
  -- going back, back at the shop or lost reached nobody; paid, for a pickup), never of the future
  -- (ORDER_DELIVERED_AT_INVALID). No other step writes it, but the parcels of a delivered order
  -- dated anew (a delivery of the carrier over the one an admin marked, follow_order_parcels)
  IF NEW.status = 'delivered' AND (
    OLD.status IS DISTINCT FROM 'delivered'
    OR (
      current_user = 'cartlify_owner' AND NEW."deliveredAt" IS NOT NULL
      AND NEW."deliveredAt" IS DISTINCT FROM OLD."deliveredAt"
    )
  ) THEN
    IF NEW."deliveredAt" IS NULL THEN
      NEW."deliveredAt" := now() AT TIME ZONE 'UTC';
    ELSIF NEW."deliveredAt" > now() AT TIME ZONE 'UTC'
       OR NEW."deliveredAt" < COALESCE(
         (
           SELECT MAX(sh."shippedAt")
           FROM cartlify.order_shipments AS sh
           WHERE sh."orderId" = NEW.id AND sh."returnId" IS NULL
             AND sh.state NOT IN ('returning', 'returned', 'lost')
         ),
         NEW."paidAt"
       ) THEN
      RAISE EXCEPTION 'ORDER_DELIVERED_AT_INVALID' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status = 'delivered' THEN
    NEW."deliveredAt" := OLD."deliveredAt";
  ELSE
    NEW."deliveredAt" := NULL;
  END IF;

  -- a pickup ready at the shop (paid to shipped, or the step back of one marked handed over by
  -- mistake, delivered to shipped: ready again from that moment): when, for the reminder of the
  -- buyer and the refusal of a pickup nobody collects (decision 14 of the check of the logic,
  -- pickups.service.ts); any step away from shipped forgets the moment and the reminder
  IF OLD.status IN ('paid', 'delivered') AND NEW.status = 'shipped' THEN
    NEW."pickupReadyAt" := CASE
      WHEN EXISTS (
        SELECT 1 FROM cartlify.order_deliveries AS d
        WHERE d."orderId" = NEW.id AND d.method = 'pickup'
      ) THEN now() AT TIME ZONE 'UTC'
    END;
    NEW."pickupRemindedAt" := NULL;
  ELSIF NEW.status IS DISTINCT FROM 'shipped' THEN
    NEW."pickupReadyAt" := NULL;
    NEW."pickupRemindedAt" := NULL;
  END IF;

  -- the time of the last step back of the shipping (a pickup taken back to paid, delivered to
  -- shipped: a pickup an admin marked collected by mistake, an order a parcel of which is on its way
  -- again): only this trigger writes it; the bot leaves such an order to an admin
  IF (OLD.status::text, NEW.status::text) IN (('shipped', 'paid'), ('delivered', 'shipped')) THEN
    NEW."stepBackAt" := now() AT TIME ZONE 'UTC';
  ELSE
    NEW."stepBackAt" := OLD."stepBackAt";
  END IF;

  IF OLD."confirmed" AND NOT NEW."confirmed" THEN
    -- back to unconfirmed (the payment was cancelled or the reservation ended): the order is a
    -- cart again and costs what its items cost, the delivery is priced again at the next
    -- confirmation, which keeps the term of the contract in force then
    IF NEW."userId" IS DISTINCT FROM OLD."userId" THEN
      RAISE EXCEPTION 'ORDER_CONFIRMED_CHANGE_FORBIDDEN'
        USING ERRCODE = 'check_violation';
    END IF;

    NEW."withdrawalDays" := NULL;
    NEW."returnShippingPaidBy" := NULL;
    -- the box of the invoice stays as the buyer ticked it: a payment that comes after the
    -- reservation confirms the order the page was opened for, the next confirmation sets it anew

    SELECT COALESCE(SUM(oi."totalPrice"), 0)
    INTO v_total
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = OLD.id;

    NEW."total" := v_total;

    RETURN NEW;
  END IF;

  IF OLD."confirmed" THEN
    IF NEW."userId" IS DISTINCT FROM OLD."userId"
       OR NEW."total" IS DISTINCT FROM OLD."total"
    THEN
      RAISE EXCEPTION 'ORDER_CONFIRMED_CHANGE_FORBIDDEN'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  IF NOT OLD."confirmed" AND NEW."confirmed" THEN
    -- where the order goes must be written, with its price
    SELECT d."price"
    INTO v_delivery_price
    FROM cartlify.order_deliveries AS d
    WHERE d."orderId" = OLD.id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ORDER_DELIVERY_REQUIRED'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT COALESCE(SUM(oi."totalPrice"), 0)
    INTO v_total
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = OLD.id;

    NEW."total" := v_total + v_delivery_price;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_before_update ON cartlify.orders;

CREATE TRIGGER trg_orders_before_update
BEFORE UPDATE ON cartlify.orders FOR EACH ROW
EXECUTE FUNCTION cartlify.orders_before_update ();

-- The end of the period in which a buyer may withdraw from an order: the end of the last day, in
-- the time zone of the shop, of the days of the contract and the days of grace counted after the
-- day of the delivery (that day is not counted). The one rule of the end: the answers of the app
-- and the check of a statement both take it from here. The time is utc without a zone, as the
-- columns hold it; none for an order that is not delivered. A time zone the database does not
-- know is an error.
CREATE OR REPLACE FUNCTION cartlify.withdrawal_ends_at (
  p_delivered_at timestamp without time zone,
  p_days integer,
  p_grace_days integer,
  p_time_zone text
) RETURNS timestamp without time zone LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT CASE
    WHEN p_delivered_at IS NULL THEN NULL
    ELSE (
      (
        ((p_delivered_at AT TIME ZONE 'UTC') AT TIME ZONE p_time_zone)::date
        + (p_days + p_grace_days + 1)
      )::timestamp AT TIME ZONE p_time_zone
    ) AT TIME ZONE 'UTC' - interval '1 millisecond'
  END;
$$;

------------------------------------------------------------
-- REVIEWS AND VOTES
------------------------------------------------------------

-- Recalculates the up and down vote counters of a review from its votes. Internal: only the
-- review votes trigger calls it, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.recalc_review_votes (p_review_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_up integer;
  v_down integer;
BEGIN
  SELECT
    COUNT(*) FILTER (WHERE rv."action" = 'UP'),
    COUNT(*) FILTER (WHERE rv."action" = 'DOWN')
  INTO
    v_up,
    v_down
  FROM cartlify.review_votes AS rv
  WHERE rv."reviewId" = p_review_id;

  UPDATE cartlify.reviews AS r
  SET
    "upVotes" = COALESCE(v_up, 0),
    "downVotes" = COALESCE(v_down, 0)
  WHERE r.id = p_review_id;
END;
$$;

-- Guards a review before an update. The rating and the comment are filled in once: a try to
-- empty them keeps the old value, a try to change them is refused (REVIEW_RATING_UPDATE_FORBIDDEN,
-- REVIEW_COMMENT_UPDATE_FORBIDDEN). The author and the product never change.
CREATE OR REPLACE FUNCTION cartlify.reviews_lock_rating_and_keys () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."rating" IS NOT NULL AND NEW."rating" IS DISTINCT FROM OLD."rating" THEN
    IF NEW."rating" IS NULL THEN
      NEW."rating" := OLD."rating";
    ELSE
      RAISE EXCEPTION 'REVIEW_RATING_UPDATE_FORBIDDEN';
    END IF;
  END IF;

  IF NEW."userId" IS DISTINCT FROM OLD."userId" THEN
    RAISE EXCEPTION 'REVIEW_USER_CHANGE_FORBIDDEN';
  END IF;

  IF NEW."productId" IS DISTINCT FROM OLD."productId" THEN
    RAISE EXCEPTION 'REVIEW_PRODUCT_CHANGE_FORBIDDEN';
  END IF;

  IF (OLD."comment" IS NOT NULL AND btrim(OLD."comment") <> '')
    AND NEW."comment" IS DISTINCT FROM OLD."comment"
  THEN
    IF NEW."comment" IS NULL OR btrim(NEW."comment") = '' THEN
      NEW."comment" := OLD."comment";
    ELSE
      RAISE EXCEPTION 'REVIEW_COMMENT_UPDATE_FORBIDDEN';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_lock_rating_and_keys ON cartlify.reviews;

CREATE TRIGGER trg_reviews_lock_rating_and_keys
BEFORE UPDATE ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.reviews_lock_rating_and_keys ();

-- Refuses a new review or favorite for a product removed from the catalog (PRODUCT_NOT_FOUND);
-- what the product had before the removal stays (the app hides it). The same rule as the items
-- of an order (order_items_before_ins_upd).
CREATE OR REPLACE FUNCTION cartlify.refuse_removed_product () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM cartlify.products AS p
    WHERE p.id = NEW."productId"
      AND p."deletedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_refuse_removed_product ON cartlify.reviews;

CREATE TRIGGER trg_reviews_refuse_removed_product
BEFORE INSERT ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.refuse_removed_product ();

-- Refuses a new favorite for a variant taken out of sale (VARIANT_NOT_FOUND); a product that is
-- removed takes its variants with it, the rule above stays for the reviews.
CREATE OR REPLACE FUNCTION cartlify.refuse_removed_variant () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM cartlify.product_variants AS v
    WHERE v.id = NEW."variantId"
      AND v."deletedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_favorites_refuse_removed_variant ON cartlify.favorites;

CREATE TRIGGER trg_favorites_refuse_removed_variant
BEFORE INSERT ON cartlify.favorites FOR EACH ROW
EXECUTE FUNCTION cartlify.refuse_removed_variant ();

DROP TRIGGER IF EXISTS trg_favorites_refuse_removed_product ON cartlify.favorites;

CREATE TRIGGER trg_favorites_refuse_removed_product
BEFORE INSERT ON cartlify.favorites FOR EACH ROW
EXECUTE FUNCTION cartlify.refuse_removed_product ();

-- Recalculates the vote counters of a review after a vote is added, changed or removed. Trigger
-- function: runs as the owner, the recalc function it calls is internal and closed for the app;
-- it cannot be called directly, only the trigger fires it.
CREATE OR REPLACE FUNCTION cartlify.review_votes_after_mod () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_review_id integer;
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    v_review_id := NEW."reviewId";
  ELSE
    v_review_id := OLD."reviewId";
  END IF;

  PERFORM cartlify.recalc_review_votes(v_review_id);

  -- a vote moved to another review (only a script of the superuser can do it): both are recounted
  IF TG_OP = 'UPDATE' AND OLD."reviewId" IS DISTINCT FROM NEW."reviewId" THEN
    PERFORM cartlify.recalc_review_votes(OLD."reviewId");
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_review_votes_after_mod ON cartlify.review_votes;

CREATE TRIGGER trg_review_votes_after_mod
AFTER INSERT OR UPDATE OR DELETE ON cartlify.review_votes FOR EACH ROW
EXECUTE FUNCTION cartlify.review_votes_after_mod ();

------------------------------------------------------------
-- CHAT
------------------------------------------------------------

-- Guards a chat message before an update: only the read flag may change
-- (CHAT_MESSAGE_UPDATE_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.chat_messages_before_update () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'isRead') IS DISTINCT FROM (to_jsonb(OLD) - 'isRead') THEN
    RAISE EXCEPTION 'CHAT_MESSAGE_UPDATE_FORBIDDEN';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_chat_messages_before_update ON cartlify.chat_messages;

CREATE TRIGGER trg_chat_messages_before_update
BEFORE UPDATE ON cartlify.chat_messages FOR EACH ROW
EXECUTE FUNCTION cartlify.chat_messages_before_update ();

------------------------------------------------------------
-- PRICE CHANGE LOGS
------------------------------------------------------------

-- Writes a line of the price log of a variant. System function: runs as the owner, the app
-- writes no line straight into the table (db/03). Callable only by a signed-in admin or root
-- with an id, the line is in their name (PRICE_LOG_FORBIDDEN, PRICE_LOG_ACTOR_REQUIRED). A
-- change that changes nothing is no line.
-- p_event names what made the line (price.set, price.set_batch, price.bulk, price.sale_start,
-- price.sale_end), see src/config/journalEvents.ts. p_mode is how the change was given and
-- p_value is its size in that mode: the percent of the price or the amount of money, negative
-- for a change down. A line with an end (p_ends_at) is the start of a sale, from the price down
-- to the sale price (db/06); a sale taken off goes from the sale price back to the price.
CREATE OR REPLACE FUNCTION cartlify.log_variant_price_change (
  p_variant_id integer,
  p_old_price numeric,
  p_new_price numeric,
  p_mode cartlify."PriceChangeMode",
  p_value numeric,
  p_event text,
  p_ends_at timestamp DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor_id integer;
  v_product_id integer;
BEGIN
  IF NOT cartlify.is_admin() THEN
    RAISE EXCEPTION 'PRICE_LOG_FORBIDDEN';
  END IF;

  v_actor_id := cartlify.current_actor_id();

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'PRICE_LOG_ACTOR_REQUIRED';
  END IF;

  IF p_old_price IS NOT DISTINCT FROM p_new_price THEN
    RETURN;
  END IF;

  SELECT v."productId"
  INTO v_product_id
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  INSERT INTO cartlify."product_price_change_logs" (
    "productId",
    "variantId",
    "actorId",
    "oldPrice",
    "newPrice",
    "mode",
    "value",
    "endsAt",
    "event",
    "createdAt"
  )
  VALUES (
    v_product_id,
    p_variant_id,
    v_actor_id,
    p_old_price,
    p_new_price,
    p_mode,
    p_value,
    p_ends_at,
    p_event,
    (now() AT TIME ZONE 'UTC')
  );
END;
$$;

------------------------------------------------------------
-- ACCOUNT LOG
------------------------------------------------------------

-- Gives the lines of a deleted account the email the account has now (deleted+<id>@<domain of the
-- site>, the one its row of users keeps, nothing of the old address in it); the rest of a line
-- stays. Returns how many lines changed. System
-- function: runs as the owner, the row policies deny every other change of a log line, besides
-- the clean-ups (the data scripts of a superuser still clear the tables).
-- Callable by root, who deletes an account (trg_users_update_columns lets only root change an
-- email), or by the system (ACCOUNT_LOG_ANONYMIZE_FORBIDDEN),
-- and only for a deleted account (USER_NOT_DELETED).
CREATE OR REPLACE FUNCTION cartlify.anonymize_account_log (p_user_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email text;
  v_count integer;
BEGIN
  IF NOT cartlify.is_root() AND NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ACCOUNT_LOG_ANONYMIZE_FORBIDDEN';
  END IF;

  SELECT u.email
  INTO v_email
  FROM cartlify.users AS u
  WHERE u.id = p_user_id
    AND u."deletedAt" IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'USER_NOT_DELETED';
  END IF;

  UPDATE cartlify.account_log AS l
  SET email = v_email
  WHERE l."userId" = p_user_id
    AND l.email IS DISTINCT FROM v_email;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$$;

-- Writes a line of the account log: p_event is what happened (login.password,
-- login.failed_password, auth.logout, password.reset, two_factor.enable, ...; the list is
-- src/config/journalEvents.ts), p_meta what changed, an array of {field, old, new} objects or null
-- (ACCOUNT_LOG_META_NOT_ARRAY), the email and the role are the ones of the account now, the address
-- and the browser are those of the request (given, else those of the context of the transaction). System function: runs as the owner, because a line is
-- often written before anyone is signed in (a login, a failed one, a reset by the link of a mail).
-- Callable by the account itself, by a guest (the steps of a login) and by the system; nobody
-- writes the line of another account (ACCOUNT_LOG_FORBIDDEN). An unknown account writes nothing.
CREATE OR REPLACE FUNCTION cartlify.log_account_event (
  p_user_id integer,
  p_event text,
  p_meta jsonb,
  p_ip text,
  p_user_agent text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_owner(p_user_id)
     AND cartlify.current_actor_role() IS DISTINCT FROM 'GUEST'
     AND NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ACCOUNT_LOG_FORBIDDEN';
  END IF;

  IF p_meta IS NOT NULL AND jsonb_typeof(p_meta) <> 'array' THEN
    RAISE EXCEPTION 'ACCOUNT_LOG_META_NOT_ARRAY'
      USING HINT = 'expected an array of {field, old, new} objects';
  END IF;

  INSERT INTO cartlify.account_log (
    "userId", email, role, "ipAddress", "userAgent", "event", meta, "createdAt"
  )
  SELECT
    u.id, u.email, u.role,
    COALESCE(p_ip, nullif(current_setting('cartlify.request_ip', true), '')),
    COALESCE(p_user_agent, nullif(current_setting('cartlify.request_user_agent', true), '')),
    p_event, p_meta, now() AT TIME ZONE 'UTC'
  FROM cartlify.users AS u
  WHERE u.id = p_user_id;
END;
$$;

-- Counts a failed login on an email no account has: one line an hour (login.failed_unknown)
-- without the email and the address, its count goes up with each one. The count shows a guessing
-- of the addresses, the line names nobody. System function: runs as the owner; callable by a guest
-- (a login starts as one) and by the system (ACCOUNT_LOG_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.log_failed_login_unknown () RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF cartlify.current_actor_role() IS DISTINCT FROM 'GUEST' AND NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ACCOUNT_LOG_FORBIDDEN';
  END IF;

  INSERT INTO cartlify.account_log ("userId", email, role, "event", count, "createdAt")
  VALUES (NULL, NULL, NULL, 'login.failed_unknown', 1, now() AT TIME ZONE 'UTC')
  ON CONFLICT ("event", (date_trunc('hour', "createdAt"))) WHERE "userId" IS NULL
  DO UPDATE SET count = account_log.count + 1;
END;
$$;

-- The last login of an account: a line of a login (login.*, not a failed one) sets
-- users.lastLoginAt, which the list of the users shows; the log goes after its term, the time
-- stays. Runs as the owner, a buyer cannot change the column (trg_users_update_columns).
CREATE OR REPLACE FUNCTION cartlify.account_log_after_insert () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NEW."userId" IS NOT NULL
     AND NEW."event" LIKE 'login.%'
     AND NEW."event" NOT LIKE 'login.failed%' THEN
    UPDATE cartlify.users AS u
    SET "lastLoginAt" = NEW."createdAt"
    WHERE u.id = NEW."userId"
      AND (u."lastLoginAt" IS NULL OR u."lastLoginAt" < NEW."createdAt");
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_account_log_after_insert ON cartlify.account_log;

CREATE TRIGGER trg_account_log_after_insert
AFTER INSERT ON cartlify.account_log FOR EACH ROW
EXECUTE FUNCTION cartlify.account_log_after_insert ();

------------------------------------------------------------
-- ADMIN AUDIT LOG
------------------------------------------------------------

-- Writes a line of the admin audit log. p_event names what made the line, finer than the action
-- (product.update_batch, order.ship_bulk, ...), see src/config/journalEvents.ts. p_changes is an
-- array of {field, old, new} objects (ADMIN_AUDIT_CHANGES_NOT_ARRAY). Not a system function:
-- it runs with the rights of the caller, and the policy of the log (aal_insert, db/03) decides
-- who may write and in whose name.
CREATE OR REPLACE FUNCTION cartlify.log_admin_action (
  p_actor_id integer,
  p_actor_role cartlify."Role",
  p_entity_type cartlify."AuditEntityType",
  p_entity_id integer,
  p_action cartlify."AuditAction",
  p_event text,
  p_changes jsonb
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN

  IF p_changes IS NOT NULL AND jsonb_typeof(p_changes) <> 'array' THEN
    RAISE EXCEPTION 'ADMIN_AUDIT_CHANGES_NOT_ARRAY'
      USING HINT = 'expected an array of {field, old, new} objects';
  END IF;

  -- the address and the browser of the request the server does the work for, from the context of
  -- the transaction (empty without a request, the worker has none); no right, only a record
  INSERT INTO cartlify.admin_audit_log (
    "actorId",
    "actorRole",
    "entityType",
    "entityId",
    action,
    "event",
    meta,
    ip,
    "userAgent",
    "createdAt"
  )
  VALUES (
    p_actor_id,
    p_actor_role,
    p_entity_type,
    p_entity_id,
    p_action,
    p_event,
    p_changes,
    nullif(current_setting('cartlify.request_ip', true), ''),
    nullif(current_setting('cartlify.request_user_agent', true), ''),
    (now() AT TIME ZONE 'UTC')
  );
END;
$$;

-- The changes of a line of the admin log without the data of a person: the old and the new value of
-- each field that names or reaches a person (the photo, the words of a review, the contacts, the
-- recipient and the address of a delivery, the note, the parcel with its number and link) become
-- the word anonymized; the rest of the line (who did what, when, to which thing) stays. Internal
-- step of the guard and of the functions below, not callable by the app.
CREATE OR REPLACE FUNCTION cartlify.audit_meta_anonymized (p_meta jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_meta IS NULL OR jsonb_typeof(p_meta) <> 'array' THEN p_meta
    ELSE (
      SELECT COALESCE(
        jsonb_agg(
          CASE
            WHEN jsonb_typeof(x.change) = 'object'
              AND x.change ->> 'field' IN (
                'avatar', 'comment', 'email', 'name', 'phone', 'contactName', 'contactEmail',
                'description', 'recipientFirstName', 'recipientLastName', 'recipientPhone',
                'postalCode', 'city', 'street', 'house', 'apartment', 'note', 'shipment',
                'trackingNumber', 'trackingUrl'
              )
              THEN x.change
                || CASE
                  WHEN x.change ? 'old' AND jsonb_typeof(x.change -> 'old') <> 'null'
                    THEN jsonb_build_object('old', 'anonymized')
                  ELSE '{}'::jsonb
                END
                || CASE
                  WHEN x.change ? 'new' AND jsonb_typeof(x.change -> 'new') <> 'null'
                    THEN jsonb_build_object('new', 'anonymized')
                  ELSE '{}'::jsonb
                END
            ELSE x.change
          END
          ORDER BY x.n
        ),
        '[]'::jsonb
      )
      FROM jsonb_array_elements(p_meta) WITH ORDINALITY AS x (change, n)
    )
  END
$$;

-- The data of a deleted account in the lines of the admin log about it, at the deletion: its avatar
-- and what root changed of it (the lines of the account), the words of its reviews a moderator took
-- down (the lines of the reviews it wrote), the note of the staff on its chats of the support (the
-- lines of their close). The lines of its orders and statements follow the terms of the privacy
-- policy (cleanup_deleted_accounts_recipients, cleanup_return_personal). Returns how many lines
-- changed. System function: runs as the owner; callable by root, who deletes an account, or by the
-- system (ADMIN_AUDIT_ANONYMIZE_FORBIDDEN), and only for a deleted account (USER_NOT_DELETED).
CREATE OR REPLACE FUNCTION cartlify.anonymize_admin_audit_person (p_user_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT cartlify.is_root() AND NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ADMIN_AUDIT_ANONYMIZE_FORBIDDEN';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cartlify.users AS u WHERE u.id = p_user_id AND u."deletedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'USER_NOT_DELETED';
  END IF;

  UPDATE cartlify.admin_audit_log AS a
  SET meta = cartlify.audit_meta_anonymized(a.meta)
  WHERE (
      (a."entityType" = 'user' AND a."entityId" = p_user_id)
      OR (
        a."entityType" = 'review'
        AND a.meta @> jsonb_build_array(jsonb_build_object('field', 'userId', 'old', p_user_id))
      )
      OR (
        a."entityType" = 'chat'
        AND a.meta @> jsonb_build_array(jsonb_build_object('field', 'customerId', 'new', p_user_id))
      )
    )
    AND a.meta IS DISTINCT FROM cartlify.audit_meta_anonymized(a.meta);

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$$;

------------------------------------------------------------
-- RETURN LOG
------------------------------------------------------------

-- The changes of a line of the journal of the statements from a list of [field, new] or
-- [field, old, new]: a list of { field, old, new } in the same order, without the fields that say
-- nothing (a new value that is null or an empty list). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_step_meta (p_fields jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'field', f.value -> 0,
        'old', CASE WHEN jsonb_array_length(f.value) = 3 THEN f.value -> 1 END,
        'new', f.value -> -1
      )
      ORDER BY f.n
    ) FILTER (WHERE f.value -> -1 NOT IN ('null'::jsonb, '[]'::jsonb)),
    '[]'::jsonb
  )
  FROM jsonb_array_elements(p_fields) WITH ORDINALITY AS f (value, n)
$$;

-- Writes a line of the journal of the statements of return: a step of one statement (p_event, see
-- src/config/journalEvents.ts) and what it was (p_meta, a list of { field, old, new },
-- RETURN_LOG_CHANGES_NOT_ARRAY otherwise); returns its id. A step of several statements is a line
-- of each, with what happened to it. What another journal keeps is not copied: a movement of money
-- is named by its lines of the money journal (moneyLogIds), the goods that moved by the row of the
-- statement the stock journal names; the words of the buyer and the number of a parcel stay on the
-- statement and the parcel.
-- The author is who started the step: the actor of the context; in the context of the system, the
-- person it works for (cartlify.works_for, the id of an account the app sets for the transaction
-- after the context: the buyer of the order for the public form, the person whose step sends money
-- by itself), with the role of the account, or USER when the person is there as the buyer of the
-- order (cartlify.works_for_buyer); nobody when the system works by itself. These settings are a
-- record only: no policy and no right reads them, and the next context empties them. The address and
-- the browser of the request are kept in a line of the buyer only, the ones of an admin or root are
-- in the admin log. The id, the statement and the event of the line are added to the list of the
-- transaction (cartlify.return_steps), from which the app names the lines in the line of the action
-- in the admin or the system log. Internal step: runs with the rights of the caller, and the policy
-- of the journal (return_log_insert_owner, db/03) lets only the functions that run as the owner
-- write; the app has no execute right (db/01). Every function that takes a step of a statement calls
-- it in the same transaction.
CREATE OR REPLACE FUNCTION cartlify.log_return_step (
  p_return_id integer,
  p_event text,
  p_meta jsonb
) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_id    integer;
  v_actor integer := cartlify.current_actor_id();
  v_role  cartlify."Role";
  v_for   text := current_setting('cartlify.works_for', true);
BEGIN
  IF p_meta IS NULL OR jsonb_typeof(p_meta) <> 'array' THEN
    RAISE EXCEPTION 'RETURN_LOG_CHANGES_NOT_ARRAY'
      USING HINT = 'expected an array of {field, old, new} objects';
  END IF;

  IF v_actor IS NOT NULL THEN
    v_role := cartlify.current_actor_role();
  ELSIF cartlify.is_system() AND v_for ~ '^[1-9][0-9]{0,9}$' THEN
    SELECT
      u.id,
      CASE
        WHEN current_setting('cartlify.works_for_buyer', true) = 'true' THEN 'USER'::cartlify."Role"
        ELSE u.role
      END
    INTO v_actor, v_role
    FROM cartlify.users AS u
    WHERE u.id = v_for::bigint;
  END IF;

  -- the id first: a buyer does not read the journal, so the insert cannot give it back
  v_id := nextval(pg_get_serial_sequence('cartlify.return_log', 'id'));

  INSERT INTO cartlify.return_log (
    id, "returnId", "actorId", "actorRole", event, meta, ip, "userAgent", "createdAt"
  )
  VALUES (
    v_id,
    p_return_id,
    v_actor,
    v_role,
    p_event,
    p_meta,
    CASE WHEN v_role = 'USER' THEN nullif(current_setting('cartlify.request_ip', true), '') END,
    CASE WHEN v_role = 'USER' THEN nullif(current_setting('cartlify.request_user_agent', true), '') END,
    now() AT TIME ZONE 'UTC'
  );

  PERFORM set_config(
    'cartlify.return_steps',
    (
      COALESCE(nullif(current_setting('cartlify.return_steps', true), ''), '[]')::jsonb
      || jsonb_build_array(jsonb_build_object('id', v_id, 'returnId', p_return_id, 'event', p_event))
    )::text,
    true
  );

  RETURN v_id;
END;
$$;

------------------------------------------------------------
-- SYSTEM LOG
------------------------------------------------------------

-- Writes a line of the system log: what the automation did by itself. p_source names it
-- (stripe.webhook, worker.order_timeout, ...), p_event what happened, p_meta is an array of
-- {field, old, new} objects (SYSTEM_LOG_META_NOT_ARRAY), and why; a failed action has p_outcome
-- failed and its code. A refused request from outside is log_system_rejection
-- (SYSTEM_LOG_OUTCOME_INVALID). Not a system function: it runs with the rights of the caller, the
-- policy of the log (system_log_insert, db/03) lets only the system write.
CREATE OR REPLACE FUNCTION cartlify.log_system_action (
  p_source text,
  p_entity_type cartlify."AuditEntityType",
  p_entity_id integer,
  p_action cartlify."AuditAction",
  p_event text,
  p_meta jsonb,
  p_outcome cartlify."SystemOutcome",
  p_error_code text
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_meta IS NOT NULL AND jsonb_typeof(p_meta) <> 'array' THEN
    RAISE EXCEPTION 'SYSTEM_LOG_META_NOT_ARRAY'
      USING HINT = 'expected an array of {field, old, new} objects';
  END IF;

  IF p_outcome = 'rejected' THEN
    RAISE EXCEPTION 'SYSTEM_LOG_OUTCOME_INVALID';
  END IF;

  INSERT INTO cartlify.system_log (
    source, "entityType", "entityId", action, "event", meta, outcome, "errorCode", "createdAt"
  )
  VALUES (
    p_source, p_entity_type, p_entity_id, p_action, p_event, p_meta, p_outcome, p_error_code,
    now() AT TIME ZONE 'UTC'
  );
END;
$$;

-- Counts a request from outside the system refused (a wrong signature, an unknown event): one line
-- an hour for a source, an event and a code, its count goes up with each one, so a flood of them
-- is seen and the table does not grow with it. System function: runs as the owner, who keeps the
-- count of the line; callable by the system only (SYSTEM_LOG_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.log_system_rejection (
  p_source text,
  p_entity_type cartlify."AuditEntityType",
  p_event text,
  p_error_code text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'SYSTEM_LOG_FORBIDDEN';
  END IF;

  INSERT INTO cartlify.system_log (
    source, "entityType", action, "event", outcome, "errorCode", count, "createdAt"
  )
  VALUES (
    p_source, p_entity_type, 'INCOMING_REJECTED', p_event, 'rejected', p_error_code, 1,
    now() AT TIME ZONE 'UTC'
  )
  ON CONFLICT (
    source, "event", (COALESCE("errorCode", '')), (date_trunc('hour', "createdAt"))
  ) WHERE outcome = 'rejected'
  DO UPDATE SET count = system_log.count + 1;
END;
$$;

------------------------------------------------------------
-- PERSON ACCESS LOG
------------------------------------------------------------

-- An admin or root saw the data of a person in a card: p_place is what (profile, order, return,
-- chat, account_log, ...) and p_item_id its id, if it has one. One line a day for the admin and
-- the person; a thing seen again the same day adds nothing, a new one is added at the end of the
-- items with its time. System function: runs as the owner, the actor comes from the context, so
-- nobody writes in the name of another; callable by a signed-in admin or root only
-- (PERSON_ACCESS_LOG_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.log_person_access_card (
  p_person_id integer,
  p_place text,
  p_item_id integer
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor integer := cartlify.current_actor_id();
  v_role cartlify."Role" := cartlify.current_actor_role();
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_item jsonb;
BEGIN
  IF v_actor IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'ROOT') THEN
    RAISE EXCEPTION 'PERSON_ACCESS_LOG_FORBIDDEN';
  END IF;

  v_item := jsonb_build_object('place', p_place, 'id', p_item_id, 'at', to_jsonb(v_now));

  INSERT INTO cartlify.person_access_log (
    "actorId", "actorRole", kind, day, "personId", items, "createdAt"
  )
  VALUES (v_actor, v_role, 'card', v_now::date, p_person_id, jsonb_build_array(v_item), v_now)
  ON CONFLICT ("actorId", "personId", day) DO UPDATE
  SET items = person_access_log.items || jsonb_build_array(v_item)
  WHERE NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(person_access_log.items) AS e
    WHERE e ->> 'place' = p_place
      AND e -> 'id' = COALESCE(to_jsonb(p_item_id), 'null'::jsonb)
  );
END;
$$;

-- An admin or root saw a list or the result of a search with people in it: p_place is the list
-- (users, orders, returns, ...), p_filter the filter without the page and the order, p_search the
-- text searched (kept apart: it is emptied when an account it found is deleted), p_filter_key the
-- key of the filter and the text (the server makes it), p_person_ids the people of the page. One
-- line a day for the admin, the list and the filter; the people of another page are added at the
-- end, each once. System function: runs as the owner, the actor comes from the context; callable by
-- a signed-in admin or root only (PERSON_ACCESS_LOG_FORBIDDEN).
CREATE OR REPLACE FUNCTION cartlify.log_person_access_list (
  p_place text,
  p_filter jsonb,
  p_search text,
  p_filter_key text,
  p_person_ids integer[]
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor integer := cartlify.current_actor_id();
  v_role cartlify."Role" := cartlify.current_actor_role();
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_ids integer[];
BEGIN
  IF v_actor IS NULL OR v_role IS NULL OR v_role NOT IN ('ADMIN', 'ROOT') THEN
    RAISE EXCEPTION 'PERSON_ACCESS_LOG_FORBIDDEN';
  END IF;

  -- each person once, in the order of the page
  v_ids := ARRAY(
    SELECT x.id
    FROM unnest(COALESCE(p_person_ids, '{}'::integer[])) WITH ORDINALITY AS x (id, n)
    WHERE x.id IS NOT NULL
    GROUP BY x.id
    ORDER BY min(x.n)
  );

  INSERT INTO cartlify.person_access_log (
    "actorId", "actorRole", kind, day, place, filter, search, "filterKey", "personIds", "createdAt"
  )
  VALUES (
    v_actor, v_role, 'list', v_now::date, p_place, p_filter, p_search, p_filter_key, v_ids, v_now
  )
  ON CONFLICT ("actorId", place, "filterKey", day) DO UPDATE
  SET "personIds" = person_access_log."personIds" || ARRAY(
    SELECT x.id
    FROM unnest(v_ids) WITH ORDINALITY AS x (id, n)
    WHERE NOT (x.id = ANY (person_access_log."personIds"))
    ORDER BY x.n
  )
  WHERE NOT (v_ids <@ person_access_log."personIds");
END;
$$;

-- Empties the text searched in the lines of the lists whose people include an account deleted now
-- (an email or a phone typed by an admin may be the one of the person); the kind of the filter and
-- the people stay. Returns how many lines changed. System function: runs as the owner; callable by
-- root, who deletes an account, or by the system (PERSON_ACCESS_LOG_ANONYMIZE_FORBIDDEN), and only
-- for a deleted account (USER_NOT_DELETED).
CREATE OR REPLACE FUNCTION cartlify.anonymize_person_access_search (p_user_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT cartlify.is_root() AND NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'PERSON_ACCESS_LOG_ANONYMIZE_FORBIDDEN';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cartlify.users AS u WHERE u.id = p_user_id AND u."deletedAt" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'USER_NOT_DELETED';
  END IF;

  UPDATE cartlify.person_access_log AS l
  SET search = NULL
  WHERE p_user_id = ANY (l."personIds")
    AND l.search IS NOT NULL;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN v_count;
END;
$$;

------------------------------------------------------------
-- MIGRATION AND MAINTENANCE
------------------------------------------------------------

-- Removes the tokens used or ended more than p_keep_days ago: a renewal of a session adds a row
-- each time and closes the one before, and the links of the mails stay after they are used. A
-- token used lately stays, because a renewed token coming back is how a theft is seen. Returns
-- how many rows went. Runs with the rights of the caller (the admin context may delete tokens
-- anyway). Callable only by the system (USER_TOKENS_CLEANUP_FORBIDDEN), meant for a periodic
-- task: SELECT cartlify.cleanup_user_tokens(30);
CREATE OR REPLACE FUNCTION cartlify.cleanup_user_tokens (p_keep_days integer) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_before  timestamp;
  v_removed integer;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'USER_TOKENS_CLEANUP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_keep_days IS NULL OR p_keep_days < 1 THEN
    RAISE EXCEPTION 'USER_TOKENS_CLEANUP_KEEP_DAYS_INVALID' USING ERRCODE = '22023';
  END IF;

  v_before := (now() AT TIME ZONE 'UTC') - make_interval(days => p_keep_days);

  DELETE FROM cartlify.user_tokens AS t
  WHERE t."usedAt" < v_before
     OR t."expiresAt" < v_before;

  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END;
$$;

-- The terms of the journals: each removes its lines older than p_keep_days (the value of its
-- JOURNAL_*_KEEP_DAYS; no value, no call), the access log by the day of a line, the others by the
-- time of it; the log of prices keeps the lines the lowest price before a sale still needs. The
-- money and the stock journals and the consents have no such function: they are
-- the books and the proof, kept for good. Returns how many lines went. System functions: they run
-- as the owner, the policies let nobody else remove a line; callable by the system only
-- (JOURNAL_CLEANUP_FORBIDDEN), with a term of a day or more (JOURNAL_KEEP_DAYS_INVALID).
-- Meant for a periodic task: SELECT cartlify.cleanup_admin_audit_log(3650);
CREATE OR REPLACE FUNCTION cartlify.journal_cleanup_since (p_keep_days integer) RETURNS timestamp LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'JOURNAL_CLEANUP_FORBIDDEN';
  END IF;

  IF p_keep_days IS NULL OR p_keep_days < 1 THEN
    RAISE EXCEPTION 'JOURNAL_KEEP_DAYS_INVALID';
  END IF;

  RETURN (now() AT TIME ZONE 'UTC') - make_interval(days => p_keep_days);
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_admin_audit_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_count integer;
BEGIN
  DELETE FROM cartlify.admin_audit_log AS l WHERE l."createdAt" < v_since;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_account_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_count integer;
BEGIN
  DELETE FROM cartlify.account_log AS l WHERE l."createdAt" < v_since;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_system_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_count integer;
BEGIN
  DELETE FROM cartlify.system_log AS l WHERE l."createdAt" < v_since;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_return_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_count integer;
BEGIN
  DELETE FROM cartlify.return_log AS l WHERE l."createdAt" < v_since;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_person_access_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_count integer;
BEGIN
  DELETE FROM cartlify.person_access_log AS l WHERE l.day < v_since::date;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- The lowest price before a sale (Omnibus) is read from this log (lowestPriorPrice of
-- productSaleSteps.helper.ts) from the line that tells the state the 30 days before the sale began
-- with: the start of a sale still on then, else the last change before them. That history is state
-- the law asks for, so the term keeps it whatever it is (docs/journals.md): for each variant the
-- lines of the last 30 days (SALE_PRIOR_PRICE_DAYS of productSale.helper.ts) stay, and so do the
-- lines from the earliest one a day of them may start from on: the last change before the 30 days,
-- and the start of each sale written before them that ends after they began
CREATE OR REPLACE FUNCTION cartlify.cleanup_price_change_log (p_keep_days integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_since  timestamp := cartlify.journal_cleanup_since(p_keep_days);
  v_window timestamp := (now() AT TIME ZONE 'UTC') - interval '30 days';
  v_count  integer;
BEGIN
  -- a variant with no line before the 30 days loses nothing; LEAST passes over a null
  WITH kept AS (
    SELECT b."variantId",
           LEAST(max(b."createdAt"), min(b."createdAt") FILTER (WHERE b."endsAt" > v_window)) AS since
    FROM cartlify.product_price_change_logs AS b
    WHERE b."createdAt" < v_window
    GROUP BY b."variantId"
  )
  DELETE FROM cartlify.product_price_change_logs AS l
  USING kept AS k
  WHERE l."variantId" = k."variantId"
    AND l."createdAt" < v_since
    AND l."createdAt" < k.since;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Retention: how long the shop keeps what it needs no longer. The functions below empty the
-- address and the browser of old logins and of closed statements of return, make the personal
-- data of closed statements and of the recipients of the orders of deleted accounts anonymous,
-- remove the favorites and the chats of guests who stopped coming, and the chats of accounts
-- deleted long ago; three more clear what the newsletters leave (a request to subscribe that was
-- never confirmed, the proof of the consent of an ended subscription with its journal, the mails of
-- a campaign that ended). The time each kind of data is kept is in the privacy policy of the shop
-- (legal_documents, kind privacy, one column of days for each): a row is kept for the SHORTER of
-- the term of the version in force when the data was collected and the term of the version in force
-- now, and cleaned a day before the term ends, so a task that runs once a day never cleans late
-- (a term of one day cleans at once). Without a published policy nothing is cleaned. Each function
-- is the work of the system (the admin context without a user id), meant for a periodic task, e.g.
-- SELECT * FROM cartlify.cleanup_guest_data(). The ones that run as the owner reach the rows
-- through narrow policies (db/03) and the guards of the tables (db/05).

-- The moment the cleanups count from, utc as the columns keep it. Only the system may ask
-- (RETENTION_CLEANUP_FORBIDDEN). Internal.
CREATE OR REPLACE FUNCTION cartlify.retention_now () RETURNS timestamp LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'RETENTION_CLEANUP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN now() AT TIME ZONE 'UTC';
END;
$$;

-- The days of a kind of data in a version of the privacy policy, by the name of its column
-- (RETENTION_FIELD_INVALID for any other). Internal.
CREATE OR REPLACE FUNCTION cartlify.retention_days_of (
  p_field text,
  p_policy cartlify.legal_documents
) RETURNS integer LANGUAGE plpgsql IMMUTABLE
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  RETURN CASE p_field
    WHEN 'retentionLoginAddressesDays' THEN p_policy."retentionLoginAddressesDays"
    WHEN 'retentionGuestDataDays' THEN p_policy."retentionGuestDataDays"
    WHEN 'retentionDeletedChatsDays' THEN p_policy."retentionDeletedChatsDays"
    WHEN 'retentionReturnAddressesDays' THEN p_policy."retentionReturnAddressesDays"
    WHEN 'retentionReturnPersonalDays' THEN p_policy."retentionReturnPersonalDays"
    WHEN 'retentionRecipientDays' THEN p_policy."retentionRecipientDays"
    WHEN 'retentionNewsletterConsentDays' THEN p_policy."retentionNewsletterConsentDays"
    WHEN 'retentionNewsletterRecipientsDays' THEN p_policy."retentionNewsletterRecipientsDays"
    WHEN 'retentionTaxDocumentsDays' THEN p_policy."retentionTaxDocumentsDays"
    WHEN 'retentionUnverifiedAccountsDays' THEN p_policy."retentionUnverifiedAccountsDays"
    WHEN 'retentionBlockedEmailsDays' THEN p_policy."retentionBlockedEmailsDays"
    ELSE NULL
  END;
END;
$$;

-- The days to keep data collected at a time: the shorter of the term of the version in force then
-- (the newest version published by then) and the term of the version in force now. None when no
-- policy is published, and for a data collected before the first version only the version in force
-- now counts. Internal.
CREATE OR REPLACE FUNCTION cartlify.retention_days (p_field text, p_collected timestamp) RETURNS integer LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now  cartlify.legal_documents;
  v_then cartlify.legal_documents;
  v_a    integer;
  v_b    integer;
BEGIN
  IF p_field NOT IN (
    'retentionLoginAddressesDays', 'retentionGuestDataDays', 'retentionDeletedChatsDays',
    'retentionReturnAddressesDays', 'retentionReturnPersonalDays', 'retentionRecipientDays',
    'retentionNewsletterConsentDays', 'retentionNewsletterRecipientsDays',
    'retentionTaxDocumentsDays', 'retentionUnverifiedAccountsDays', 'retentionBlockedEmailsDays'
  ) THEN
    RAISE EXCEPTION 'RETENTION_FIELD_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT d.* INTO v_now
  FROM cartlify.legal_documents AS d
  WHERE d.kind = 'privacy'
  ORDER BY d.version DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_a := cartlify.retention_days_of (p_field, v_now);

  SELECT d.* INTO v_then
  FROM cartlify.legal_documents AS d
  WHERE d.kind = 'privacy' AND d."createdAt" <= p_collected
  ORDER BY d.version DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN v_a;
  END IF;

  v_b := cartlify.retention_days_of (p_field, v_then);

  RETURN LEAST(v_a, v_b);
END;
$$;

-- The shortest term a kind of data has in any version: no row younger than it (less the day in
-- hand) is ever due, so the cleanups skip them without asking the policy for each. None without a
-- policy. Internal.
CREATE OR REPLACE FUNCTION cartlify.retention_floor (p_field text) RETURNS integer LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_floor integer;
BEGIN
  SELECT min(cartlify.retention_days_of (p_field, d)) INTO v_floor
  FROM cartlify.legal_documents AS d
  WHERE d.kind = 'privacy';

  RETURN v_floor;
END;
$$;

-- Whether data collected at p_collected is due for the cleanup: its term, a day in hand, has passed
-- since p_since (the time the term counts from). False without a policy. Internal.
CREATE OR REPLACE FUNCTION cartlify.retention_due (
  p_field text,
  p_collected timestamp,
  p_since timestamp,
  p_now timestamp
) RETURNS boolean LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_days integer := cartlify.retention_days (p_field, p_collected);
BEGIN
  RETURN v_days IS NOT NULL AND p_since + make_interval(days => v_days - 1) <= p_now;
END;
$$;

-- Empties the address and the browser of the lines of the account log whose term has passed; the
-- line stays as history (what happened, when, to which account with which role). Returns how many
-- lines it emptied.
CREATE OR REPLACE FUNCTION cartlify.cleanup_account_log_addresses () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionLoginAddressesDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE cartlify.account_log AS l
  SET
    "ipAddress" = NULL,
    "userAgent" = NULL
  WHERE l."createdAt" <= v_now - make_interval(days => v_floor - 1)
    AND (l."ipAddress" IS NOT NULL OR l."userAgent" IS NOT NULL)
    AND cartlify.retention_due ('retentionLoginAddressesDays', l."createdAt", l."createdAt", v_now);

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Removes the favorites and the chats of guests who have not come for as long as the term: a guest
-- is gone when the newest of their favorites and chat messages is older. A guest who came lately
-- keeps all of it, an old favorite too; the messages go with their chats. A chat handed over to a
-- statement still open stays with it, as erase_person_data keeps it (item 2 after the last round of
-- the logic), and goes once the statement is closed. Returns how many favorites and chats went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_guest_data () RETURNS TABLE (
  removed_favorites integer,
  removed_chats integer
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now    timestamp := cartlify.retention_now();
  v_floor  integer := cartlify.retention_floor ('retentionGuestDataDays');
  v_guests uuid[];
BEGIN
  removed_favorites := 0;
  removed_chats := 0;

  IF v_floor IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT coalesce(array_agg(idle.g), '{}')
  INTO v_guests
  FROM (
    SELECT a.g
    FROM (
      SELECT f."guestId" AS g, f."createdAt" AS at
      FROM cartlify.favorites AS f
      WHERE f."userId" IS NULL AND f."guestId" IS NOT NULL
      UNION ALL
      SELECT t."guestId", t."lastMessageAt"
      FROM cartlify.chat_threads AS t
      WHERE t."userId" IS NULL AND t."guestId" IS NOT NULL
    ) AS a
    GROUP BY a.g
    HAVING max(a.at) <= v_now - make_interval(days => v_floor - 1)
       AND cartlify.retention_due ('retentionGuestDataDays', max(a.at), max(a.at), v_now)
  ) AS idle;

  -- a guest who came back since the list was made keeps what they made: everything the list saw is
  -- older than the line the term draws, what they made now is not
  DELETE FROM cartlify.favorites AS f
  WHERE f."userId" IS NULL AND f."guestId" = ANY (v_guests)
    AND f."createdAt" <= v_now - make_interval(days => v_floor - 1);
  GET DIAGNOSTICS removed_favorites = ROW_COUNT;

  DELETE FROM cartlify.chat_threads AS t
  WHERE t."userId" IS NULL AND t."guestId" = ANY (v_guests)
    AND t."lastMessageAt" <= v_now - make_interval(days => v_floor - 1)
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.returns AS r WHERE r.id = t."closeReturnId" AND r."closedAt" IS NULL
    );
  GET DIAGNOSTICS removed_chats = ROW_COUNT;

  RETURN NEXT;
END;
$$;

-- Makes anonymous the accounts registered and never confirmed for as long as the term counts from
-- the registration: the email someone wrote (maybe of another person), a name and a password go the
-- way a deletion takes them (the email deleted+<id> on the domain of the site, p_domain, the name
-- Guest, no password, no phone, deletedAt), their sessions end, their subscriptions end, the lines of
-- the journals about them lose their data. An account with an order (a cart too) is its owner's and
-- stays. A blocked one goes the same way (decision 5 of the third check): the block and its reason
-- stay, the note of root goes, and the keyed hash of its address the block wrote keeps the address
-- closed for its own term (cleanup_blocked_emails, counted from now); one without the hash stays (its
-- address would come free). The domain is no term: the server gives the one of the site. Returns how
-- many went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_unverified_accounts (p_domain text) RETURNS TABLE (
  removed_accounts integer
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionUnverifiedAccountsDays');
  v_id    integer;
BEGIN
  removed_accounts := 0;

  IF COALESCE(btrim(p_domain), '') = '' THEN
    RAISE EXCEPTION 'RETENTION_DOMAIN_REQUIRED' USING ERRCODE = '22023';
  END IF;

  IF v_floor IS NULL THEN
    RETURN NEXT;
    RETURN;
  END IF;

  FOR v_id IN
    SELECT u.id
    FROM cartlify.users AS u
    WHERE u.role = 'USER'::cartlify."Role" AND u."isVerified" = false AND u."deletedAt" IS NULL
      AND (u."blockedAt" IS NULL OR u."blockedEmailHash" IS NOT NULL)
      AND u."createdAt" <= v_now - make_interval(days => v_floor - 1)
      AND cartlify.retention_due ('retentionUnverifiedAccountsDays', u."createdAt", u."createdAt", v_now)
      AND NOT EXISTS (SELECT 1 FROM cartlify.orders AS o WHERE o."userId" = u.id)
    ORDER BY u.id
    FOR UPDATE OF u SKIP LOCKED
  LOOP
    DELETE FROM cartlify.user_tokens AS t WHERE t."userId" = v_id;
    PERFORM cartlify.newsletter_end_for_account (v_id);

    UPDATE cartlify.users AS u
    SET email = 'deleted+' || v_id || '@' || lower(btrim(p_domain)),
      "passwordHash" = NULL,
      "authProvider" = 'LOCAL',
      "providerSub" = NULL,
      "deletedAt" = v_now,
      name = 'Guest',
      "avatarUrl" = NULL,
      "publicId" = NULL,
      locale = NULL,
      phone = NULL,
      "blockNote" = NULL
    WHERE u.id = v_id;

    PERFORM cartlify.anonymize_account_log (v_id);
    PERFORM cartlify.anonymize_admin_audit_person (v_id);
    PERFORM cartlify.anonymize_person_access_search (v_id);

    removed_accounts := removed_accounts + 1;
  END LOOP;

  RETURN NEXT;
END;
$$;

-- Removes the chats, with their messages, of the accounts deleted as long ago as the term; a
-- deletion keeps them for a while (an admin may still need the conversation). The term counts from
-- the deletion. A chat handed over to a statement still open stays with it, as erase_person_data
-- keeps it, and goes once the statement is closed. Returns how many chats went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_deleted_accounts_chats () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionDeletedChatsDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM cartlify.chat_threads AS t
  USING cartlify.users AS u
  WHERE u.id = t."userId"
    AND u."deletedAt" IS NOT NULL
    AND u."deletedAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionDeletedChatsDays', t."createdAt", u."deletedAt", v_now)
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.returns AS r WHERE r.id = t."closeReturnId" AND r."closedAt" IS NULL
    );

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Empties the address and the browser of the statements of return named: the statement stays
-- whole. The journals go with it: the lines of the buyer in the journal of the statements, and the
-- lines of the stock log and of the money journal that the buyer or the form caused for the
-- statement (the request was theirs) lose the address and the browser too, the lines of the admins
-- keep theirs. Returns how many statements had an address or a browser. Internal: the cleanup of
-- the term (cleanup_return_addresses) and the erasure root makes on the word of the person
-- (erase_person_data) call it; it runs as the owner they run as.
CREATE OR REPLACE FUNCTION cartlify.return_addresses_clear (p_ids integer[]) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE cartlify.returns AS r
  SET
    ip = NULL,
    "userAgent" = NULL
  WHERE r.id = ANY (p_ids)
    AND (r.ip IS NOT NULL OR r."userAgent" IS NOT NULL);

  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- the lines a journal still keeps of the request of the buyer or of the form for such a statement
  -- (a line in the name of the buyer, or of the system for the form), also of a statement emptied
  -- before
  UPDATE cartlify.return_log AS l
  SET
    ip = NULL,
    "userAgent" = NULL
  WHERE l."returnId" = ANY (p_ids)
    AND (l.ip IS NOT NULL OR l."userAgent" IS NOT NULL);

  UPDATE cartlify.stock_log AS l
  SET
    ip = NULL,
    "userAgent" = NULL
  FROM cartlify.return_items AS i
  WHERE l."returnItemId" = i.id
    AND i."returnId" = ANY (p_ids)
    AND l."actorRole" IS DISTINCT FROM 'ADMIN'
    AND l."actorRole" IS DISTINCT FROM 'ROOT'
    AND (l.ip IS NOT NULL OR l."userAgent" IS NOT NULL);

  UPDATE cartlify.money_log AS l
  SET
    ip = NULL,
    "userAgent" = NULL
  WHERE l."returnId" = ANY (p_ids)
    AND l."actorRole" IS DISTINCT FROM 'ADMIN'
    AND l."actorRole" IS DISTINCT FROM 'ROOT'
    AND (l.ip IS NOT NULL OR l."userAgent" IS NOT NULL);

  RETURN v_count;
END;
$$;

-- Empties the address and the browser of the closed statements of return whose term has passed
-- (return_addresses_clear). The term counts from the closing of the statement. Returns how many
-- statements it emptied.
CREATE OR REPLACE FUNCTION cartlify.cleanup_return_addresses () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionReturnAddressesDays');
  v_ids   integer[];
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  SELECT coalesce(array_agg(r.id), ARRAY[]::integer[])
  INTO v_ids
  FROM cartlify.returns AS r
  WHERE r."closedAt" IS NOT NULL
    AND r."closedAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionReturnAddressesDays', r."createdAt", r."closedAt", v_now);

  RETURN cartlify.return_addresses_clear (v_ids);
END;
$$;

-- Makes the personal data of the statements of return named anonymous: the name and the email of
-- the statement become the made-up ones the copy of prod has (Recipient Customer,
-- return+<id>@example.com), the words of the buyer, the link of the parcel and the note of the root
-- go, the number of the parcel is made up, the notes of the rows (the reason money was lowered) and
-- the notes of the lines of the money journal of the statement (the way money was sent outside the
-- app, with the way back paid back) become made up, and the words of the provider about a failed
-- transfer go. The notes in the lines of the statement in the journal of the statements, and in the
-- lines of the admin log that name it (a decision on what held its order), become the word
-- anonymized. The money, the goods, the dates and the reasons stay: the reports stand on them, and
-- the lines of the money journal and the tax documents are what the law keeps. Internal: the cleanup
-- of the term (cleanup_return_personal) and the erasure root makes on the word of the person
-- (erase_person_data) call it, with closed statements only; it runs as the owner they run as.
CREATE OR REPLACE FUNCTION cartlify.return_personal_clear (p_ids integer[]) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_ids integer[] := p_ids;
BEGIN
  UPDATE cartlify.returns AS r
  SET
    "contactName" = 'Recipient Customer',
    "contactEmail" = 'return+' || r.id || '@example.com',
    description = NULL,
    "closeNote" = CASE WHEN r."closeNote" IS NOT NULL THEN 'Cleared' END
  WHERE r.id = ANY (v_ids);

  UPDATE cartlify.return_log AS l
  SET meta = cartlify.audit_meta_anonymized(l.meta)
  WHERE l."returnId" = ANY (v_ids)
    AND l.meta IS DISTINCT FROM cartlify.audit_meta_anonymized(l.meta);

  -- the lines of the admin log that name these statements (the note of a decision on what held the
  -- order, the link of a chat)
  UPDATE cartlify.admin_audit_log AS a
  SET meta = cartlify.audit_meta_anonymized(a.meta)
  FROM cartlify.returns AS r
  WHERE r.id = ANY (v_ids)
    AND a."entityType" = 'order'
    AND a."entityId" = r."orderId"
    AND a.meta @> jsonb_build_array(jsonb_build_object('field', 'returnId', 'new', r.id))
    AND a.meta IS DISTINCT FROM cartlify.audit_meta_anonymized(a.meta);

  UPDATE cartlify.order_shipments AS sh
  SET
    "trackingNumber" = CASE WHEN sh."trackingNumber" IS NOT NULL THEN 'R' || sh."returnId" END,
    "trackingUrl" = NULL
  WHERE sh."returnId" = ANY (v_ids) AND sh.direction = 'to_shop'
    AND (sh."trackingUrl" IS NOT NULL OR sh."trackingNumber" IS DISTINCT FROM 'R' || sh."returnId");

  UPDATE cartlify.return_items AS i
  SET "amountNote" = 'Lowered by the shop'
  WHERE i."returnId" = ANY (v_ids) AND i."amountNote" IS NOT NULL;

  UPDATE cartlify.money_log AS l
  SET
    note = CASE
      WHEN l.note IS NULL THEN NULL
      WHEN l.event IN ('money.received', 'money.correction') THEN 'Received outside the app'
      ELSE 'Sent outside the app'
    END,
    "failureText" = NULL
  WHERE l."returnId" = ANY (v_ids)
    AND (l.note IS NOT NULL OR l."failureText" IS NOT NULL);
END;
$$;

-- Makes the personal data of the closed statements of return anonymous once their term has passed
-- (return_personal_clear). So do, by the same term from the moment the line was written, the notes
-- of the money outside the app tied to no statement: a refund of a late payment, made by hand or a
-- compensation that root sent another way. The term counts from the closing of the statement.
-- Returns how many statements it made anonymous.
CREATE OR REPLACE FUNCTION cartlify.cleanup_return_personal () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionReturnPersonalDays');
  v_ids   integer[];
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  SELECT coalesce(array_agg(r.id), ARRAY[]::integer[])
  INTO v_ids
  FROM cartlify.returns AS r
  WHERE r."closedAt" IS NOT NULL
    AND r."closedAt" <= v_now - make_interval(days => v_floor - 1)
    AND r."contactEmail" <> 'return+' || r.id || '@example.com'
    AND cartlify.retention_due ('retentionReturnPersonalDays', r."createdAt", r."closedAt", v_now);

  PERFORM cartlify.return_personal_clear (v_ids);

  -- the money of a refund of a late payment, made by hand or a compensation that root sent another
  -- way, and what the buyer gave back for a share of money already with them: its note is kept for
  -- the same term, from the moment the line was written (a statement it is tied to keeps its own
  -- term above)
  UPDATE cartlify.money_log AS l
  SET note = CASE WHEN l.event = 'money.received' THEN 'Received outside the app' ELSE 'Sent outside the app' END
  WHERE (
      (l.event = 'money.outside' AND l.purpose IN ('late_payment', 'hand', 'compensation'))
      OR (l.event = 'money.received' AND l.purpose IN ('hand', 'dispute'))
    )
    AND l."returnId" IS NULL
    AND l.note IS NOT NULL
    AND l.note NOT IN ('Sent outside the app', 'Received outside the app')
    AND l."createdAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionReturnPersonalDays', l."createdAt", l."createdAt", v_now);

  RETURN cardinality(v_ids);
END;
$$;

-- Root erases, on the word of a person without an account (a guest, a person whose account is
-- deleted, a person who wrote the public form from an address of no account), what the shop keeps
-- of them before the terms of the privacy policy end, the same way the cleanups of the terms do:
--   the statements of return found by the email of their contact (p_email, trimmed and in lower
--   case) or the one statement named (p_return_id) lose their personal data and their addresses
--   (return_personal_clear, return_addresses_clear); a statement still open keeps them, it is being
--   worked and its mails go to its contact: it is counted as open, and erased later the same way;
--   the chats of a guest go with their messages, and the favorites of that guest (cleanup_guest_data):
--   the chats handed over to the statements found and every other chat of the same guest, or the
--   chat named (p_chat_id) with every chat of its guest; a chat of a deleted account named, or
--   handed over to a statement found, goes with every chat of that account, and so do the favorites
--   of the guest. A chat handed over to a statement still open stays with it (item 11 of the last
--   round of the logic): it is counted as kept, and goes when root asks again once the statement is
--   closed; the other chats of its guest go now (item 2 after the last round of the logic).
-- What the law keeps stays: the lines of the money journal (their notes are made up, as the cleanup
-- makes them) and the tax documents with their buyer (cleanup_tax_document_buyers empties it after
-- its own term). Exactly one of the three keys (PERSON_ERASE_KEY_INVALID). An email of a live
-- account, a statement whose contact is the email of a live account, a chat of a live account are
-- data of a person with an account (PERSON_HAS_ACCOUNT): the person deletes the account, or root
-- deletes it. RETURN_NOT_FOUND, CHAT_NOT_FOUND for a key that names nothing. Root only, with an
-- account (PERSON_ERASE_FORBIDDEN). Returns how many statements it made anonymous, how many it left
-- because they are open, how many chats and favorites went, how many chats it kept for the open
-- statements. Repeated, it erases nothing more.
CREATE OR REPLACE FUNCTION cartlify.erase_person_data (
  p_email text,
  p_return_id integer,
  p_chat_id uuid
) RETURNS TABLE (
  erased_returns integer,
  open_returns integer,
  removed_chats integer,
  removed_favorites integer,
  kept_chats integer
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email   text := lower(btrim(p_email));
  v_ids     integer[] := ARRAY[]::integer[];
  v_closed  integer[];
  v_guests  uuid[];
  v_users   integer[];
  v_chat    record;
BEGIN
  IF NOT cartlify.is_root () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'PERSON_ERASE_FORBIDDEN';
  END IF;

  IF (CASE WHEN COALESCE(v_email, '') <> '' THEN 1 ELSE 0 END)
     + (CASE WHEN p_return_id IS NOT NULL THEN 1 ELSE 0 END)
     + (CASE WHEN p_chat_id IS NOT NULL THEN 1 ELSE 0 END) <> 1 THEN
    RAISE EXCEPTION 'PERSON_ERASE_KEY_INVALID' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(v_email, '') <> '' THEN
    IF EXISTS (
      SELECT 1 FROM cartlify.users AS u
      WHERE lower(u.email) = v_email AND u."deletedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'PERSON_HAS_ACCOUNT';
    END IF;

    SELECT coalesce(array_agg(r.id ORDER BY r.id), ARRAY[]::integer[])
    INTO v_ids
    FROM cartlify.returns AS r
    WHERE lower(r."contactEmail") = v_email;
  ELSIF p_return_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM cartlify.returns AS r WHERE r.id = p_return_id) THEN
      RAISE EXCEPTION 'RETURN_NOT_FOUND';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM cartlify.returns AS r
      JOIN cartlify.users AS u ON lower(u.email) = lower(r."contactEmail")
      WHERE r.id = p_return_id AND u."deletedAt" IS NULL
    ) THEN
      RAISE EXCEPTION 'PERSON_HAS_ACCOUNT';
    END IF;

    v_ids := ARRAY[p_return_id];
  ELSE
    SELECT t."userId", t."guestId", (u.id IS NOT NULL AND u."deletedAt" IS NULL) AS live
    INTO v_chat
    FROM cartlify.chat_threads AS t
    LEFT JOIN cartlify.users AS u ON u.id = t."userId"
    WHERE t.id = p_chat_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'CHAT_NOT_FOUND';
    END IF;

    IF v_chat.live THEN
      RAISE EXCEPTION 'PERSON_HAS_ACCOUNT';
    END IF;
  END IF;

  -- the statements are taken in the order of their ids, as every step on a statement takes them
  PERFORM 1 FROM cartlify.returns AS r WHERE r.id = ANY (v_ids) ORDER BY r.id FOR UPDATE;

  SELECT
    coalesce(array_agg(r.id ORDER BY r.id) FILTER (WHERE r."closedAt" IS NOT NULL), ARRAY[]::integer[]),
    count(*) FILTER (WHERE r."closedAt" IS NULL)::integer,
    count(*) FILTER (
      WHERE r."closedAt" IS NOT NULL AND r."contactEmail" <> 'return+' || r.id || '@example.com'
    )::integer
  INTO v_closed, open_returns, erased_returns
  FROM cartlify.returns AS r
  WHERE r.id = ANY (v_ids);

  PERFORM cartlify.return_personal_clear (v_closed);
  PERFORM cartlify.return_addresses_clear (v_closed);

  -- whose chats go: the guest or the deleted account of the chat named, or of the chats handed over
  -- to the statements found, open or closed
  SELECT
    coalesce(array_agg(DISTINCT t."guestId") FILTER (WHERE t."userId" IS NULL AND t."guestId" IS NOT NULL), ARRAY[]::uuid[]),
    coalesce(array_agg(DISTINCT t."userId") FILTER (WHERE u."deletedAt" IS NOT NULL), ARRAY[]::integer[])
  INTO v_guests, v_users
  FROM cartlify.chat_threads AS t
  LEFT JOIN cartlify.users AS u ON u.id = t."userId"
  WHERE t.id = p_chat_id OR t."closeReturnId" = ANY (v_ids);

  -- a chat handed over to a statement still open stays with it
  DELETE FROM cartlify.chat_threads AS t
  WHERE ((t."userId" IS NULL AND t."guestId" = ANY (v_guests)) OR t."userId" = ANY (v_users))
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.returns AS r WHERE r.id = t."closeReturnId" AND r."closedAt" IS NULL
    );
  GET DIAGNOSTICS removed_chats = ROW_COUNT;

  SELECT count(*)::integer
  INTO kept_chats
  FROM cartlify.chat_threads AS t
  JOIN cartlify.returns AS r ON r.id = t."closeReturnId" AND r."closedAt" IS NULL
  WHERE r.id = ANY (v_ids)
    OR (t."userId" IS NULL AND t."guestId" = ANY (v_guests))
    OR t."userId" = ANY (v_users);

  DELETE FROM cartlify.favorites AS f
  WHERE f."userId" IS NULL AND f."guestId" = ANY (v_guests);
  GET DIAGNOSTICS removed_favorites = ROW_COUNT;

  RETURN NEXT;
END;
$$;

-- Makes the recipient of the orders of deleted accounts anonymous once the term has passed: the
-- name, the phone, the address and the note of the delivery become made up (Recipient Customer,
-- +10000000000, City, Street, 0). The country, the method and the price stay. An order that is
-- paid or on its way, and one with an open statement of return, keeps its recipient: it is still
-- being worked. So does a delivered order while its period of withdrawal may run (the days of its
-- contract and the longest grace a shop sets, 30 days, with a day more for the zone of the shop):
-- the public form asks for the name of the recipient, and a deleted account keeps the right. The
-- term counts from the deletion of the account for the rest. Returns how many deliveries it made
-- anonymous.
-- Empties the copy of the buyer in the tax documents whose term has passed, counted from the
-- document (retentionTaxDocumentsDays of the privacy policy, the shorter of the version in force
-- then and now): the document stays with its number, its lines and its sums, the buyer is {}
-- (tax_documents_append_only lets the owner do only that). Nothing without a published policy.
-- Returns how many documents it emptied.
CREATE OR REPLACE FUNCTION cartlify.cleanup_tax_document_buyers () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionTaxDocumentsDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE cartlify.tax_documents AS d
  SET buyer = '{}'::jsonb
  WHERE d.buyer <> '{}'::jsonb
    AND d."createdAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionTaxDocumentsDays', d."createdAt", d."createdAt", v_now);

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION cartlify.cleanup_deleted_accounts_recipients () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionRecipientDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE cartlify.order_deliveries AS d
  SET
    "recipientFirstName" = 'Recipient',
    "recipientLastName" = 'Customer',
    "recipientPhone" = '+10000000000',
    "postalCode" = NULL,
    city = CASE WHEN d.method IN ('manual', 'carrier') THEN 'City' END,
    street = CASE WHEN d.method IN ('manual', 'carrier') THEN 'Street' END,
    house = CASE WHEN d.method IN ('manual', 'carrier') THEN '0' END,
    apartment = NULL,
    note = NULL
  FROM cartlify.orders AS o
  JOIN cartlify.users AS u ON u.id = o."userId"
  WHERE o.id = d."orderId"
    AND u."deletedAt" IS NOT NULL
    AND u."deletedAt" <= v_now - make_interval(days => v_floor - 1)
    AND o.status NOT IN ('paid', 'shipped')
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.returns AS r WHERE r."orderId" = o.id AND r."closedAt" IS NULL
    )
    AND (
      o."deliveredAt" IS NULL
      OR o."deliveredAt" + make_interval(days => COALESCE(o."withdrawalDays", 14) + 32) <= v_now
    )
    AND NOT (
      d."recipientFirstName" = 'Recipient'
      AND d."recipientLastName" = 'Customer'
      AND d."recipientPhone" = '+10000000000'
      AND d.note IS NULL
      AND d.apartment IS NULL
      AND d."postalCode" IS NULL
      AND (d.method = 'pickup' OR (d.city = 'City' AND d.street = 'Street' AND d.house = '0'))
    )
    AND cartlify.retention_due ('retentionRecipientDays', o."createdAt", u."deletedAt", v_now);

  GET DIAGNOSTICS v_count = ROW_COUNT;

  -- the lines of the admin log about the orders of deleted accounts whose recipient is anonymous
  -- (the recipient, the address and the note corrected, the parcels with their numbers)
  UPDATE cartlify.admin_audit_log AS a
  SET meta = cartlify.audit_meta_anonymized(a.meta)
  FROM cartlify.order_deliveries AS d
  JOIN cartlify.orders AS o ON o.id = d."orderId"
  JOIN cartlify.users AS u ON u.id = o."userId"
  WHERE a."entityType" = 'order'
    AND a."entityId" = d."orderId"
    AND u."deletedAt" IS NOT NULL
    AND d."recipientFirstName" = 'Recipient'
    AND d."recipientLastName" = 'Customer'
    AND d."recipientPhone" = '+10000000000'
    AND a.meta IS DISTINCT FROM cartlify.audit_meta_anonymized(a.meta);

  -- the labels of the parcels of the delivery provider (files with the name, the address and the
  -- phone of the recipient) and the numbers of their boxes at the carrier go with the recipient:
  -- of every order whose recipient is anonymous
  UPDATE cartlify.order_shipments AS s
  SET "labelUrl" = NULL
  FROM cartlify.order_deliveries AS d
  WHERE d."orderId" = s."orderId"
    AND s."returnId" IS NULL
    AND s."labelUrl" IS NOT NULL
    AND d."recipientFirstName" = 'Recipient'
    AND d."recipientLastName" = 'Customer'
    AND d."recipientPhone" = '+10000000000';

  UPDATE cartlify.shipment_boxes AS b
  SET "labelUrl" = NULL, "trackingNumber" = NULL
  FROM cartlify.order_shipments AS s
  JOIN cartlify.order_deliveries AS d ON d."orderId" = s."orderId"
  WHERE s.id = b."shipmentId"
    AND (b."labelUrl" IS NOT NULL OR b."trackingNumber" IS NOT NULL)
    AND d."recipientFirstName" = 'Recipient'
    AND d."recipientLastName" = 'Customer'
    AND d."recipientPhone" = '+10000000000';

  RETURN v_count;
END;
$$;

-- Removes the requests to subscribe that were not confirmed in time: the link of the mail works for
-- three days (confirmExpiresAt), and a request whose deadline has passed is ended (expired), then
-- its lines of the journal and its row go (the guard of the journal lets a line go only with an
-- ended subscription). Nothing of it is kept, nobody agreed to anything, so this cleanup has no
-- term in the privacy policy and works without one. A request that is confirmed, or asked again
-- (a new deadline), meanwhile is not taken: the update waits for its row and looks at it again.
-- Returns how many requests went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_newsletter_pending () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_ids   integer[];
  v_count integer;
BEGIN
  WITH ended AS (
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      status = 'ended',
      "confirmHash" = NULL,
      "confirmExpiresAt" = NULL,
      "endedAt" = v_now,
      "endReason" = 'expired',
      "updatedAt" = v_now
    WHERE s.status = 'pending' AND s."confirmExpiresAt" <= v_now
    RETURNING s.id
  )
  SELECT coalesce(array_agg(e.id), ARRAY[]::integer[]) INTO v_ids FROM ended AS e;

  DELETE FROM cartlify.newsletter_subscription_events AS e WHERE e."subscriptionId" = ANY (v_ids);

  DELETE FROM cartlify.newsletter_subscriptions AS s WHERE s.id = ANY (v_ids);

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Removes the proof of the consent of the subscriptions that ended long ago: an ended subscription,
-- or one stopped by a bounce, with its journal and its mails (the rows of recipients go with it).
-- The term counts from the end of the subscription; the data was collected when it was made, so the
-- version of the policy in force then counts too. A subscription in force, paused or waiting is
-- never taken. Returns how many subscriptions went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_newsletter_consent () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionNewsletterConsentDays');
  v_ids   integer[];
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  SELECT coalesce(array_agg(s.id), ARRAY[]::integer[])
  INTO v_ids
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.status IN ('ended', 'stopped_bounce')
    AND s."endedAt" <= v_now - make_interval(days => v_floor - 1)
    AND cartlify.retention_due ('retentionNewsletterConsentDays', s."createdAt", s."endedAt", v_now);

  DELETE FROM cartlify.newsletter_subscription_events AS e WHERE e."subscriptionId" = ANY (v_ids);

  DELETE FROM cartlify.newsletter_subscriptions AS s
  WHERE s.id = ANY (v_ids) AND s.status IN ('ended', 'stopped_bounce');

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Removes the rows of the mails of the campaigns that ended (finished, stopped or cancelled) once
-- their term has passed; the campaign with its totals, the subscriptions and their journals stay. A
-- campaign that is scheduled or sending has not ended, its mails are kept. The term counts from the
-- end of the campaign (the finish, the stop or the cancellation); the data was collected when the
-- rows were made, so the version in force then counts too. The rows of one campaign are made at
-- once, so the policy is asked once for each campaign and moment, not for each mail. Returns how
-- many rows went.
CREATE OR REPLACE FUNCTION cartlify.cleanup_newsletter_recipients () RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := cartlify.retention_now();
  v_floor integer := cartlify.retention_floor ('retentionNewsletterRecipientsDays');
  v_count integer;
BEGIN
  IF v_floor IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM cartlify.newsletter_recipients AS r
  USING (
    SELECT g."campaignId", g.collected
    FROM (
      SELECT
        m."campaignId",
        m."createdAt" AS collected,
        coalesce(c."finishedAt", c."stoppedAt", c."cancelledAt") AS ended
      FROM cartlify.newsletter_recipients AS m
      JOIN cartlify.newsletter_campaigns AS c ON c.id = m."campaignId"
      WHERE c.status IN ('finished', 'stopped', 'cancelled')
        AND coalesce(c."finishedAt", c."stoppedAt", c."cancelledAt") <= v_now - make_interval(days => v_floor - 1)
      GROUP BY m."campaignId", m."createdAt", c."finishedAt", c."stoppedAt", c."cancelledAt"
    ) AS g
    WHERE cartlify.retention_due ('retentionNewsletterRecipientsDays', g.collected, g.ended, v_now)
  ) AS due
  WHERE r."campaignId" = due."campaignId" AND r."createdAt" = due.collected;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Moves the data of a guest to the account of a user who has just signed in: the favorites (a
-- variant the user has already is dropped) and the chats. Every guest chat becomes a chat of the user;
-- an open guest chat is closed, with its counters and its request for an admin cleared, when
-- the user has an open chat already or it is not the newest open guest chat; the newest one stays
-- open otherwise. Nothing happens for an
-- empty guest or user id. System function: runs as the owner, a user cannot see or change guest
-- rows. Callable only by the user who has just signed in (user, admin or root), and only for
-- themselves (GUEST_MIGRATION_FORBIDDEN). Guest rows are reached through the narrow *_owner
-- policies in db/03, no session flag is involved.
CREATE OR REPLACE FUNCTION cartlify.migrate_guest_data_to_user (p_guest_id uuid, p_user_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF cartlify.current_actor_role() IS NULL
     OR cartlify.current_actor_role() NOT IN ('USER', 'ADMIN', 'ROOT')
     OR cartlify.current_actor_id() IS DISTINCT FROM p_user_id
  THEN
    RAISE EXCEPTION 'GUEST_MIGRATION_FORBIDDEN';
  END IF;

  IF p_guest_id IS NULL OR p_user_id IS NULL THEN
    RETURN;
  END IF;

  -- FAVORITES: remove conflicts (user already has same variant)
  DELETE FROM cartlify.favorites f
  WHERE f."guestId" = p_guest_id
    AND EXISTS (
      SELECT 1
      FROM cartlify.favorites u
      WHERE u."userId" = p_user_id
        AND u."variantId" = f."variantId"
    );

  -- FAVORITES: migrate guest -> user
  UPDATE cartlify.favorites
  SET "userId"  = p_user_id,
      "guestId" = NULL
  WHERE "guestId" = p_guest_id;

-- CHAT THREADS: every guest thread becomes a thread of the user; an open one is closed when the
-- user has an open thread already or it is not the newest open guest thread
WITH selected_open_guest_thread AS (
  SELECT
    id
  FROM
    cartlify.chat_threads
  WHERE
    "guestId" = p_guest_id
    AND status = 'open'
  ORDER BY
    "lastMessageAt" DESC
  LIMIT
    1
),
existing_open_user_thread AS (
  SELECT
    id
  FROM
    cartlify.chat_threads
  WHERE
    "userId" = p_user_id
    AND status = 'open'
  LIMIT
    1
)
UPDATE cartlify.chat_threads t
SET
  "userId" = p_user_id,
  "guestId" = NULL,
  status = CASE
    WHEN t.status = 'open'
      AND (
        EXISTS (
          SELECT
            1
          FROM
            existing_open_user_thread
        )
        OR t.id <> COALESCE(
          (
            SELECT
              id
            FROM
              selected_open_guest_thread
          ),
          t.id
        )
      )
    THEN 'closed'::cartlify."ChatStatus"
    ELSE t.status
  END,
  "unreadCount" = CASE
    WHEN t.status = 'open'
      AND (
        EXISTS (
          SELECT
            1
          FROM
            existing_open_user_thread
        )
        OR t.id <> COALESCE(
          (
            SELECT
              id
            FROM
              selected_open_guest_thread
          ),
          t.id
        )
      )
    THEN 0
    ELSE t."unreadCount"
  END,
  "adminRequestedAt" = CASE
    WHEN t.status = 'open'
      AND (
        EXISTS (
          SELECT
            1
          FROM
            existing_open_user_thread
        )
        OR t.id <> COALESCE(
          (
            SELECT
              id
            FROM
              selected_open_guest_thread
          ),
          t.id
        )
      )
    THEN NULL
    ELSE t."adminRequestedAt"
  END,
  "adminUnreadSince" = CASE
    WHEN t.status = 'open'
      AND (
        EXISTS (
          SELECT
            1
          FROM
            existing_open_user_thread
        )
        OR t.id <> COALESCE(
          (
            SELECT
              id
            FROM
              selected_open_guest_thread
          ),
          t.id
        )
      )
    THEN NULL
    ELSE t."adminUnreadSince"
  END,
  "closedAt" = CASE
    WHEN t.status = 'open'
      AND (
        EXISTS (
          SELECT
            1
          FROM
            existing_open_user_thread
        )
        OR t.id <> COALESCE(
          (
            SELECT
              id
            FROM
              selected_open_guest_thread
          ),
          t.id
        )
      )
    THEN now() AT TIME ZONE 'UTC'
    ELSE t."closedAt"
  END,
  "updatedAt" = (now() AT TIME ZONE 'UTC')
WHERE
  t."guestId" = p_guest_id;
END;
$$;

------------------------------------------------------------
-- LEGAL DOCUMENTS AND CONSENTS
------------------------------------------------------------

-- The sha256 of the text of each language of a legal text (docs/languages.md): what a consent in
-- that language was given to.
CREATE OR REPLACE FUNCTION cartlify.legal_hashes_of (p_content jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    jsonb_object_agg(e.key, encode(sha256(convert_to(e.value, 'UTF8')), 'hex')),
    '{}'::jsonb
  )
  FROM jsonb_each_text(p_content) AS e;
$$;

-- True for the sha256 of a legal text: one of 64 hex signs for each language of the text, no other
-- (db/06, legal_documents_version_chk).
CREATE OR REPLACE FUNCTION cartlify.legal_hashes_valid (p_content jsonb, p_sha256 jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(p_sha256) = 'object'
    AND p_sha256 = cartlify.legal_hashes_of(p_content)
    AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(p_sha256) AS e WHERE e.value !~ '^[0-9a-f]{64}$');
$$;

-- Sets what the database owns in a new version of a legal text (the terms, the contract or the
-- privacy policy): the next number of its kind, the sha256 of its text and the time, whatever
-- the row says. Two versions published at once wait for each other (an advisory lock of the
-- kind), and a version waits for the consents being written to its kind and for the orders being
-- confirmed (confirm_order). It is dated when it got that lock, not when its transaction began,
-- so every consent to the version before it comes earlier.
CREATE OR REPLACE FUNCTION cartlify.legal_documents_before_insert () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.legal_documents:' || NEW.kind::text));

  NEW.version := coalesce(
    (SELECT max(d.version) FROM cartlify.legal_documents AS d WHERE d.kind = NEW.kind),
    0
  ) + 1;
  NEW.sha256 := cartlify.legal_hashes_of(NEW.content);
  NEW."createdAt" := clock_timestamp() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_legal_documents_before_insert ON cartlify.legal_documents;

CREATE TRIGGER trg_legal_documents_before_insert
BEFORE INSERT ON cartlify.legal_documents FOR EACH ROW
EXECUTE FUNCTION cartlify.legal_documents_before_insert ();

-- Checks and completes a new consent. It is to the terms or to the contract, never to the privacy
-- policy, which only informs (LEGAL_DOCUMENT_NOT_ACCEPTABLE). It must be to the version in force
-- of its kind, a newer version refuses it (LEGAL_DOCUMENT_NOT_CURRENT). The address and the
-- browser are the ones of the request (cartlify.request_ip, cartlify.request_user_agent, set with
-- the context), not what the row says. It holds the lock of its kind shared until it commits: a
-- version published meanwhile waits for it, and one published before it is seen here. It is
-- dated when it is written.
CREATE OR REPLACE FUNCTION cartlify.legal_acceptances_before_insert () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_kind cartlify."LegalDocumentKind";
BEGIN
  SELECT d.kind INTO v_kind FROM cartlify.legal_documents AS d WHERE d.id = NEW."documentId";

  IF v_kind = 'privacy' THEN
    RAISE EXCEPTION 'LEGAL_DOCUMENT_NOT_ACCEPTABLE' USING ERRCODE = '23514';
  END IF;

  IF v_kind IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('cartlify.legal_documents:' || v_kind::text));
  END IF;

  IF v_kind IS NOT NULL AND EXISTS (
    SELECT 1 FROM cartlify.legal_documents AS d
    WHERE d.kind = v_kind AND d.version > (
      SELECT o.version FROM cartlify.legal_documents AS o WHERE o.id = NEW."documentId"
    )
  ) THEN
    RAISE EXCEPTION 'LEGAL_DOCUMENT_NOT_CURRENT' USING ERRCODE = '23514';
  END IF;

  NEW.ip := nullif(current_setting('cartlify.request_ip', true), '');
  NEW."userAgent" := nullif(current_setting('cartlify.request_user_agent', true), '');
  NEW."createdAt" := clock_timestamp() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_legal_acceptances_before_insert ON cartlify.legal_acceptances;

CREATE TRIGGER trg_legal_acceptances_before_insert
BEFORE INSERT ON cartlify.legal_acceptances FOR EACH ROW
EXECUTE FUNCTION cartlify.legal_acceptances_before_insert ();

------------------------------------------------------------
-- UPDATE GUARDS
------------------------------------------------------------

-- The policies of db/03 say who may update a row; the triggers below say what the update may
-- change, comparing NEW with OLD. A policy that read the old row again by a subquery saw the
-- version from the start of the statement: an update that waited for the lock of the row and then
-- changed the version another transaction left (a view of a product while it is paid for)
-- looked as if it changed what the other one did, and failed with 42501. OLD is the version the
-- update changes.
--
-- Each trigger keeps the branches of the policies of its table: the update passes when one of
-- them lets it. A refusal is <TABLE>_UPDATE_FORBIDDEN with the code 42501.
--
-- The functions run as the role of the statement, not as the owner: current_user tells an update
-- of the app (cartlify_app) from a step of the database (cartlify_owner, a security definer
-- function). A superuser (a data script by hand) is not checked, as rls does not check it either.
--
-- Each trigger is named to run after the other before-update triggers of its table, so it checks
-- the row they leave. Most guards list the changed columns (v_changed) with an expression, not
-- with a function (those of user_tokens and chat_threads compare the columns one by one): the app has no execute right on internal functions.

-- Guard of users: the owner changes its own row but not its email, role, verification or
-- deletion (the one exception: an unverified LOCAL account taken over by an OAuth provider);
-- root changes anything; the steps of the database verify an email or remove an avatar, and reset
-- a language that was turned off (locale emptied, nothing else).
-- The counts of the avatars and the reviews taken away and the time of the last login are kept by
-- the database alone (remove_user_avatar, reviews_after_delete, account_log_after_insert), root
-- included.
-- The rights of an admin (canManageNewsletters, to run the newsletters; canManageMoney, to handle
-- the money the way root does) are the columns nobody changes by a statement of their own, root
-- included: each is set and taken off by its function of the database that works for root (it runs
-- as the owner: newsletter_set_manager, money_set_manager), and both go off by themselves when the
-- role stops being ADMIN (trg_users_clear_admin_rights, which runs before this guard and leaves the
-- columns off). A new account never has them either (trg_users_insert_columns).
CREATE OR REPLACE FUNCTION cartlify.users_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF NEW."canManageNewsletters" IS DISTINCT FROM OLD."canManageNewsletters"
     AND NOT (current_user = 'cartlify_owner' AND cartlify.is_root())
     AND NOT (OLD."canManageNewsletters" AND NOT NEW."canManageNewsletters" AND NEW.role <> 'ADMIN') THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW."canManageMoney" IS DISTINCT FROM OLD."canManageMoney"
     AND NOT (current_user = 'cartlify_owner' AND cartlify.is_root())
     AND NOT (OLD."canManageMoney" AND NOT NEW."canManageMoney" AND NEW.role <> 'ADMIN') THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- the block of an account is root's alone (decision 17 of the check of the logic): the person never
  -- lets themselves in again. The hash of the address of a blocked account is written by the block
  -- (root) and emptied by root letting it in again or, once it is deleted, by the cleanup of its term
  -- (cleanup_blocked_emails). The cleanup of the accounts never confirmed takes the note of root
  -- with the rest of the person (cleanup_unverified_accounts), the block stays
  IF (NEW."blockedAt", NEW."blockReason", NEW."blockNote")
       IS DISTINCT FROM (OLD."blockedAt", OLD."blockReason", OLD."blockNote")
     AND NOT cartlify.is_root()
     AND NOT (
       current_user = 'cartlify_owner'
       AND OLD."isVerified" = false AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL
       AND NEW."blockNote" IS NULL
       AND (NEW."blockedAt", NEW."blockReason") IS NOT DISTINCT FROM (OLD."blockedAt", OLD."blockReason")
     ) THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW."blockedEmailHash" IS DISTINCT FROM OLD."blockedEmailHash"
     AND NOT cartlify.is_root()
     AND NOT (current_user = 'cartlify_owner' AND NEW."blockedEmailHash" IS NULL) THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- the counts of the removals go one up at a time, only with the removal (remove_user_avatar,
  -- reviews_after_delete), and the last login only later (account_log_after_insert); root included
  IF NEW."avatarRemovals" IS DISTINCT FROM OLD."avatarRemovals"
     AND NOT (current_user = 'cartlify_owner' AND NEW."avatarRemovals" = OLD."avatarRemovals" + 1) THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW."reviewRemovals" IS DISTINCT FROM OLD."reviewRemovals"
     AND NOT (current_user = 'cartlify_owner' AND NEW."reviewRemovals" = OLD."reviewRemovals" + 1) THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW."lastLoginAt" IS DISTINCT FROM OLD."lastLoginAt"
     AND NOT (
       current_user = 'cartlify_owner'
       AND NEW."lastLoginAt" IS NOT NULL
       AND (OLD."lastLoginAt" IS NULL OR NEW."lastLoginAt" > OLD."lastLoginAt")
     ) THEN
    RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF cartlify.is_owner(NEW.id)
     AND NEW.role = cartlify.current_actor_role()
     AND NEW."deletedAt" IS NULL
     AND NEW.email = OLD.email
     AND NEW.role = OLD.role
     AND (
       NEW."isVerified" = OLD."isVerified"
       OR (
         OLD."authProvider" = 'LOCAL'
         AND NEW."authProvider" <> 'LOCAL'
         AND NEW."isVerified" = true
         AND NEW."passwordHash" IS NULL
       )
     ) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_root() THEN
    RETURN NEW;
  END IF;

  -- the change of the email by its links (auth_confirm_email_change, auth_undo_email_change): the
  -- address waiting for its confirmation, or the one before it, and nothing else
  IF current_user = 'cartlify_owner'
     AND OLD."deletedAt" IS NULL
     AND (NEW.email = OLD."pendingEmail" OR NEW.email = OLD."previousEmail")
     AND v_changed <@ ARRAY['email', 'pendingEmail', 'previousEmail', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the cleanup of the addresses of a change once their links are over (cleanup_previous_emails)
  IF current_user = 'cartlify_owner'
     AND (NEW."previousEmail" IS NULL OR NEW."previousEmail" = OLD."previousEmail")
     AND (NEW."pendingEmail" IS NULL OR NEW."pendingEmail" = OLD."pendingEmail")
     AND v_changed <@ ARRAY['previousEmail', 'pendingEmail'] THEN
    RETURN NEW;
  END IF;

  -- the cleanup of the hash of the address of a blocked account deleted long ago
  -- (cleanup_blocked_emails), checked above
  IF current_user = 'cartlify_owner' AND v_changed <@ ARRAY['blockedEmailHash'] THEN
    RETURN NEW;
  END IF;

  -- the cleanup of the accounts never confirmed makes one anonymous the way a deletion does
  -- (cleanup_unverified_accounts): its email on the domain of the site, the name Guest, nothing else
  IF current_user = 'cartlify_owner'
     AND OLD."isVerified" = false AND OLD."deletedAt" IS NULL AND NEW."deletedAt" IS NOT NULL
     AND NEW.email LIKE 'deleted+' || OLD.id || '@%'
     AND NEW.name = 'Guest' AND NEW."passwordHash" IS NULL AND NEW."providerSub" IS NULL
     AND NEW."avatarUrl" IS NULL AND NEW."publicId" IS NULL AND NEW.phone IS NULL
     AND NEW.locale IS NULL AND NEW."isVerified" = false
     AND v_changed <@ ARRAY[
       'email', 'passwordHash', 'authProvider', 'providerSub', 'deletedAt', 'name', 'avatarUrl',
       'publicId', 'locale', 'phone', 'blockNote', 'updatedAt'
     ] THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND (
       (NEW."isVerified" = true AND v_changed <@ ARRAY['isVerified', 'updatedAt'])
       OR (
         NEW."avatarUrl" IS NULL
         AND NEW."publicId" IS NULL
         AND v_changed <@ ARRAY['avatarUrl', 'publicId', 'avatarRemovals', 'updatedAt']
       )
       -- the counts and the last login, checked above
       OR v_changed <@ ARRAY['reviewRemovals']
       OR v_changed <@ ARRAY['lastLoginAt']
       OR (
         NEW.locale IS NULL
         AND v_changed <@ ARRAY['locale', 'updatedAt']
       )
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'USER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_users_update_columns ON cartlify.users;

CREATE TRIGGER trg_users_update_columns
BEFORE UPDATE ON cartlify.users FOR EACH ROW
EXECUTE FUNCTION cartlify.users_update_columns ();

-- Guard of user tokens. The owner or an admin may update a token only so: it keeps its user,
-- its kind, its session and its browser; a closed token (usedAt) stays closed and keeps its count
-- of wrong codes of the second step and its pause (they live on the open token of a session); a revoke
-- (revokedAt) is set only as the token is closed (db/06: at that moment), so a token closed by
-- its renewal stays the sign of theft it is when it comes back; a session (REFRESH_TOKEN) may
-- get its hash and deadline after the row is made, every other link keeps them and is only
-- closed. The steps of the database close a link of an email verification.
CREATE OR REPLACE FUNCTION cartlify.user_tokens_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_owner_or_admin(NEW."userId")
     AND NEW."userId" = OLD."userId"
     AND NEW.type = OLD.type
     AND NEW."sessionId" IS NOT DISTINCT FROM OLD."sessionId"
     AND NEW."userAgent" IS NOT DISTINCT FROM OLD."userAgent"
     AND (OLD."usedAt" IS NULL OR NEW."usedAt" IS NOT NULL)
     AND (
       OLD."usedAt" IS NULL
       OR (
         NEW."failedCodes" = OLD."failedCodes"
         AND NEW."codesPausedUntil" IS NOT DISTINCT FROM OLD."codesPausedUntil"
       )
     )
     AND (
       NEW."revokedAt" IS NOT DISTINCT FROM OLD."revokedAt"
       OR (OLD."revokedAt" IS NULL AND OLD."usedAt" IS NULL)
     )
     AND (
       NEW.type = 'REFRESH_TOKEN'
       OR (NEW.token = OLD.token AND NEW."expiresAt" = OLD."expiresAt")
     ) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW.type = 'VERIFY_EMAIL'
     AND NEW."usedAt" IS NOT NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'USER_TOKEN_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_user_tokens_update_columns ON cartlify.user_tokens;

CREATE TRIGGER trg_user_tokens_update_columns
BEFORE UPDATE ON cartlify.user_tokens FOR EACH ROW
EXECUTE FUNCTION cartlify.user_tokens_update_columns ();

-- Guard of the second step of a login: the row keeps its account, the time it was first set up and
-- when it was made. The last step a code was taken for only grows, so a code works once; it starts
-- over only together with a new secret (a new app).
CREATE OR REPLACE FUNCTION cartlify.user_two_factor_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY[
      'secretEnc', 'lastUsedStep', 'recoveryCodes', 'usedRecoveryCodes', 'trustedDevices',
      'failedCodes', 'pausedUntil', 'recoveryLoginAt', 'recoveryLoginSessionId'
    ]
    AND (
      NEW."lastUsedStep" >= OLD."lastUsedStep"
      OR NEW."secretEnc" IS DISTINCT FROM OLD."secretEnc"
    ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'USER_TWO_FACTOR_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_user_two_factor_update_columns ON cartlify.user_two_factor;

CREATE TRIGGER trg_user_two_factor_update_columns
BEFORE UPDATE ON cartlify.user_two_factor FOR EACH ROW
EXECUTE FUNCTION cartlify.user_two_factor_update_columns ();

-- Guard of the account log: a line is history. Only three steps of the database change one:
-- anonymize_account_log gives the line of a deleted account the email the account has now,
-- cleanup_account_log_addresses empties the address and the browser of an old line, and
-- log_failed_login_unknown counts up the line of the failed logins on unknown emails of this hour.
CREATE OR REPLACE FUNCTION cartlify.account_log_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['email']
     AND EXISTS (
       SELECT 1
       FROM cartlify.users AS u
       WHERE u.id = NEW."userId"
         AND u."deletedAt" IS NOT NULL
         AND u.email = NEW.email
     ) THEN
    RETURN NEW;
  END IF;

  -- cleanup_account_log_addresses: the address and the browser of an old line go, nothing else
  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['ipAddress', 'userAgent']
     AND NEW."ipAddress" IS NULL
     AND NEW."userAgent" IS NULL THEN
    RETURN NEW;
  END IF;

  -- log_failed_login_unknown: the count of the line of this hour goes up, nothing else
  IF current_user = 'cartlify_owner'
     AND OLD."userId" IS NULL
     AND v_changed <@ ARRAY['count']
     AND NEW.count > OLD.count
     AND date_trunc('hour', OLD."createdAt") = date_trunc('hour', now() AT TIME ZONE 'UTC') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ACCOUNT_LOG_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_account_log_update_columns ON cartlify.account_log;

CREATE TRIGGER trg_account_log_update_columns
BEFORE UPDATE ON cartlify.account_log FOR EACH ROW
EXECUTE FUNCTION cartlify.account_log_update_columns ();

-- Guard of the system log: a line is history. The one change is the count of a refused request of
-- this hour going up (log_system_rejection), nothing else of the line.
CREATE OR REPLACE FUNCTION cartlify.system_log_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND OLD.outcome = 'rejected'
     AND NEW.count > OLD.count
     AND to_jsonb(NEW) - 'count' = to_jsonb(OLD) - 'count'
     AND date_trunc('hour', OLD."createdAt") = date_trunc('hour', now() AT TIME ZONE 'UTC') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SYSTEM_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_system_log_update_columns ON cartlify.system_log;

CREATE TRIGGER trg_system_log_update_columns
BEFORE UPDATE ON cartlify.system_log FOR EACH ROW
EXECUTE FUNCTION cartlify.system_log_update_columns ();

-- Guard of the access log: a line only grows, and only on its day. What was seen is added at the
-- end of the items (a card) or of the people (a list), what is there never changes and nothing else
-- of the line does; the one other change is the text searched emptied, when an account it found is
-- deleted (anonymize_person_access_search).
CREATE OR REPLACE FUNCTION cartlify.person_access_log_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_old_items integer := jsonb_array_length(OLD.items);
  v_old_people integer := COALESCE(array_length(OLD."personIds", 1), 0);
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW.search IS NULL
     AND to_jsonb(NEW) - 'search' = to_jsonb(OLD) - 'search' THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND OLD.day = (now() AT TIME ZONE 'UTC')::date
     AND to_jsonb(NEW) - 'items' - 'personIds' = to_jsonb(OLD) - 'items' - 'personIds'
     AND jsonb_typeof(NEW.items) = 'array'
     AND jsonb_array_length(NEW.items) >= v_old_items
     AND (
       SELECT COALESCE(jsonb_agg(x.e ORDER BY x.n), '[]'::jsonb)
       FROM jsonb_array_elements(NEW.items) WITH ORDINALITY AS x (e, n)
       WHERE x.n <= v_old_items
     ) = OLD.items
     AND COALESCE(array_length(NEW."personIds", 1), 0) >= v_old_people
     AND COALESCE(NEW."personIds"[1:v_old_people], '{}'::integer[])
       = COALESCE(OLD."personIds", '{}'::integer[]) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'PERSON_ACCESS_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_person_access_log_update_columns ON cartlify.person_access_log;

CREATE TRIGGER trg_person_access_log_update_columns
BEFORE UPDATE ON cartlify.person_access_log FOR EACH ROW
EXECUTE FUNCTION cartlify.person_access_log_update_columns ();

-- Guard of products: an admin changes everything but what the database counts (the rating, the
-- review count, the popularity) and adds at most one view; a guest or a user changes only the
-- views (products_before_views_change limits it to one); the steps of the database change one
-- group of what they count at a time (the rating, the popularity).
CREATE OR REPLACE FUNCTION cartlify.products_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_admin()
     AND NEW."avgRating" = OLD."avgRating"
     AND NEW."reviewsCount" = OLD."reviewsCount"
     AND NEW.popularity = OLD.popularity
     AND NEW.views IN (OLD.views, OLD.views + 1) THEN
    RETURN NEW;
  END IF;

  IF cartlify.current_actor_role() IN ('GUEST', 'USER')
     AND v_changed <@ ARRAY['views', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND (
       (
         NEW."avgRating" >= 0
         AND NEW."avgRating" <= 5
         AND NEW."reviewsCount" >= 0
         AND v_changed <@ ARRAY['avgRating', 'reviewsCount', 'updatedAt']
       )
       OR (NEW.popularity >= 0 AND v_changed <@ ARRAY['popularity', 'updatedAt'])
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'PRODUCT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_products_update_columns ON cartlify.products;

CREATE TRIGGER trg_products_update_columns
BEFORE UPDATE ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.products_update_columns ();

-- Guard of variants: an admin changes everything but what the database counts (the stock and the
-- reserve) and the product of the variant (the rows that name the variant name its product too); a
-- variant of a removed product is not brought back by hand, only with its product. The steps of the
-- database change the stock and the reserve, one pair at a time, and the removal mark (a product
-- that is removed takes its variants with it).
CREATE OR REPLACE FUNCTION cartlify.product_variants_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_admin()
     AND NEW."stock" = OLD."stock"
     AND NEW."reservedStock" = OLD."reservedStock"
     AND NEW."productId" = OLD."productId"
     AND (
       NEW."deletedAt" IS NOT NULL
       OR OLD."deletedAt" IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM cartlify.products AS p
         WHERE p.id = NEW."productId"
           AND p."deletedAt" IS NOT NULL
       )
     ) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND (
       (
         NEW."stock" >= 0
         AND NEW."reservedStock" >= 0
         AND NEW."reservedStock" <= NEW."stock"
         AND v_changed <@ ARRAY['stock', 'reservedStock', 'updatedAt']
       )
       OR v_changed <@ ARRAY['deletedAt', 'updatedAt']
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'VARIANT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_product_variants_update_columns ON cartlify.product_variants;

CREATE TRIGGER trg_product_variants_update_columns
BEFORE UPDATE ON cartlify.product_variants FOR EACH ROW
EXECUTE FUNCTION cartlify.product_variants_update_columns ();

-- A variant shows the pictures of the gallery of its own product only (VARIANT_IMAGE_NOT_FOUND,
-- check_violation). The picture and the variant of a row do not change afterwards except by this
-- rule too.
CREATE OR REPLACE FUNCTION cartlify.variant_images_before_write () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM cartlify.product_variants AS v
    JOIN cartlify.product_images AS i ON i."productId" = v."productId"
    WHERE v.id = NEW."variantId"
      AND i.id = NEW."imageId"
  ) THEN
    RAISE EXCEPTION 'VARIANT_IMAGE_NOT_FOUND'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_variant_images_before_write ON cartlify.variant_images;

CREATE TRIGGER trg_variant_images_before_write
BEFORE INSERT OR UPDATE OF "variantId", "imageId" ON cartlify.variant_images FOR EACH ROW
EXECUTE FUNCTION cartlify.variant_images_before_write ();

-- Guard of product batches: a sale, a write-off or a cancel, as a step of the database, changes
-- only what a batch has left.
CREATE OR REPLACE FUNCTION cartlify.product_batches_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- the remaining units at every step of the stock; the cost and the last good day only by root's
  -- correction (correct_product_batch)
  IF current_user = 'cartlify_owner' AND v_changed <@ ARRAY['remaining', 'unitCost', 'expiresAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'PRODUCT_BATCH_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_product_batches_update_columns ON cartlify.product_batches;

CREATE TRIGGER trg_product_batches_update_columns
BEFORE UPDATE ON cartlify.product_batches FOR EACH ROW
EXECUTE FUNCTION cartlify.product_batches_update_columns ();

-- Guard of reviews: the author adds the missing rating or comment and nothing else; the steps of
-- the database recount the two vote counters and change nothing else.
CREATE OR REPLACE FUNCTION cartlify.reviews_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_owner(NEW."userId")
     AND (
       NEW."rating" IS NOT NULL
       OR (NEW."comment" IS NOT NULL AND btrim(NEW."comment") <> '')
     )
     AND v_changed <@ ARRAY['rating', 'comment', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW."upVotes" >= 0
     AND NEW."downVotes" >= 0
     AND v_changed <@ ARRAY['upVotes', 'downVotes'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'REVIEW_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_reviews_update_columns ON cartlify.reviews;

CREATE TRIGGER trg_reviews_update_columns
BEFORE UPDATE ON cartlify.reviews FOR EACH ROW
EXECUTE FUNCTION cartlify.reviews_update_columns ();

-- Guard of review votes: the voter switches the vote UP <-> DOWN and nothing else. A vote never
-- moves to another review or to another voter (the counters of the review it left would stay as
-- they were); the vote still never lands on an own review (the policy review_votes_update).
CREATE OR REPLACE FUNCTION cartlify.review_votes_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF cartlify.is_owner(NEW."userId")
     AND v_changed <@ ARRAY['action', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'REVIEW_VOTE_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_review_votes_update_columns ON cartlify.review_votes;

CREATE TRIGGER trg_review_votes_update_columns
BEFORE UPDATE ON cartlify.review_votes FOR EACH ROW
EXECUTE FUNCTION cartlify.review_votes_update_columns ();

-- Guard of orders: an admin or root takes the shipping steps of a pickup, one on or one back (a
-- step over is not allowed), and the step to delivered and back carries deliveredAt, which the
-- database sets; an order sent by parcels (a manual one, one of a carrier) follows them only
-- (follow_order_parcels); the steps of the database change the total, the confirmation (with the term of the
-- contract it keeps) and the reservation, the payment, and the state of the order as to its
-- statements of return with the cancel they bring (refresh_return_state). The owner
-- changes nothing of an order with a plain update: where it goes is written in order_deliveries.
CREATE OR REPLACE FUNCTION cartlify.orders_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- the labels not kept of an order (add_unkept_parcel, confirm_unkept_parcel), and nothing else
  IF current_user = 'cartlify_owner' AND v_changed <@ ARRAY['unkeptParcels', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the mails of the buyer that did not arrive (apply_buyer_mail_event, clear_bounced_mails, the
  -- change of the email of the account), and nothing else
  IF current_user = 'cartlify_owner' AND v_changed <@ ARRAY['bouncedMails', 'mailsReached', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the count of a pickup held from its hand-over starts anew (restart_held_pickups)
  IF cartlify.is_system() AND current_user = 'cartlify_owner' AND OLD.status = 'shipped'
     AND OLD."pickupReadyAt" IS NOT NULL AND NEW."pickupReadyAt" IS NOT NULL
     AND NEW."pickupRemindedAt" IS NULL
     AND v_changed <@ ARRAY['pickupReadyAt', 'pickupRemindedAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the reminder of a pickup ready and not collected, once (mark_pickup_reminded)
  IF cartlify.is_system() AND OLD.status = 'shipped' AND OLD."pickupReadyAt" IS NOT NULL
     AND OLD."pickupRemindedAt" IS NULL AND NEW."pickupRemindedAt" IS NOT NULL
     AND v_changed <@ ARRAY['pickupRemindedAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the payment page open for the reservation (orderTimeoutQueue.helper.ts): the system keeps its
  -- link beside the one of Redis, and nothing else
  IF cartlify.is_system() AND v_changed <@ ARRAY['paymentPage', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the mail of the payment the worker gave up, once (give_up_order_paid_mails)
  IF current_user = 'cartlify_owner' AND cartlify.is_system() AND OLD."paidAt" IS NOT NULL
     AND OLD."paidMailAt" IS NULL AND OLD."paidMailFailedAt" IS NULL
     AND NEW."paidMailFailedAt" IS NOT NULL
     AND v_changed <@ ARRAY['paidMailFailedAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the mail of the payment went (sendOrderPaidEmail, the worker of the money): the system marks it
  -- once, and nothing else
  IF cartlify.is_system() AND OLD."paidAt" IS NOT NULL AND OLD."paidMailAt" IS NULL
     AND NEW."paidMailAt" IS NOT NULL AND v_changed <@ ARRAY['paidMailAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- a parcel the buyer refused is on its way back: the order does not become delivered meanwhile
  IF OLD.status = 'shipped' AND NEW.status = 'delivered' AND EXISTS (
    SELECT 1
    FROM cartlify.returns AS r
    WHERE r."orderId" = OLD.id AND r.reason = 'refused' AND r."closedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'ORDER_HAS_OPEN_REFUSAL';
  END IF;

  -- an order that something holds (a dispute of its payment, a refund made by hand that root has
  -- not decided on, a warning or a review of the provider) is not sent: the list is orders.holds,
  -- written by the functions that follow the provider and by the decision of root
  IF OLD.status = 'paid' AND NEW.status = 'shipped' AND jsonb_array_length(OLD.holds) > 0 THEN
    RAISE EXCEPTION 'ORDER_ON_HOLD';
  END IF;

  -- a pickup ready at the shop (shipped) still has its goods on the shelf: it is not handed over
  -- while something would hold it were it waiting (order_pickup_holds); the step back to paid holds
  -- it there (orders_hold_again) for root and the system to decide
  IF OLD.status = 'shipped' AND NEW.status = 'delivered' THEN
    IF cardinality(cartlify.order_pickup_holds (OLD.id)) > 0 THEN
      RAISE EXCEPTION 'ORDER_ON_HOLD';
    END IF;
  END IF;

  -- an order sent by parcels follows them (follow_order_parcels): paid to shipped, shipped to
  -- delivered with the moment of the latest delivery, delivered back to shipped, a delivered one
  -- dated anew; nothing else
  IF current_user = 'cartlify_owner'
     AND (OLD.status::text, NEW.status::text) IN (
       ('paid', 'shipped'), ('shipped', 'delivered'), ('delivered', 'shipped'),
       ('delivered', 'delivered')
     )
     AND v_changed <@ ARRAY['status', 'deliveredAt', 'stepBackAt', 'statusMails', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the mails of the moves of an order the app sent (orderMoveMails.helper.ts), and the ones
  -- follow_money_received owes nobody (an order made current again by money the buyer gave back): the
  -- list emptied, nothing else
  IF cartlify.current_actor_role() IN ('ADMIN', 'ROOT')
     AND OLD."statusMails" <> '[]'::jsonb
     AND NEW."statusMails" = '[]'::jsonb
     AND v_changed <@ ARRAY['statusMails', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the steps of the shipping of a pickup: paid to shipped to delivered, and one step back of each;
  -- a step over (paid to delivered) is not one. An order sent by parcels (a manual one, one of a
  -- carrier) is never stepped so: it follows its parcels (above)
  IF cartlify.current_actor_role() IN ('ADMIN', 'ROOT')
     AND (OLD.status::text, NEW.status::text) IN (
       ('paid', 'shipped'), ('shipped', 'delivered'), ('shipped', 'paid'), ('delivered', 'shipped')
     )
     AND EXISTS (
       SELECT 1 FROM cartlify.order_deliveries AS d WHERE d."orderId" = OLD.id AND d.method = 'pickup'
     )
     AND v_changed <@ ARRAY[
       'status', 'deliveredAt', 'stepBackAt', 'pickupReadyAt', 'pickupRemindedAt', 'updatedAt'
     ] THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND (
       (NEW."total" >= 0 AND v_changed <@ ARRAY['total', 'updatedAt'])
       -- back to unconfirmed: the total goes back to the items (orders_before_update)
       OR (
         NEW.confirmed = false
         AND NEW.status IN ('pending', 'unconfirmed')
         AND NEW."reservationExpiresAt" IS NULL
         AND v_changed <@ ARRAY[
           'confirmed', 'status', 'reservationExpiresAt', 'total', 'withdrawalDays',
           'returnShippingPaidBy', 'invoiceRequested', 'updatedAt'
         ]
       )
       OR (
         NEW.confirmed = true
         AND NEW.status = 'waiting'
         AND NEW."reservationExpiresAt" IS NOT NULL
         AND NEW."paymentId" IS NULL
         AND NEW."paymentProvider" IS NULL
         AND NEW."total" >= 0
         AND cartlify.is_owner(NEW."userId")
         AND v_changed <@ ARRAY[
           'confirmed', 'status', 'reservationExpiresAt', 'total', 'withdrawalDays',
           'returnShippingPaidBy', 'invoiceRequested', 'updatedAt'
         ]
       )
       -- pay_order: the payment, who took it and when are set together, nothing else but the
       -- state changes
       OR (
         NEW.confirmed = true
         AND NEW.status = 'paid'
         AND NEW."reservationExpiresAt" IS NULL
         AND NEW."paymentId" IS NOT NULL
         AND NEW."paymentProvider" IS NOT NULL
         AND NEW."paidAt" IS NOT NULL
         AND NEW."total" >= 0
         AND v_changed <@ ARRAY[
           'confirmed', 'status', 'reservationExpiresAt', 'paymentId', 'paymentProvider', 'paidAt',
           'total', 'withdrawalDays', 'returnShippingPaidBy', 'updatedAt'
         ]
         -- the term of the contract comes only with the payment of an order the payment confirms
         AND (
           NOT OLD.confirmed
           OR NOT (v_changed && ARRAY['withdrawalDays', 'returnShippingPaidBy'])
         )
       )
       -- refresh_return_state: a paid order whose every unit is back, or a shipped one whose money
       -- is back, becomes cancelled with the time of the cancel, and nothing holds it any more
       OR (
         OLD.status IN ('paid', 'shipped')
         AND NEW.status = 'cancelled'
         AND NEW."cancelledAt" IS NOT NULL
         AND NEW.holds = '[]'::jsonb
         AND v_changed <@ ARRAY[
           'status', 'cancelledAt', 'holds', 'pickupReadyAt', 'pickupRemindedAt', 'updatedAt'
         ]
       )
       -- record_money_received: an order its returns cancelled that they no longer give back in
       -- full is paid again, and follows its parcels (follow_order_parcels)
       OR (
         OLD.status = 'cancelled'
         AND NEW.status = 'paid'
         AND NEW."cancelledAt" IS NULL
         AND v_changed <@ ARRAY['status', 'cancelledAt', 'updatedAt']
       )
       -- refresh_return_state: where the order stands as to its statements, nothing else
       OR v_changed <@ ARRAY['returnStatus', 'updatedAt']
       -- the money functions: the reasons that hold the sending of the order, the warning of the
       -- provider about an order already sent and the warnings root decided on, nothing else
       OR v_changed <@ ARRAY['holds', 'fraudWarnedAt', 'fraudDecided', 'updatedAt']
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ORDER_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_update_columns ON cartlify.orders;

CREATE TRIGGER trg_orders_update_columns
BEFORE UPDATE ON cartlify.orders FOR EACH ROW
EXECUTE FUNCTION cartlify.orders_update_columns ();

-- Stamps updatedAt of a delivery on every update (utc without a zone, as prisma writes it).
CREATE OR REPLACE FUNCTION cartlify.order_deliveries_before_update () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."updatedAt" := now() AT TIME ZONE 'UTC';

  -- A pickup costs nothing. An order that went back to unconfirmed keeps the price of its manual
  -- delivery, so a buyer who changes it to a pickup would meet the check of the address (price 0).
  IF NEW.method = 'pickup' THEN
    NEW."price" := 0;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_deliveries_before_update ON cartlify.order_deliveries;

CREATE TRIGGER trg_order_deliveries_before_update
BEFORE UPDATE ON cartlify.order_deliveries FOR EACH ROW
EXECUTE FUNCTION cartlify.order_deliveries_before_update ();

-- Guard of order deliveries: a user writes where the order goes, the method and the carrier picked
-- from the prices too (the policy lets this only while the order is not confirmed); an admin or
-- root corrects the person and the address of a paid order (the policy) and picks another carrier
-- of the delivery provider, or sends an order of a carrier by hand (the method carrier to manual),
-- never another method or the price, nor the country of an order whose tax the confirmation fixed
-- (the tax and its documents are of that country); with such a change the app keeps the number of a
-- parcel the provider may have made with the old data (staleParcelRef, with the carrier it was
-- asked of: staleParcelCarrier) and empties it once the provider was asked; the price and the tax are fixed by confirm_order, a step of the database.
CREATE OR REPLACE FUNCTION cartlify.order_deliveries_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['price', 'taxRule', 'taxLines', 'taxAmount', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- cleanup_deleted_accounts_recipients makes the person and the address anonymous: the columns
  -- only take the made-up values (the address of a pickup stays empty)
  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY[
       'recipientFirstName', 'recipientLastName', 'recipientPhone', 'postalCode', 'city', 'street',
       'house', 'apartment', 'note', 'updatedAt'
     ]
     AND (NOT ('recipientFirstName' = ANY (v_changed)) OR NEW."recipientFirstName" = 'Recipient')
     AND (NOT ('recipientLastName' = ANY (v_changed)) OR NEW."recipientLastName" = 'Customer')
     AND (NOT ('recipientPhone' = ANY (v_changed)) OR NEW."recipientPhone" = '+10000000000')
     AND (NOT ('postalCode' = ANY (v_changed)) OR NEW."postalCode" IS NULL)
     AND (NOT ('apartment' = ANY (v_changed)) OR NEW.apartment IS NULL)
     AND (NOT ('note' = ANY (v_changed)) OR NEW.note IS NULL)
     AND (
       NOT ('city' = ANY (v_changed))
       OR NEW.city IS NOT DISTINCT FROM (CASE WHEN NEW.method IN ('manual', 'carrier') THEN 'City' END)
     )
     AND (
       NOT ('street' = ANY (v_changed))
       OR NEW.street IS NOT DISTINCT FROM (CASE WHEN NEW.method IN ('manual', 'carrier') THEN 'Street' END)
     )
     AND (
       NOT ('house' = ANY (v_changed))
       OR NEW.house IS NOT DISTINCT FROM (CASE WHEN NEW.method IN ('manual', 'carrier') THEN '0' END)
     ) THEN
    RETURN NEW;
  END IF;

  -- A user may not touch the price, except that a pickup is free: the price goes to 0 together
  -- with the method (order_deliveries_before_update). The roles are of the app: a function of the
  -- owner writes only what the branches above let it, whatever context it runs in.
  IF current_user <> 'cartlify_owner'
     AND cartlify.current_actor_role() = 'USER'
     AND v_changed <@ ARRAY[
       'method', 'recipientFirstName', 'recipientLastName', 'recipientPhone', 'country',
       'postalCode', 'city', 'street', 'house', 'apartment', 'note', 'price', 'carrierName',
       'carrierService', 'carrierConnection', 'updatedAt'
     ]
     AND (NOT 'price' = ANY (v_changed) OR (NEW.method = 'pickup' AND NEW."price" = 0)) THEN
    RETURN NEW;
  END IF;

  IF current_user <> 'cartlify_owner'
     AND cartlify.current_actor_role() IN ('ADMIN', 'ROOT')
     AND v_changed <@ ARRAY[
       'recipientFirstName', 'recipientLastName', 'recipientPhone', 'country', 'postalCode', 'city',
       'street', 'house', 'apartment', 'note', 'method', 'carrierName', 'carrierService',
       'carrierConnection', 'staleParcelRef', 'staleParcelCarrier', 'updatedAt'
     ]
     AND (NOT 'method' = ANY (v_changed) OR (OLD.method = 'carrier' AND NEW.method = 'manual'))
     AND (NOT 'country' = ANY (v_changed) OR OLD."taxRule" IS NULL) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ORDER_DELIVERY_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_order_deliveries_update_columns ON cartlify.order_deliveries;

CREATE TRIGGER trg_order_deliveries_update_columns
BEFORE UPDATE ON cartlify.order_deliveries FOR EACH ROW
EXECUTE FUNCTION cartlify.order_deliveries_update_columns ();

-- Stamps updatedAt of a shipment on every update (utc without a zone, as prisma writes it), and
-- owns two moments of a parcel, as the guard of the orders owns the delivery of an order.
-- deliveredAt, only while the parcel stands delivered: the moment the step gives (the event of the
-- carrier, the moment an admin gives with the step of the parcel), now when none is (the same now as
-- the order of the same transaction). The mark of an admin (stateByHand) only with an end of the
-- parcel an admin set (delivered, back at the shop, lost), and the moment of that step
-- (stateByHandAt, now): an end the carrier tells writes over a different one of the admin only when
-- it is later (deliveryEvents.service.ts; item 3 after the last round of the logic).
-- revivedAt: the carrier took it while it waited for its void (an event moved it out of
-- void_pending): the alert parcels_ahead_of_order keeps its order before the admin; forgotten once
-- the parcel is only made again. What else an update writes there is overwritten (db/06,
-- order_shipments_moments_chk).
CREATE OR REPLACE FUNCTION cartlify.order_shipments_before_update () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- the moment of the delivery: the one given (an event of the carrier, an admin), now when none
  -- (in milliseconds, as the column keeps it: now in microseconds would be rounded up when written,
  -- a fraction of a millisecond in the future); never of the future nor before the send
  -- (PARCEL_DELIVERED_AT_INVALID). An event of the carrier that delivers a parcel an admin marked
  -- delivered writes its own moment over the one of the admin
  IF NEW.state = 'delivered'
     AND (OLD.state IS DISTINCT FROM 'delivered' OR (OLD."stateByHand" AND NOT NEW."stateByHand")) THEN
    NEW."deliveredAt" := COALESCE(
      NEW."deliveredAt", date_trunc('milliseconds', now() AT TIME ZONE 'UTC')
    );
    IF NEW."deliveredAt" > now() AT TIME ZONE 'UTC'
       OR NEW."deliveredAt" < COALESCE(NEW."shippedAt", NEW."deliveredAt") THEN
      RAISE EXCEPTION 'PARCEL_DELIVERED_AT_INVALID' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.state = 'delivered' THEN
    NEW."deliveredAt" := OLD."deliveredAt";
  ELSE
    NEW."deliveredAt" := NULL;
  END IF;

  -- the mark of an admin goes with an end of the parcel only (a parcel on its way again, or moved
  -- on by the carrier, is no step of an admin)
  IF NEW.state NOT IN ('delivered', 'returned', 'lost') THEN
    NEW."stateByHand" := false;
  END IF;

  IF NOT NEW."stateByHand" THEN
    NEW."stateByHandAt" := NULL;
  ELSIF NOT OLD."stateByHand" OR OLD.state IS DISTINCT FROM NEW.state THEN
    NEW."stateByHandAt" := date_trunc('milliseconds', now() AT TIME ZONE 'UTC');
  ELSE
    NEW."stateByHandAt" := OLD."stateByHandAt";
  END IF;

  IF OLD.state = 'void_pending' AND NEW.state NOT IN ('created', 'void_pending', 'voided') THEN
    NEW."revivedAt" := now() AT TIME ZONE 'UTC';
  -- a voided parcel the carrier took after all stays voided and is marked once (the events of
  -- the provider set the mark, the alert parcels_ahead_of_order holds it)
  ELSIF OLD.state = 'voided' AND NEW.state = 'voided' THEN
    NEW."revivedAt" := COALESCE(
      OLD."revivedAt",
      CASE WHEN NEW."revivedAt" IS NOT NULL THEN now() AT TIME ZONE 'UTC' END
    );
  ELSIF NEW.state IN ('created', 'void_pending', 'voided') THEN
    NEW."revivedAt" := NULL;
  ELSE
    NEW."revivedAt" := OLD."revivedAt";
  END IF;

  -- the retention cleanup that only empties the link of the label changes nothing of the parcel:
  -- its time stays (the alert parcels_ahead_of_order compares it with the cancel of the order)
  IF (to_jsonb(NEW) - 'labelUrl' - 'updatedAt') = (to_jsonb(OLD) - 'labelUrl' - 'updatedAt') THEN
    NEW."updatedAt" := OLD."updatedAt";
    RETURN NEW;
  END IF;

  NEW."updatedAt" := now() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_shipments_before_update ON cartlify.order_shipments;

CREATE TRIGGER trg_order_shipments_before_update
BEFORE UPDATE ON cartlify.order_shipments FOR EACH ROW
EXECUTE FUNCTION cartlify.order_shipments_before_update ();

-- Guard of the parcels of an order. A send of the order: an admin or root corrects the carrier, the
-- number and the link; a send recorded by mistake is corrected by a step of its parcel. A parcel of a
-- statement: only the functions of the owner change it, and only what the buyer told of it before it
-- was confirmed (the carrier, the number, the link, the time, what they paid), the confirmation once,
-- what the buyer paid as the admin set it from the receipt, and the made-up number and the empty
-- link of the retention cleanup; never the order, the statement or the direction. A parcel of the
-- delivery provider: the system moves it on from made as the carrier tells (sent, delivered, back,
-- lost), an admin only the ways of the step of a parcel (made to sent when the carrier took it and
-- says nothing, sent to delivered and back, on its way back to back or lost, made to its void), never back to made
-- and never to voided, which only void_order_parcel does
-- (with its cost); the functions of the owner send it to its void and void it; a voided parcel stays
-- as it is. A parcel an admin marked delivered (stateByHand: a send by hand, or a parcel of the
-- provider the carrier says nothing more of) is the only delivered one that leaves its state: back to
-- sent by an admin, or on by an event of the carrier; a send by hand moves between sent and
-- delivered only. A parcel on its way back an admin marked back at the shop or lost (stateByHand: the
-- carrier says nothing more of it) is moved on by a later end the carrier tells, or taken back to
-- its way back by an admin while no statement has a result on its units (PARCEL_STATEMENT_SETTLED:
-- the goods taken on the shelf, written off, their money decided; item 3 after the last round of
-- the logic). The mark comes with a step of the state only. What a parcel cost the shop is in the money journal, not on the row. The moments of
-- a parcel (deliveredAt, revivedAt) move with its state only, as the trigger of the updates writes
-- them.
CREATE OR REPLACE FUNCTION cartlify.order_shipments_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- an end an admin set taken back to the way back: not once a statement made since the parcel
  -- went has a result on its units (the goods, the money)
  IF OLD."returnId" IS NULL AND OLD.state IN ('returned', 'lost') AND NEW.state = 'returning'
     AND OLD."stateByHand" AND NOT cartlify.is_system ()
     AND EXISTS (
       SELECT 1
       FROM cartlify.shipment_boxes AS b
       CROSS JOIN LATERAL jsonb_array_elements(b.items) AS e
       JOIN cartlify.return_items AS i ON i."orderItemId" = (e.value ->> 'orderItemId')::integer
       JOIN cartlify.returns AS r ON r.id = i."returnId"
       WHERE b."shipmentId" = OLD.id
         AND r."createdAt" >= COALESCE(OLD."shippedAt", r."createdAt")
         AND (i.goods <> 'expected' OR i.money <> 'not_refunded')
     ) THEN
    RAISE EXCEPTION 'PARCEL_STATEMENT_SETTLED' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD."returnId" IS NULL
     AND cartlify.current_actor_role() IN ('ADMIN', 'ROOT')
     AND v_changed <@ ARRAY[
       'carrier', 'trackingNumber', 'trackingUrl', 'state', 'shippedAt', 'deliveredAt',
       'stateByHand', 'stateByHandAt', 'revivedAt', 'problemAt', 'problemEventAt', 'problemCode',
       'problemClearedAt', 'updatedAt'
     ]
     AND OLD.state <> 'voided'
     -- a delivered parcel leaves its state only when an admin marked it so
     AND (OLD.state <> 'delivered' OR NEW.state = 'delivered' OR OLD."stateByHand")
     -- a parcel back or lost goes back to its way back by an admin only when an admin ended it
     AND (
       cartlify.is_system ()
       OR NOT (OLD.state IN ('returned', 'lost') AND NEW.state = 'returning')
       OR OLD."stateByHand"
     )
     -- a delivery of the carrier is no delivery of an admin
     -- an end the carrier told is no end an admin set: the mark comes with the step only
     AND (NOT NEW."stateByHand" OR OLD."stateByHand" OR OLD.state <> NEW.state)
     -- a person steps a parcel only the ways the step of a parcel takes (stepParcel.service.ts,
     -- item 1 of the last round of the logic): made to sent, sent to delivered and back, on its way
     -- back to back or lost and such an end back, and made to its void (voidParcels.service.ts);
     -- the events of the carrier (the system) move it as they tell
     AND (
       cartlify.is_system ()
       OR NOT ('state' = ANY (v_changed))
       OR (OLD.state::text, NEW.state::text) IN (
         ('created', 'sent'), ('created', 'void_pending'), ('sent', 'delivered'), ('delivered', 'sent'),
         ('returning', 'returned'), ('returning', 'lost'), ('returned', 'returning'),
         ('lost', 'returning')
       )
     )
     AND (
       NOT (v_changed && ARRAY['state', 'shippedAt', 'deliveredAt', 'stateByHand', 'stateByHandAt', 'revivedAt'])
       OR (OLD."providerParcelId" IS NOT NULL AND NEW.state NOT IN ('created', 'voided'))
       -- a send by hand: delivered by an admin, and back to sent
       OR (
         OLD."providerParcelId" IS NULL
         AND (OLD.state::text, NEW.state::text) IN (('sent', 'delivered'), ('delivered', 'sent'))
         AND NOT (v_changed && ARRAY['shippedAt', 'revivedAt'])
       )
     ) THEN
    RETURN NEW;
  END IF;

  -- the carrier took a voided parcel after all: the system marks it, once, and nothing else
  IF OLD."returnId" IS NULL AND cartlify.is_system()
     AND OLD.state = 'voided' AND NEW.state = 'voided'
     AND OLD."revivedAt" IS NULL
     AND v_changed <@ ARRAY['revivedAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  IF OLD."returnId" IS NULL AND current_user = 'cartlify_owner'
     AND OLD."providerParcelId" IS NOT NULL
     AND OLD.state <> 'voided'
     AND NEW.state <> 'created'
     AND v_changed <@ ARRAY['state', 'shippedAt', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the retention cleanup empties the link of the label of a parcel to the buyer (a file with the
  -- name, the address and the phone of the recipient), whatever became of the parcel
  IF OLD."returnId" IS NULL AND current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['labelUrl', 'updatedAt'] AND NEW."labelUrl" IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD."returnId" IS NOT NULL AND current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY[
       'carrier', 'trackingNumber', 'trackingUrl', 'shippedAt', 'buyerPaid', 'confirmedAt',
       'confirmedById', 'updatedAt'
     ]
     -- what the buyer told changes until the parcel is confirmed; the retention cleanup makes the
     -- number up and empties the link of a confirmed one
     AND (
       OLD."confirmedAt" IS NULL
       OR v_changed <@ ARRAY['buyerPaid', 'updatedAt']
       OR (
         v_changed <@ ARRAY['trackingNumber', 'trackingUrl', 'updatedAt']
         AND NEW."trackingUrl" IS NULL
         AND NEW."trackingNumber" IS NOT DISTINCT FROM CASE WHEN OLD."trackingNumber" IS NOT NULL THEN 'R' || NEW."returnId" END
       )
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ORDER_SHIPMENT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_order_shipments_update_columns ON cartlify.order_shipments;

CREATE TRIGGER trg_order_shipments_update_columns
BEFORE UPDATE ON cartlify.order_shipments FOR EACH ROW
EXECUTE FUNCTION cartlify.order_shipments_update_columns ();

-- Nothing goes to the buyer by the staff while something holds the order from its sending
-- (orders.holds, item 1 of the last round of the logic): an admin or root makes no parcel of the
-- delivery provider, records no send by hand and takes no parcel to sent by hand (ORDER_ON_HOLD),
-- whatever the status of the order. The events of the carrier (the system) are facts: they move
-- the parcel and the order stays paid while held (follow_order_parcels, the alert
-- parcels_ahead_of_order). A hold that came after a parcel went takes nothing back. The row of the
-- order is locked, as the step that follows the parcel locks it.
CREATE OR REPLACE FUNCTION cartlify.order_shipments_hold_guard () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_holds jsonb;
BEGIN
  IF cartlify.current_actor_role () IN ('ADMIN', 'ROOT')
     AND NOT cartlify.is_system ()
     AND (TG_OP = 'INSERT' OR (OLD.state = 'created' AND NEW.state = 'sent')) THEN
    SELECT o.holds INTO v_holds FROM cartlify.orders AS o WHERE o.id = NEW."orderId" FOR UPDATE;
    IF jsonb_array_length(COALESCE(v_holds, '[]'::jsonb)) > 0 THEN
      RAISE EXCEPTION 'ORDER_ON_HOLD';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_shipments_hold_guard ON cartlify.order_shipments;

CREATE TRIGGER trg_order_shipments_hold_guard
BEFORE INSERT OR UPDATE OF state ON cartlify.order_shipments FOR EACH ROW
WHEN (NEW."returnId" IS NULL AND NEW.direction = 'to_buyer')
EXECUTE FUNCTION cartlify.order_shipments_hold_guard ();

-- The status of an order sent by parcels follows them, the same for a manual order and one of a
-- carrier (decision 6 of the final check of the logic): a paid order is shipped once a live parcel
-- of it is gone (the carrier took it, or an admin recorded a send by hand), unless something holds
-- it from its sending (orders.holds: it stays paid, the alert parcels_ahead_of_order, and follows
-- once nothing holds it); a shipped order is delivered once every live parcel is over (delivered,
-- back at the shop, lost), one at least delivered, no refusal of it is open, no parcel back or lost
-- holds a unit no statement holds and no unit that travels waits for a parcel still to make or to
-- send by hand (the boxes of the live parcels hold the units), at the latest delivery of the
-- parcels delivered (the period of withdrawal counts from it); a delivered order a live parcel of which is not over (an admin took
-- back the delivery he marked, an event of the carrier wrote over it) is shipped again. A live
-- parcel is one to the buyer of the order, not waiting for its void nor voided. A
-- pickup has no parcels: an admin steps it. A delivered order whose parcels were dated anew takes
-- the latest moment. Each move writes the mail the buyer is owed for it (statusMails: shipped,
-- delivered, delivery_corrected), whatever made it; the app sends them after the commit. Returns the status the order took, null when it did not move. Internal step:
-- the triggers of the parcels, of the holds and of the statements call it; the app calls it for a
-- statement of an admin that holds the units of a parcel that did not reach the buyer
-- (createReturn.service.ts), to mail the buyer.
CREATE OR REPLACE FUNCTION cartlify.follow_order_parcels (p_order_id integer) RETURNS cartlify."OrderStatus" LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_status cartlify."OrderStatus";
  v_holds  jsonb;
  v_any    boolean;
  v_gone   boolean;
  v_done   boolean;
  v_from   cartlify."OrderStatus";
BEGIN
  SELECT o.status, o.holds
  INTO v_status, v_holds
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND OR v_status NOT IN ('paid', 'shipped', 'delivered') OR EXISTS (
    SELECT 1 FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id AND d.method = 'pickup'
  ) THEN
    RETURN NULL;
  END IF;
  v_from := v_status;

  SELECT
    COUNT(*) > 0,
    COALESCE(bool_or(s.state <> 'created'), false),
    COALESCE(
      bool_and(s.state IN ('delivered', 'returned', 'lost')) AND bool_or(s.state = 'delivered'),
      false
    )
  INTO v_any, v_gone, v_done
  FROM cartlify.order_shipments AS s
  WHERE s."orderId" = p_order_id
    AND s."returnId" IS NULL
    AND s.direction = 'to_buyer'
    AND s.state NOT IN ('void_pending', 'voided');

  -- a refusal that is open, or a parcel back at the shop or lost with a unit no statement holds (a
  -- row whose money was refused gives its units back): the admin tells what became of it first (the
  -- alerts parcels_coming_back and parcels_lost)
  v_done := v_done
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.returns AS r
      WHERE r."orderId" = p_order_id AND r.reason = 'refused' AND r."closedAt" IS NULL
    )
    AND NOT EXISTS (
      SELECT 1
      FROM cartlify.order_shipments AS s
      JOIN cartlify.shipment_boxes AS b ON b."shipmentId" = s.id
      CROSS JOIN LATERAL jsonb_array_elements(b.items) AS e
      WHERE s."orderId" = p_order_id
        AND s."returnId" IS NULL
        AND s.direction = 'to_buyer'
        AND s.state IN ('returned', 'lost')
        AND (e.value ->> 'quantity')::integer
          > cartlify.item_units_stated ((e.value ->> 'orderItemId')::integer)
    )
    -- a unit that travels (bought, less what came back with the statements) no live parcel holds:
    -- the parcel of it is still to make (a carrier) or to send by hand (manual, an order made manual
    -- after the carrier took a parcel of it)
    AND NOT EXISTS (
      SELECT 1
      FROM cartlify.order_items AS oi
      WHERE oi."orderId" = p_order_id
        AND oi.quantity - (
          SELECT COALESCE(SUM(i.quantity), 0)
          FROM cartlify.return_items AS i
          WHERE i."orderItemId" = oi.id AND i.goods IN ('to_stock', 'written_off', 'lost')
        ) > (
          SELECT COALESCE(SUM((e.value ->> 'quantity')::integer), 0)
          FROM cartlify.order_shipments AS s
          JOIN cartlify.shipment_boxes AS b ON b."shipmentId" = s.id
          CROSS JOIN LATERAL jsonb_array_elements(b.items) AS e
          WHERE s."orderId" = p_order_id
            AND s."returnId" IS NULL
            AND s.direction = 'to_buyer'
            AND s.state NOT IN ('void_pending', 'voided')
            AND (e.value ->> 'orderItemId')::integer = oi.id
        )
    );

  IF v_status = 'paid' AND v_gone AND v_holds = '[]'::jsonb THEN
    UPDATE cartlify.orders
    SET status = 'shipped', "statusMails" = "statusMails" || '["shipped"]'::jsonb
    WHERE id = p_order_id;
    v_status := 'shipped';
  END IF;

  IF v_status = 'shipped' AND v_done THEN
    UPDATE cartlify.orders
    SET
      status = 'delivered',
      "statusMails" = "statusMails" || '["delivered"]'::jsonb,
      "deliveredAt" = LEAST(
        (
          SELECT MAX(s."deliveredAt")
          FROM cartlify.order_shipments AS s
          WHERE s."orderId" = p_order_id
            AND s."returnId" IS NULL
            AND s.direction = 'to_buyer'
            AND s.state = 'delivered'
        ),
        date_trunc('milliseconds', now() AT TIME ZONE 'UTC')
      )
    WHERE id = p_order_id;
    v_status := 'delivered';
  ELSIF v_status = 'delivered' AND v_any AND NOT v_done THEN
    UPDATE cartlify.orders
    SET status = 'shipped', "statusMails" = "statusMails" || '["delivery_corrected"]'::jsonb
    WHERE id = p_order_id;
    v_status := 'shipped';
  ELSIF v_status = 'delivered' AND v_done THEN
    -- the parcels dated anew (a delivery of the carrier over the one an admin marked): the order is
    -- delivered at the latest of them, the period of withdrawal with it
    UPDATE cartlify.orders AS o
    SET "deliveredAt" = x.at
    FROM (
      SELECT LEAST(MAX(s."deliveredAt"), date_trunc('milliseconds', now() AT TIME ZONE 'UTC')) AS at
      FROM cartlify.order_shipments AS s
      WHERE s."orderId" = p_order_id
        AND s."returnId" IS NULL
        AND s.direction = 'to_buyer'
        AND s.state = 'delivered'
    ) AS x
    WHERE o.id = p_order_id AND x.at IS NOT NULL AND o."deliveredAt" IS DISTINCT FROM x.at;
  END IF;

  RETURN CASE WHEN v_status IS DISTINCT FROM v_from THEN v_status END;
END;
$$;

-- A parcel to the buyer of an order recorded or moved: its order follows (follow_order_parcels)
CREATE OR REPLACE FUNCTION cartlify.order_shipments_follow_order () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  PERFORM cartlify.follow_order_parcels (NEW."orderId");
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_shipments_follow_order ON cartlify.order_shipments;

CREATE TRIGGER trg_order_shipments_follow_order
AFTER INSERT OR UPDATE OF state ON cartlify.order_shipments FOR EACH ROW
WHEN (NEW."returnId" IS NULL AND NEW.direction = 'to_buyer')
EXECUTE FUNCTION cartlify.order_shipments_follow_order ();

-- A paid order nothing holds any more (root decided, the bank or the provider closed what held it):
-- the parcels the carrier took meanwhile send it now (follow_order_parcels)
CREATE OR REPLACE FUNCTION cartlify.orders_follow_parcels_unheld () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  PERFORM cartlify.follow_order_parcels (NEW.id);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_follow_parcels_unheld ON cartlify.orders;

CREATE TRIGGER trg_orders_follow_parcels_unheld
AFTER UPDATE OF holds ON cartlify.orders FOR EACH ROW
WHEN (OLD.holds <> '[]'::jsonb AND NEW.holds = '[]'::jsonb AND NEW.status = 'paid')
EXECUTE FUNCTION cartlify.orders_follow_parcels_unheld ();

-- A statement of the order changed what its parcels wait for: one that holds the units of a parcel
-- back at the shop or lost (made, or its money refused, which gives them back), a refusal closed.
-- The order follows its parcels then (follow_order_parcels), at the end of the transaction, after
-- every step of the statements in it (a statement of an admin follows them itself before, and mails
-- the buyer); the move is a step of the statement in the journal of the statements
CREATE OR REPLACE FUNCTION cartlify.returns_follow_parcels () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_return integer;
  v_order  integer;
  v_from   cartlify."OrderStatus";
  v_to     cartlify."OrderStatus";
BEGIN
  IF TG_TABLE_NAME = 'returns' THEN
    v_return := NEW.id;
    v_order := NEW."orderId";
  ELSE
    v_return := NEW."returnId";
    SELECT r."orderId" INTO v_order FROM cartlify.returns AS r WHERE r.id = NEW."returnId";
  END IF;

  SELECT o.status INTO v_from FROM cartlify.orders AS o WHERE o.id = v_order;
  v_to := cartlify.follow_order_parcels (v_order);
  IF v_to IS NOT NULL THEN
    PERFORM cartlify.log_return_step (
      v_return,
      'return.order_status',
      cartlify.return_step_meta (jsonb_build_array(jsonb_build_array('status', v_from, v_to)))
    );
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_returns_follow_parcels ON cartlify.returns;

CREATE CONSTRAINT TRIGGER trg_returns_follow_parcels
AFTER INSERT OR UPDATE OF "closedAt" ON cartlify.returns
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.returns_follow_parcels ();

DROP TRIGGER IF EXISTS trg_return_items_follow_parcels ON cartlify.return_items;

CREATE CONSTRAINT TRIGGER trg_return_items_follow_parcels
AFTER INSERT OR UPDATE OF money ON cartlify.return_items
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.returns_follow_parcels ();

-- A box of a parcel is written once: nothing of it changes, but the retention cleanup empties
-- the link of its label and its number at the carrier (they lead to the recipient).
CREATE OR REPLACE FUNCTION cartlify.shipment_boxes_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['labelUrl', 'trackingNumber']
     AND NEW."labelUrl" IS NULL AND NEW."trackingNumber" IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SHIPMENT_BOX_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_shipment_boxes_update_columns ON cartlify.shipment_boxes;

CREATE TRIGGER trg_shipment_boxes_update_columns
BEFORE UPDATE ON cartlify.shipment_boxes FOR EACH ROW
EXECUTE FUNCTION cartlify.shipment_boxes_update_columns ();

-- True for the items of a box (db/06, shipment_boxes_items_chk): a list of 1 to 1000 objects
-- { orderItemId, quantity } and nothing else in them, both whole numbers above 0 (an id that fits an
-- integer, up to a million units), each item once.
CREATE OR REPLACE FUNCTION cartlify.shipment_box_items_valid (p_items jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_item jsonb;
  v_ids  bigint[] := ARRAY[]::bigint[];
  v_id   bigint;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
     OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 1000 THEN
    RETURN false;
  END IF;

  FOR v_item IN SELECT e FROM jsonb_array_elements(p_items) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object' THEN
      RETURN false;
    END IF;

    IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_item) AS k)
         IS DISTINCT FROM ARRAY['orderItemId', 'quantity']
       OR jsonb_typeof(v_item -> 'orderItemId') <> 'number'
       OR jsonb_typeof(v_item -> 'quantity') <> 'number'
       OR (v_item ->> 'orderItemId') !~ '^[1-9][0-9]{0,9}$'
       OR (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,5}$' THEN
      RETURN false;
    END IF;

    v_id := (v_item ->> 'orderItemId')::bigint;
    IF v_id > 2147483647 OR v_id = ANY (v_ids) THEN
      RETURN false;
    END IF;
    v_ids := v_ids || v_id;
  END LOOP;

  RETURN true;
END;
$$;

-- Guard of the boxes, before a box is written: its parcel is a parcel to the buyer of an order
-- (SHIPMENT_BOX_SHIPMENT_INVALID); every item of it is an item of that order
-- (SHIPMENT_BOX_ITEM_INVALID); the live parcels of the order (not waiting for their void, not
-- voided) never hold more units of an item than were bought
-- (SHIPMENT_BOX_ITEMS_EXCEED). The boxes of an order are written one after another (the order is
-- locked). Items of a wrong shape are left to shipment_boxes_items_chk. The time is the database's.
CREATE OR REPLACE FUNCTION cartlify.shipment_boxes_before_insert () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
BEGIN
  NEW."createdAt" := now() AT TIME ZONE 'UTC';

  IF NOT cartlify.shipment_box_items_valid (NEW.items) THEN
    RETURN NEW;
  END IF;

  SELECT s."orderId" INTO v_order_id
  FROM cartlify.order_shipments AS s
  WHERE s.id = NEW."shipmentId" AND s."returnId" IS NULL AND s.direction = 'to_buyer';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SHIPMENT_BOX_SHIPMENT_INVALID';
  END IF;

  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(NEW.items) AS e
    WHERE NOT EXISTS (
      SELECT 1 FROM cartlify.order_items AS i
      WHERE i.id = (e ->> 'orderItemId')::integer AND i."orderId" = v_order_id
    )
  ) THEN
    RAISE EXCEPTION 'SHIPMENT_BOX_ITEM_INVALID';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT (e ->> 'orderItemId')::integer AS item_id, sum((e ->> 'quantity')::integer) AS units
      FROM (
        SELECT b.items
        FROM cartlify.shipment_boxes AS b
        JOIN cartlify.order_shipments AS s ON s.id = b."shipmentId"
        WHERE s."orderId" = v_order_id
          AND s."returnId" IS NULL
          AND s.direction = 'to_buyer'
          AND s.state NOT IN ('void_pending', 'voided')
        UNION ALL
        SELECT NEW.items
      ) AS boxes
      CROSS JOIN LATERAL jsonb_array_elements(boxes.items) AS e
      GROUP BY 1
    ) AS packed
    JOIN cartlify.order_items AS i ON i.id = packed.item_id
    WHERE packed.units > i.quantity
  ) THEN
    RAISE EXCEPTION 'SHIPMENT_BOX_ITEMS_EXCEED';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shipment_boxes_before_insert ON cartlify.shipment_boxes;

CREATE TRIGGER trg_shipment_boxes_before_insert
BEFORE INSERT ON cartlify.shipment_boxes FOR EACH ROW
EXECUTE FUNCTION cartlify.shipment_boxes_before_insert ();

-- An order cancelled before the carrier took its parcels: every parcel of the delivery provider
-- that is only made (created) waits for its void (void_pending), whatever cancelled the order (a
-- statement of the buyer or of an admin, a decision on a hold); the worker of the voids takes it
-- from there.
CREATE OR REPLACE FUNCTION cartlify.orders_after_cancel_void_parcels () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.order_shipments AS s
  SET state = 'void_pending'
  WHERE s."orderId" = NEW.id AND s.state = 'created';

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_after_cancel_void_parcels ON cartlify.orders;

CREATE TRIGGER trg_orders_after_cancel_void_parcels
AFTER UPDATE OF status ON cartlify.orders FOR EACH ROW
WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled')
EXECUTE FUNCTION cartlify.orders_after_cancel_void_parcels ();

-- Voids a parcel of the delivery provider the carrier never took: the worker of the voids once the
-- provider voided it, an admin after the carrier cancelled it in its dashboard (a carrier the
-- provider cannot ask), or an admin who made it wrong and makes it again. Only a parcel that is
-- made or waits for its void (ORDER_PARCEL_STATE_INVALID); an admin, root or the system
-- (ORDER_PARCEL_FORBIDDEN); ORDER_PARCEL_NOT_FOUND for a parcel of the provider there is not. The
-- shop owes the carrier nothing for it: its cost in the money journal corrected to
-- nothing. The answer is { shipmentId, orderId, oldCost, changed }: oldCost the cost it had (text,
-- two decimals; null while no line named it), changed a line was written.
CREATE OR REPLACE FUNCTION cartlify.void_order_parcel (p_shipment_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_user_id  integer;
  v_state    cartlify."ParcelState";
  v_first    integer;
  v_old      numeric;
  v_changed  boolean := false;
BEGIN
  IF NOT cartlify.is_admin () THEN
    RAISE EXCEPTION 'ORDER_PARCEL_FORBIDDEN';
  END IF;

  SELECT s."orderId" INTO v_order_id
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id AND s."providerParcelId" IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_PARCEL_NOT_FOUND';
  END IF;

  -- the voids and the costs of the parcels of an order go one after another
  SELECT o."userId" INTO v_user_id FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  SELECT s.state INTO v_state
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id
  FOR UPDATE;

  IF v_state NOT IN ('created', 'void_pending') THEN
    RAISE EXCEPTION 'ORDER_PARCEL_STATE_INVALID';
  END IF;

  -- the parcel stays a send the shop counted a cost for: the reports keep the cost in the period
  -- it was written in, and the carrier gives it back (money.shipping_refund) in the period of the void
  UPDATE cartlify.order_shipments AS s
  SET state = 'voided'
  WHERE s.id = p_shipment_id;

  SELECT min(l.id) FILTER (WHERE l.event = 'money.shipping_cost'), COALESCE(-SUM(l.amount), 0)
  INTO v_first, v_old
  FROM cartlify.money_log AS l
  -- what the shop pays the carrier: money a carrier paid the shop (money.received and its
  -- corrections) carries the way it came
  WHERE l."orderShipmentId" = p_shipment_id AND l.purpose = 'shipping' AND l.method IS NULL;

  IF v_first IS NOT NULL AND v_old <> 0 THEN
    PERFORM cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.shipping_refund',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', v_old,
        'orderId', v_order_id,
        'userId', v_user_id,
        'orderShipmentId', p_shipment_id,
        'coversId', v_first
      )
    );

    v_changed := true;
  END IF;

  RETURN jsonb_build_object(
    'shipmentId', p_shipment_id,
    'orderId', v_order_id,
    'oldCost', CASE WHEN v_first IS NOT NULL THEN to_char(v_old, 'FM99999999990.00') END,
    'changed', v_changed
  );
END;
$$;

-- Guard of chat threads: a chat keeps its user or guest, a closed chat stays closed, a request
-- for an admin is made now, never earlier (the queue goes by adminRequestedAt; a minute is left
-- for the clock of the server). migrate_guest_data_to_user, a step of the database, makes a
-- guest chat a chat of the user. The close is set once, with the change to closed, by an admin,
-- root, the system or a step of the database, and the closer is the actor (or none: the system, a
-- deleted account); after it only a link or the closer may go, when the order, the statement or the
-- account is gone. The first message of an admin is set once, by an admin or root; the warning that
-- the chat closes soon only the system sets.
CREATE OR REPLACE FUNCTION cartlify.chat_threads_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF OLD."closedAt" IS NOT NULL THEN
    IF NEW."closedAt" IS DISTINCT FROM OLD."closedAt"
       OR NEW."closeOutcome" IS DISTINCT FROM OLD."closeOutcome"
       OR NEW."closeNote" IS DISTINCT FROM OLD."closeNote"
       OR (NEW."closeOrderId" IS DISTINCT FROM OLD."closeOrderId" AND NEW."closeOrderId" IS NOT NULL)
       OR (NEW."closeReturnId" IS DISTINCT FROM OLD."closeReturnId" AND NEW."closeReturnId" IS NOT NULL)
       OR (NEW."closedById" IS DISTINCT FROM OLD."closedById" AND NEW."closedById" IS NOT NULL) THEN
      RAISE EXCEPTION 'CHAT_THREAD_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW."closedAt" IS NOT NULL
     OR NEW."closeOutcome" IS NOT NULL
     OR NEW."closeNote" IS NOT NULL
     OR NEW."closeOrderId" IS NOT NULL
     OR NEW."closeReturnId" IS NOT NULL
     OR NEW."closedById" IS NOT NULL
     OR (OLD.status = 'open' AND NEW.status = 'closed') THEN
    -- staff or the system, or a step of the database (migrate_guest_data_to_user closes a chat of
    -- the guest the user has one open beside, without an outcome)
    IF NOT (
      (cartlify.is_admin() OR current_user = 'cartlify_owner')
      AND OLD.status = 'open'
      AND NEW.status = 'closed'
      AND NEW."closedAt" IS NOT NULL
      AND NEW."closedAt" >= (now() AT TIME ZONE 'UTC') - interval '1 minute'
      AND (NEW."closedById" IS NULL OR NEW."closedById" = cartlify.current_actor_id())
    ) THEN
      RAISE EXCEPTION 'CHAT_THREAD_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW."adminJoinedAt" IS DISTINCT FROM OLD."adminJoinedAt"
     AND NOT (
       OLD."adminJoinedAt" IS NULL
       AND cartlify.is_admin()
       AND cartlify.current_actor_id() IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'CHAT_THREAD_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW."autoCloseWarnedAt" IS DISTINCT FROM OLD."autoCloseWarnedAt"
     AND NOT (cartlify.is_admin() AND cartlify.current_actor_id() IS NULL) THEN
    RAISE EXCEPTION 'CHAT_THREAD_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF (
       cartlify.is_owner_or_admin(NEW."userId")
       OR (
         cartlify.current_actor_role() = 'GUEST'
         AND NEW."guestId" = cartlify.current_guest_id()
       )
     )
     AND NEW."userId" IS NOT DISTINCT FROM OLD."userId"
     AND NEW."guestId" IS NOT DISTINCT FROM OLD."guestId"
     AND (OLD.status <> 'closed' OR NEW.status = 'closed')
     AND (
       NEW."adminRequestedAt" IS NULL
       OR NEW."adminRequestedAt" IS NOT DISTINCT FROM OLD."adminRequestedAt"
       OR NEW."adminRequestedAt" >= (now() AT TIME ZONE 'UTC') - interval '1 minute'
     ) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW."userId" IS NOT NULL
     AND NEW."guestId" IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'CHAT_THREAD_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_chat_threads_update_columns ON cartlify.chat_threads;

CREATE TRIGGER trg_chat_threads_update_columns
BEFORE UPDATE ON cartlify.chat_threads FOR EACH ROW
EXECUTE FUNCTION cartlify.chat_threads_update_columns ();

-- Guard of admin alert settings: an admin or root changes whether a kind of their alerts is on,
-- its numbers (the threshold, the window) and its mails (mail; mailedCount and mailedAt, written by
-- the pass of the alert mails in the context of the person), never whose the row is or which kind.
CREATE OR REPLACE FUNCTION cartlify.admin_alert_settings_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['subscribed', 'threshold', 'window', 'mail', 'mailedCount', 'mailedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ADMIN_ALERT_SETTING_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_admin_alert_settings_update_columns ON cartlify.admin_alert_settings;

CREATE TRIGGER trg_admin_alert_settings_update_columns
BEFORE UPDATE ON cartlify.admin_alert_settings FOR EACH ROW
EXECUTE FUNCTION cartlify.admin_alert_settings_update_columns ();

-- The people the pass of the alert mails works for (decision 20 of the check of the logic): an admin
-- or root, not deleted, with a kind of alerts they get mails of. The system only; it reads the rows
-- of every person, nothing but who they are.
CREATE OR REPLACE FUNCTION cartlify.alert_mail_people () RETURNS TABLE (user_id integer, role text) LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'ALERT_MAIL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT u.id, u.role::text
  FROM cartlify.users AS u
  WHERE u.role IN ('ADMIN', 'ROOT') AND u."deletedAt" IS NULL
    AND EXISTS (
      SELECT 1 FROM cartlify.admin_alert_settings AS s
      WHERE s."userId" = u.id AND s.mail <> 'none'
    )
  ORDER BY u.id;
END;
$$;

-- Whether some root follows a kind of alerts with its number and its window written (an admin or
-- root asks it after a write of the settings of the kind): the server counts what such a kind needs
-- only while one does (the orders refused within the limit of a parcel, docs/taxes.md). A person
-- reads only their own settings; this says yes or no of all of them, nothing else.
CREATE OR REPLACE FUNCTION cartlify.alert_kind_followed (p_kind text) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_admin() OR cartlify.current_actor_id() IS NULL THEN
    RAISE EXCEPTION 'ADMIN_ALERT_SETTING_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM cartlify.admin_alert_settings AS s
    JOIN cartlify.users AS u ON u.id = s."userId"
    WHERE s.kind = p_kind
      AND s.subscribed
      AND s.threshold IS NOT NULL
      AND s."window" IS NOT NULL
      AND u.role = 'ROOT'
      AND u."deletedAt" IS NULL
  );
END;
$$;

-- Guard of parties: the policy says who (admin or root), this says what. A party changes its name,
-- address, email and country, never its id (products name it by the id) or the day it was made.
CREATE OR REPLACE FUNCTION cartlify.parties_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['name', 'address', 'email', 'country', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'PARTY_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_parties_update_columns ON cartlify.parties;

CREATE TRIGGER trg_parties_update_columns
BEFORE UPDATE ON cartlify.parties FOR EACH ROW
EXECUTE FUNCTION cartlify.parties_update_columns ();

-- Guard of documents: the policy says who (admin or root), this says what. A document changes its
-- title and kind; its file (url, public id, size), its id and its day stay as they were made.
CREATE OR REPLACE FUNCTION cartlify.documents_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['title', 'kind', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'DOCUMENT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_documents_update_columns ON cartlify.documents;

CREATE TRIGGER trg_documents_update_columns
BEFORE UPDATE ON cartlify.documents FOR EACH ROW
EXECUTE FUNCTION cartlify.documents_update_columns ();

-- Guard of legal documents: the policy says who (root), this says what. A published version takes a
-- language more and keeps every one it had: the title and the text of a language once published do
-- not change (LEGAL_DOCUMENT_TEXT_FIXED, a correction is a new version), both have the same
-- languages, the sha256 follows the texts, and nothing else of the row changes. A consent names the
-- language it was given in (legal_acceptances.locale).
CREATE OR REPLACE FUNCTION cartlify.legal_documents_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF NOT v_changed <@ ARRAY['title', 'content', 'sha256'] THEN
    RAISE EXCEPTION 'LEGAL_DOCUMENT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT (NEW.title @> OLD.title AND NEW.content @> OLD.content)
     OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.title) AS k)
        IS DISTINCT FROM (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(NEW.content) AS k) THEN
    RAISE EXCEPTION 'LEGAL_DOCUMENT_TEXT_FIXED' USING ERRCODE = '42501';
  END IF;

  NEW.sha256 := cartlify.legal_hashes_of(NEW.content);

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_legal_documents_update_columns ON cartlify.legal_documents;

CREATE TRIGGER trg_legal_documents_update_columns
BEFORE UPDATE ON cartlify.legal_documents FOR EACH ROW
EXECUTE FUNCTION cartlify.legal_documents_update_columns ();

-- Guard of attribute groups: the policy says who, this says what. A group changes its name and place, never its id or its day.
CREATE OR REPLACE FUNCTION cartlify.attribute_groups_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['name', 'position', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ATTRIBUTE_GROUPS_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_attribute_groups_update_columns ON cartlify.attribute_groups;

CREATE TRIGGER trg_attribute_groups_update_columns
BEFORE UPDATE ON cartlify.attribute_groups FOR EACH ROW
EXECUTE FUNCTION cartlify.attribute_groups_update_columns ();

-- Guard of characteristics: everything a characteristic is described by may change (the type only while the API allows it), never its id or its day.
CREATE OR REPLACE FUNCTION cartlify.attributes_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['name', 'type', 'unit', 'groupId', 'position', 'isMain', 'inFilters', 'decimals', 'minValue', 'maxValue', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ATTRIBUTES_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_attributes_update_columns ON cartlify.attributes;

CREATE TRIGGER trg_attributes_update_columns
BEFORE UPDATE ON cartlify.attributes FOR EACH ROW
EXECUTE FUNCTION cartlify.attributes_update_columns ();

-- Guard of the values of a choice: a value changes its name, place and colour, never the characteristic it belongs to.
CREATE OR REPLACE FUNCTION cartlify.attribute_options_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['name', 'position', 'colorCode', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ATTRIBUTE_OPTIONS_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_attribute_options_update_columns ON cartlify.attribute_options;

CREATE TRIGGER trg_attribute_options_update_columns
BEFORE UPDATE ON cartlify.attribute_options FOR EACH ROW
EXECUTE FUNCTION cartlify.attribute_options_update_columns ();

-- The value a variant holds of a characteristic stays within the type of the characteristic: the
-- column of the value is the one its type asks for, a number has no more digits after the point
-- than the characteristic allows and lies within its bounds, a value of a list is a value of this
-- characteristic, and a choice of one value has one row for a variant. The API says the same with
-- the reason (ATTRIBUTE_VALUE_*); this keeps a row that bypassed it out. A characteristic or a
-- value that is not there is left to the foreign keys. The error is a code (check_violation).
CREATE OR REPLACE FUNCTION cartlify.variant_attribute_values_before_write () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_type cartlify."AttributeType";
  v_decimals integer;
  v_min numeric;
  v_max numeric;
  v_option_attribute integer;
BEGIN
  SELECT a.type, a.decimals, a."minValue", a."maxValue"
  INTO v_type, v_decimals, v_min, v_max
  FROM cartlify.attributes AS a
  WHERE a.id = NEW."attributeId";

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF NOT (
    CASE v_type
      WHEN 'text' THEN NEW."textValue" IS NOT NULL
      WHEN 'number' THEN NEW."numberValue" IS NOT NULL
      WHEN 'boolean' THEN NEW."boolValue" IS NOT NULL
      ELSE NEW."optionId" IS NOT NULL
    END
    AND num_nonnulls(NEW."textValue", NEW."numberValue", NEW."boolValue", NEW."optionId") = 1
  ) THEN
    RAISE EXCEPTION 'ATTRIBUTE_VALUE_INVALID'
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_type = 'number' THEN
    IF NEW."numberValue" <> round(NEW."numberValue", COALESCE(v_decimals, 0)) THEN
      RAISE EXCEPTION 'ATTRIBUTE_VALUE_TOO_PRECISE'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_min IS NOT NULL AND NEW."numberValue" < v_min THEN
      RAISE EXCEPTION 'ATTRIBUTE_VALUE_TOO_SMALL'
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_max IS NOT NULL AND NEW."numberValue" > v_max THEN
      RAISE EXCEPTION 'ATTRIBUTE_VALUE_TOO_LARGE'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_type IN ('option', 'options') THEN
    SELECT o."attributeId"
    INTO v_option_attribute
    FROM cartlify.attribute_options AS o
    WHERE o.id = NEW."optionId";

    IF FOUND AND v_option_attribute <> NEW."attributeId" THEN
      RAISE EXCEPTION 'ATTRIBUTE_OPTION_NOT_FOUND'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- one value of a choice: the row of the variant is locked, so two rows made at once meet here
  -- (a row of a text, a number and yes/no is held by the unique index; the values of a set differ
  -- by the value)
  IF v_type = 'option' THEN
    PERFORM 1
    FROM cartlify.product_variants AS v
    WHERE v.id = NEW."variantId"
    FOR NO KEY UPDATE;

    IF EXISTS (
      SELECT 1
      FROM cartlify.variant_attribute_values AS x
      WHERE x."variantId" = NEW."variantId"
        AND x."attributeId" = NEW."attributeId"
        AND x.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'ATTRIBUTE_VALUE_REPEATED'
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_variant_attribute_values_before_write ON cartlify.variant_attribute_values;

CREATE TRIGGER trg_variant_attribute_values_before_write
BEFORE INSERT OR UPDATE ON cartlify.variant_attribute_values FOR EACH ROW
EXECUTE FUNCTION cartlify.variant_attribute_values_before_write ();

-- Guard of the values of variants: the policy says who, this says what. A row keeps its variant and
-- its characteristic for good; only the value changes.
CREATE OR REPLACE FUNCTION cartlify.variant_attribute_values_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF v_changed <@ ARRAY['textValue', 'numberValue', 'boolValue', 'optionId'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'VARIANT_ATTRIBUTE_VALUES_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_variant_attribute_values_update_columns ON cartlify.variant_attribute_values;

CREATE TRIGGER trg_variant_attribute_values_update_columns
BEFORE UPDATE ON cartlify.variant_attribute_values FOR EACH ROW
EXECUTE FUNCTION cartlify.variant_attribute_values_update_columns ();

-- A characteristic whose type is changed while a variant holds a value of it would leave values of
-- the old type behind (the API refuses the change with ATTRIBUTE_TYPE_LOCKED and the numbers; this
-- is the net under it, for every role).
CREATE OR REPLACE FUNCTION cartlify.attributes_type_locked () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type IS DISTINCT FROM OLD.type
     AND EXISTS (
       SELECT 1 FROM cartlify.variant_attribute_values AS x WHERE x."attributeId" = OLD.id
     ) THEN
    RAISE EXCEPTION 'ATTRIBUTE_TYPE_LOCKED'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_attributes_type_locked ON cartlify.attributes;

CREATE TRIGGER trg_attributes_type_locked
BEFORE UPDATE OF type ON cartlify.attributes FOR EACH ROW
EXECUTE FUNCTION cartlify.attributes_type_locked ();

-- Guard of the stock log: a line is history, written once by the functions that move the stock
-- and never changed or removed. The policies of db/03 deny every update and delete already; this
-- guard says it a second time for a role that would skip them. The one change: the cleanup of the
-- retention terms (cleanup_return_addresses, the owner) empties the address and the browser of a
-- line, nothing else. A superuser (a data script by hand, such as the cleanup of a development
-- database) is not checked, as rls does not check it either. The refusal is STOCK_LOG_APPEND_ONLY
-- with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.stock_log_append_only () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND current_user = 'cartlify_owner'
     AND NEW.ip IS NULL
     AND NEW."userAgent" IS NULL
     AND to_jsonb(NEW) - 'ip' - 'userAgent' = to_jsonb(OLD) - 'ip' - 'userAgent' THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'STOCK_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

-- Guard of the journal of the admins: a line is never changed. The policies of db/03 deny every
-- update but the owner's; the one change of the owner is the data of a person in the changes
-- (below), nothing else. A superuser is not checked. The refusal is ADMIN_AUDIT_LOG_APPEND_ONLY with
-- the code 42501.
CREATE OR REPLACE FUNCTION cartlify.admin_audit_log_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- anonymize_admin_audit_person and the cleanups of the terms: the data of a person in the
  -- changes become the word anonymized, nothing else of the line changes
  IF current_user = 'cartlify_owner'
     AND NEW.meta IS NOT DISTINCT FROM cartlify.audit_meta_anonymized(OLD.meta)
     AND to_jsonb(NEW) - 'meta' = to_jsonb(OLD) - 'meta' THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ADMIN_AUDIT_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_admin_audit_log_update_columns ON cartlify.admin_audit_log;

CREATE TRIGGER trg_admin_audit_log_update_columns
BEFORE UPDATE ON cartlify.admin_audit_log FOR EACH ROW
EXECUTE FUNCTION cartlify.admin_audit_log_update_columns ();

-- Guard of the journal of the statements: a line is never changed. The policies of db/03 deny every
-- update but the owner's; the owner empties the address and the browser of a line
-- (cleanup_return_addresses) or makes the notes in its changes the word anonymized
-- (cleanup_return_personal), nothing else. A superuser is not checked. The refusal is
-- RETURN_LOG_APPEND_ONLY with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.return_log_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW.ip IS NULL
     AND NEW."userAgent" IS NULL
     AND to_jsonb(NEW) - 'ip' - 'userAgent' = to_jsonb(OLD) - 'ip' - 'userAgent' THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW.meta IS NOT DISTINCT FROM cartlify.audit_meta_anonymized(OLD.meta)
     AND to_jsonb(NEW) - 'meta' = to_jsonb(OLD) - 'meta' THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'RETURN_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_return_log_update_columns ON cartlify.return_log;

CREATE TRIGGER trg_return_log_update_columns
BEFORE UPDATE ON cartlify.return_log FOR EACH ROW
EXECUTE FUNCTION cartlify.return_log_update_columns ();

DROP TRIGGER IF EXISTS trg_stock_log_append_only ON cartlify.stock_log;

CREATE TRIGGER trg_stock_log_append_only
BEFORE UPDATE OR DELETE ON cartlify.stock_log FOR EACH ROW
EXECUTE FUNCTION cartlify.stock_log_append_only ();

-- Guard of the money journal: a line is history, written once by the functions that move the money
-- and never removed. The policies of db/03 deny every update and delete but the owner's; this guard
-- says what the owner (the functions of the database) may still do to a line, and only from empty:
-- write the id the provider gave a refund (refundId), tell a refund sent (state in_transit to sent
-- with its time), mark a refund the provider made by itself (byDashboard, with the id), write the
-- number the bank gives to follow a refund (bankReference), write what money given back by hand or
-- taken by a bank was for (moneyUse, with its shares in the meta: decide_money_use), and write it
-- again while no line names it (coversId) other than its own failure and no row of a statement took
-- its shares (the marks of rows of statements take them, return_row_shares); what the reception finds
-- lost of a share (record_return_paid_units, as the owner) is written into the meta then too;
-- and what the cleanup of the retention terms does: empty the address and the browser, the words of
-- the provider, and replace a note with the made-up text. A change to anything else, or by any
-- other role, is MONEY_LOG_APPEND_ONLY with the code 42501. A superuser (a data script by hand) is
-- not checked, as rls does not check it either.
CREATE OR REPLACE FUNCTION cartlify.money_log_append_only () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[];
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND current_user = 'cartlify_owner' THEN
    v_changed := ARRAY(
      SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
      WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
    );

    IF NOT EXISTS (
      SELECT 1
      FROM unnest(v_changed) AS c (col)
      WHERE NOT (
        (c.col IN ('ip', 'userAgent') AND (to_jsonb(NEW) -> c.col) = 'null'::jsonb)
        OR (c.col = 'failureText' AND NEW."failureText" IS NULL)
        OR (c.col = 'note' AND NEW.note IN ('Sent outside the app', 'Received outside the app'))
        OR (c.col = 'refundId' AND OLD."refundId" IS NULL)
        OR (c.col IN ('state', 'stateAt') AND OLD.state = 'in_transit' AND NEW.state = 'sent')
        OR (
          c.col = 'byDashboard'
          AND NOT OLD."byDashboard"
          AND NEW."byDashboard"
          AND OLD."refundId" IS NULL
        )
        OR (c.col = 'bankReference' AND OLD."bankReference" IS NULL)
        -- the fee the provider took on the line, once it settled it (record_money_fee)
        OR (c.col IN ('fee', 'feeCurrency', 'feeAt') AND OLD.fee IS NULL)
        OR (
          c.col IN ('moneyUse', 'meta')
          AND OLD.purpose IN ('hand', 'dispute')
          AND (
            (c.col = 'moneyUse' AND OLD."moneyUse" IS NULL)
            OR (c.col = 'meta' AND OLD.meta IS NULL)
            OR (
              NOT EXISTS (
                SELECT 1
                FROM cartlify.money_log AS u
                WHERE u."coversId" = OLD.id AND u.event <> 'money.refund_failed'
              )
              AND NOT EXISTS (
                SELECT 1 FROM cartlify.return_row_shares (OLD."orderId") AS sh WHERE sh.source_id = OLD.id
              )
            )
            OR (
              c.col = 'meta' AND current_user = 'cartlify_owner'
              AND (SELECT count(*) FROM jsonb_array_elements(COALESCE(NEW.meta, '[]'::jsonb)) AS e WHERE e ? 'lost')
                > (SELECT count(*) FROM jsonb_array_elements(COALESCE(OLD.meta, '[]'::jsonb)) AS e WHERE e ? 'lost')
              AND (
                SELECT COALESCE(jsonb_agg(x.e ORDER BY x.o), '[]'::jsonb)
                FROM jsonb_array_elements(COALESCE(NEW.meta, '[]'::jsonb)) WITH ORDINALITY AS x (e, o)
                WHERE NOT x.e ? 'lost'
              ) = (
                SELECT COALESCE(jsonb_agg(x.e ORDER BY x.o), '[]'::jsonb)
                FROM jsonb_array_elements(COALESCE(OLD.meta, '[]'::jsonb)) WITH ORDINALITY AS x (e, o)
                WHERE NOT x.e ? 'lost'
              )
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(NEW.meta, '[]'::jsonb)) AS e
                WHERE e ? 'lost' AND NOT (e ? 'lostOrderItemId' AND e ? 'lostReturnItemId')
              )
            )
          )
        )
      )
    ) THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'MONEY_LOG_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_money_log_append_only ON cartlify.money_log;

CREATE TRIGGER trg_money_log_append_only
BEFORE UPDATE OR DELETE ON cartlify.money_log FOR EACH ROW
EXECUTE FUNCTION cartlify.money_log_append_only ();

-- Guard of the disputes: the description of a dispute is written and kept up to date by the
-- function that follows the provider (the owner); what identifies it (the id at the provider, the
-- payment, the time it opened) never changes. A change by any other role, or of those columns, is
-- PAYMENT_DISPUTE_UPDATE_FORBIDDEN with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.payment_disputes_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND to_jsonb(NEW) - ARRAY[
       'orderId', 'userId', 'reason', 'status', 'evidenceDueBy', 'hasEvidence', 'submissionCount',
       'isChargeRefundable', 'closedAt', 'draftedAt', 'updatedAt'
     ] = to_jsonb(OLD) - ARRAY[
       'orderId', 'userId', 'reason', 'status', 'evidenceDueBy', 'hasEvidence', 'submissionCount',
       'isChargeRefundable', 'closedAt', 'draftedAt', 'updatedAt'
     ] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'PAYMENT_DISPUTE_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_disputes_update_columns ON cartlify.payment_disputes;

CREATE TRIGGER trg_payment_disputes_update_columns
BEFORE UPDATE ON cartlify.payment_disputes FOR EACH ROW
EXECUTE FUNCTION cartlify.payment_disputes_update_columns ();

------------------------------------------------------------
-- SHOP SETTINGS
------------------------------------------------------------
-- The guard of the language of the shop on the texts of a table: a text a row is given has the
-- language of the shop (TEXT_SHOP_LOCALE_MISSING), and no text is given before root sets one
-- (SHOP_LOCALE_NOT_SET). The columns are the arguments of the trigger; a column left as it was is
-- not asked. The guard takes the lock of the language of the shop shared: a change of the language
-- takes it alone (cartlify.texts_missing_locale, src/config/shopSettings.ts), so no text without the
-- new language is written while the change looks for them.
CREATE OR REPLACE FUNCTION cartlify.texts_shop_locale_guard () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  v_shop text;
  v_column text;
  v_value jsonb;
BEGIN
  FOREACH v_column IN ARRAY TG_ARGV LOOP
    v_value := v_new -> v_column;
    CONTINUE WHEN v_value IS NULL OR v_value = 'null'::jsonb;
    CONTINUE WHEN TG_OP = 'UPDATE' AND v_value IS NOT DISTINCT FROM v_old -> v_column;

    IF v_shop IS NULL THEN
      PERFORM pg_advisory_xact_lock_shared(hashtext('cartlify.shop_locale'));
      v_shop := cartlify.shop_setting_now('shopLocale') #>> '{}';
      IF v_shop IS NULL THEN
        RAISE EXCEPTION 'SHOP_LOCALE_NOT_SET';
      END IF;
    END IF;

    IF NOT (v_value ? v_shop) THEN
      RAISE EXCEPTION 'TEXT_SHOP_LOCALE_MISSING';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

-- The texts with no text in this language, for a change of the language of the shop to it: the
-- change waits for every write of a text and for a campaign being scheduled (the lock of the guard
-- above, taken alone; holdShopLocale, src/config/shopSettings.ts) and is refused while any is found.
-- Root alone changes the language. Each table of texts is a branch of the union.
CREATE OR REPLACE FUNCTION cartlify.texts_missing_locale (p_locale text) RETURNS TABLE (entity text, id text) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'TEXTS_FORBIDDEN';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.shop_locale'));

  RETURN QUERY
  SELECT 'category', c.id::text FROM cartlify.categories AS c
  WHERE NOT (c.name ? p_locale) OR (c.description IS NOT NULL AND NOT (c.description ? p_locale))
  UNION ALL
  SELECT 'product', p.id::text FROM cartlify.products AS p
  WHERE p.description IS NOT NULL AND NOT (p.description ? p_locale)
  UNION ALL
  SELECT 'attribute_group', g.id::text FROM cartlify.attribute_groups AS g WHERE NOT (g.name ? p_locale)
  UNION ALL
  SELECT 'attribute', a.id::text FROM cartlify.attributes AS a WHERE NOT (a.name ? p_locale)
  UNION ALL
  SELECT 'attribute_option', o.id::text FROM cartlify.attribute_options AS o WHERE NOT (o.name ? p_locale)
  UNION ALL
  SELECT 'variant_value', x.id::text FROM cartlify.variant_attribute_values AS x
  WHERE x."textValue" IS NOT NULL AND NOT (x."textValue" ? p_locale)
  UNION ALL
  -- the versions in force: nobody agrees to an older one
  SELECT 'legal_document', d.id::text FROM cartlify.legal_documents AS d
  WHERE NOT (d.title ? p_locale AND d.content ? p_locale)
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.legal_documents AS n WHERE n.kind = d.kind AND n.version > d.version
    )
  UNION ALL
  -- a scheduled campaign has each of its texts in the language of the shop (missingInContent,
  -- newsletterContent.helper.ts): the subject, the texts and the titles of the blocks that have one
  SELECT 'newsletter_campaign', m.id::text FROM cartlify.newsletter_campaigns AS m
  WHERE m.status = 'scheduled'
    AND (
      COALESCE(m.content -> 'subject' ->> p_locale, '') !~ '[^[:space:]]'
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(m.content -> 'blocks') AS b
        WHERE (
            b ->> 'type' = 'text'
            AND COALESCE(b -> 'text' ->> p_locale, '') !~ '[^[:space:]]'
          ) OR (
            b ->> 'type' IN ('products', 'category')
            AND jsonb_typeof(b -> 'title') = 'object' AND b -> 'title' <> '{}'::jsonb
            AND COALESCE(b -> 'title' ->> p_locale, '') !~ '[^[:space:]]'
          )
      )
    )
  UNION ALL
  SELECT 'shop_country', c.country FROM cartlify.shop_countries AS c
  WHERE (c."exemptionText" IS NOT NULL AND NOT (c."exemptionText" ? p_locale))
     OR (c."taxNumberLabel" IS NOT NULL AND NOT (c."taxNumberLabel" ? p_locale))
  UNION ALL
  SELECT 'shop_setting', k.key FROM unnest(ARRAY['documentFooter', 'sellerTaxIdLabel']) AS k(key)
  WHERE jsonb_typeof(cartlify.shop_setting_now(k.key)) = 'object'
    AND NOT (cartlify.shop_setting_now(k.key) ? p_locale)
  ORDER BY 1, 2;
END;
$$;

-- One name once in its scope in each language, letter case ignored (a group of characteristics, a
-- characteristic: in the whole directory; a value: in its characteristic). The arguments of the
-- trigger: the code of the refusal and the column of the scope ('' for none). The writes of the names
-- of a table wait for each other (a lock of the table for the transaction), so two at once cannot
-- both take one name: an index cannot see inside the languages of a jsonb.
CREATE OR REPLACE FUNCTION cartlify.texts_unique_guard () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_scope text := NULLIF(TG_ARGV[1], '');
  v_taken boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.name IS NOT DISTINCT FROM OLD.name THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.' || TG_TABLE_NAME || '.name'));

  EXECUTE format(
    'SELECT EXISTS (
       SELECT 1
       FROM cartlify.%I AS r
       CROSS JOIN LATERAL jsonb_each_text(r.name) AS e
       JOIN jsonb_each_text($1) AS n ON n.key = e.key AND lower(n.value) = lower(e.value)
       WHERE r.id <> $2 %s
     )',
    TG_TABLE_NAME,
    CASE WHEN v_scope IS NULL THEN '' ELSE format('AND r.%I = ($3 ->> %L)::integer', v_scope, v_scope) END
  )
  INTO v_taken
  USING NEW.name, NEW.id, to_jsonb(NEW);

  IF v_taken THEN
    RAISE EXCEPTION '%', TG_ARGV[0];
  END IF;

  RETURN NEW;
END;
$$;

-- the guards of the texts of the catalog, of the legal versions and of the countries: the language of
-- the shop in every text; and of the directory: one name once in each language
DROP TRIGGER IF EXISTS trg_categories_texts ON cartlify.categories;

CREATE TRIGGER trg_categories_texts
BEFORE INSERT OR UPDATE OF name, description ON cartlify.categories FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('name', 'description');

DROP TRIGGER IF EXISTS trg_products_texts ON cartlify.products;

CREATE TRIGGER trg_products_texts
BEFORE INSERT OR UPDATE OF description ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('description');

DROP TRIGGER IF EXISTS trg_attribute_groups_texts ON cartlify.attribute_groups;

CREATE TRIGGER trg_attribute_groups_texts
BEFORE INSERT OR UPDATE OF name ON cartlify.attribute_groups FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('name');

DROP TRIGGER IF EXISTS trg_attributes_texts ON cartlify.attributes;

CREATE TRIGGER trg_attributes_texts
BEFORE INSERT OR UPDATE OF name ON cartlify.attributes FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('name');

DROP TRIGGER IF EXISTS trg_attribute_options_texts ON cartlify.attribute_options;

CREATE TRIGGER trg_attribute_options_texts
BEFORE INSERT OR UPDATE OF name ON cartlify.attribute_options FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('name');

DROP TRIGGER IF EXISTS trg_variant_attribute_values_texts ON cartlify.variant_attribute_values;

CREATE TRIGGER trg_variant_attribute_values_texts
BEFORE INSERT OR UPDATE OF "textValue" ON cartlify.variant_attribute_values FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('textValue');

DROP TRIGGER IF EXISTS trg_legal_documents_texts ON cartlify.legal_documents;

CREATE TRIGGER trg_legal_documents_texts
BEFORE INSERT OR UPDATE OF title, content ON cartlify.legal_documents FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('title', 'content');

DROP TRIGGER IF EXISTS trg_shop_countries_texts ON cartlify.shop_countries;

CREATE TRIGGER trg_shop_countries_texts
BEFORE INSERT OR UPDATE OF "exemptionText", "taxNumberLabel" ON cartlify.shop_countries FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_shop_locale_guard ('exemptionText', 'taxNumberLabel');

DROP TRIGGER IF EXISTS trg_attribute_groups_name_unique ON cartlify.attribute_groups;

CREATE TRIGGER trg_attribute_groups_name_unique
BEFORE INSERT OR UPDATE OF name ON cartlify.attribute_groups FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_unique_guard ('ATTRIBUTE_GROUP_NAME_TAKEN', '');

DROP TRIGGER IF EXISTS trg_attributes_name_unique ON cartlify.attributes;

CREATE TRIGGER trg_attributes_name_unique
BEFORE INSERT OR UPDATE OF name ON cartlify.attributes FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_unique_guard ('ATTRIBUTE_NAME_TAKEN', '');

DROP TRIGGER IF EXISTS trg_attribute_options_name_unique ON cartlify.attribute_options;

CREATE TRIGGER trg_attribute_options_name_unique
BEFORE INSERT OR UPDATE OF name, "attributeId" ON cartlify.attribute_options FOR EACH ROW
EXECUTE FUNCTION cartlify.texts_unique_guard ('ATTRIBUTE_OPTION_NAME_TAKEN', 'attributeId');

-- The shape of the value of each setting (db/06, shop_settings_value_chk): a CHECK constraint
-- cannot hold a subquery, so the shape is checked here, in plain functions. The rules between
-- settings (a pickup needs its address and hours, a free delivery a price, the language of the
-- shop is one turned on) are the server's: a row cannot see the rows of the other keys.

-- True for a list of texts, each matching a regular expression, none twice; an empty list is one.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_list_valid (p_value jsonb, p_pattern text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(p_value) = 'array'
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_value) AS e
      WHERE jsonb_typeof(e) <> 'string' OR (e #>> '{}') !~ p_pattern
    )
    AND jsonb_array_length(p_value) = (SELECT count(DISTINCT e) FROM jsonb_array_elements(p_value) AS e);
$$;

-- True for a sum of money of a setting: a number of 0 or more (above 0 unless zero is taken), of at
-- most two digits after the point, at most what an amount of the shop holds. That a currency with no
-- cents has whole amounts only is the server's rule (MONEY_STEP): the currency is the row of another
-- key, which a CHECK cannot read.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_money_valid (p_value jsonb, p_zero boolean) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(
    jsonb_typeof(p_value) = 'number'
      AND (CASE WHEN jsonb_typeof(p_value) = 'number' THEN
        (p_value)::numeric >= 0
        AND (p_zero OR (p_value)::numeric > 0)
        AND (p_value)::numeric <= 99999999.99
        AND (p_value)::numeric = round((p_value)::numeric, 2)
      END),
    false
  );
$$;

-- True for the zones of the delivery (deliveryZones): a list of up to 100 zones, each
-- { name, countries, manualPrice, freeFrom } and nothing else: a name of 1 to 100 characters,
-- trimmed, once; the countries a list of two capital letters, at least one; the price of the manual
-- delivery to the zone 0 or more, null when the manual delivery does not go there; the sum of the
-- items from which every delivery to the zone is free, above 0 or null. A country is in one zone
-- only. That every country of a zone has its record (shop_countries) is the server's rule.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_zones_valid (p_value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_zone      jsonb;
  v_name      text;
  v_names     text[] := ARRAY[]::text[];
  v_countries text[] := ARRAY[]::text[];
  v_country   jsonb;
BEGIN
  IF p_value IS NULL OR jsonb_typeof(p_value) <> 'array' OR jsonb_array_length(p_value) > 100 THEN
    RETURN false;
  END IF;

  FOR v_zone IN SELECT e FROM jsonb_array_elements(p_value) AS e LOOP
    IF jsonb_typeof(v_zone) <> 'object' THEN
      RETURN false;
    END IF;

    IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_zone) AS k)
         IS DISTINCT FROM ARRAY['countries', 'freeFrom', 'manualPrice', 'name']
       OR jsonb_typeof(v_zone -> 'name') <> 'string' THEN
      RETURN false;
    END IF;

    v_name := v_zone ->> 'name';
    IF char_length(v_name) NOT BETWEEN 1 AND 100 OR v_name <> btrim(v_name) OR v_name = ANY (v_names) THEN
      RETURN false;
    END IF;
    v_names := v_names || v_name;

    IF jsonb_typeof(v_zone -> 'manualPrice') <> 'null'
       AND NOT cartlify.shop_setting_money_valid (v_zone -> 'manualPrice', true) THEN
      RETURN false;
    END IF;

    IF jsonb_typeof(v_zone -> 'freeFrom') <> 'null'
       AND NOT cartlify.shop_setting_money_valid (v_zone -> 'freeFrom', false) THEN
      RETURN false;
    END IF;

    IF jsonb_typeof(v_zone -> 'countries') = 'array' AND jsonb_array_length(v_zone -> 'countries') >= 1 THEN
      FOR v_country IN SELECT c FROM jsonb_array_elements(v_zone -> 'countries') AS c LOOP
        IF jsonb_typeof(v_country) <> 'string' OR (v_country #>> '{}') !~ '^[A-Z]{2}$'
           OR (v_country #>> '{}') = ANY (v_countries) THEN
          RETURN false;
        END IF;
        v_countries := v_countries || (v_country #>> '{}');
      END LOOP;
    ELSE
      RETURN false;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

-- True for the address the parcels of the delivery provider go from (deliverySender):
-- { name, street, house, apartment, city, postalCode, country, phone, email } and nothing else; the
-- texts trimmed and not empty, as long as the address of an order takes them (the name up to 200),
-- the apartment and the postal code may be null; the country two capital letters, the phone in the
-- international form, the email up to 254 characters with an @ and no spaces.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_sender_valid (p_value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_field record;
  v_text  text;
BEGIN
  IF p_value IS NULL OR jsonb_typeof(p_value) <> 'object' THEN
    RETURN false;
  END IF;

  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_value) AS k)
       IS DISTINCT FROM ARRAY[
         'apartment', 'city', 'country', 'email', 'house', 'name', 'phone', 'postalCode', 'street'
       ] THEN
    RETURN false;
  END IF;

  FOR v_field IN
    SELECT *
    FROM (
      VALUES
        ('name', 200, false), ('street', 150, false), ('house', 20, false),
        ('apartment', 40, true), ('city', 100, false), ('postalCode', 16, true),
        ('country', 2, false), ('phone', 16, false), ('email', 254, false)
    ) AS f (key, max_length, nullable)
  LOOP
    IF jsonb_typeof(p_value -> v_field.key) = 'null' AND v_field.nullable THEN
      CONTINUE;
    END IF;

    IF jsonb_typeof(p_value -> v_field.key) <> 'string' THEN
      RETURN false;
    END IF;

    v_text := p_value ->> v_field.key;
    IF char_length(v_text) NOT BETWEEN 1 AND v_field.max_length OR v_text <> btrim(v_text) THEN
      RETURN false;
    END IF;
  END LOOP;

  RETURN (p_value ->> 'country') ~ '^[A-Z]{2}$'
    AND (p_value ->> 'phone') ~ '^\+[1-9][0-9]{7,14}$'
    AND (p_value ->> 'email') ~ '^[^@[:space:]]+@[^@[:space:]]+$';
END;
$$;

-- True when the value is of the shape its key takes; false for a key the server does not know.
-- Money is above zero to the cent and at most what an amount of the shop holds; a count is a
-- whole number; a text has the length its field allows; null is "no value" for a setting that
-- may stay without one (the prices, the logo, the seller).
CREATE OR REPLACE FUNCTION cartlify.shop_setting_value_valid (p_key text, p_value jsonb) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v_type text := jsonb_typeof(p_value);
  v_number numeric := CASE WHEN jsonb_typeof(p_value) = 'number' THEN (p_value)::numeric END;
  v_text text := CASE WHEN jsonb_typeof(p_value) = 'string' THEN p_value #>> '{}' END;
  v_whole boolean;
  v_valid boolean;
BEGIN
  v_whole := v_number IS NOT NULL AND v_number = trunc(v_number) AND v_number <= 2147483647;

  CASE p_key
    WHEN 'deliveryMethods' THEN
      v_valid := cartlify.shop_setting_list_valid(p_value, '^(manual|pickup|carrier)$');
    WHEN 'deliveryZones' THEN
      v_valid := cartlify.shop_setting_zones_valid(p_value);
    WHEN 'deliverySender' THEN
      v_valid := v_type = 'null' OR cartlify.shop_setting_sender_valid(p_value);
    WHEN 'enabledLocales' THEN
      v_valid := cartlify.shop_setting_list_valid(p_value, cartlify.locale_code_pattern());
    WHEN 'pickupAddress', 'pickupHours' THEN
      v_valid := char_length(v_text) <= 300;
    WHEN 'shopName', 'emailFromName' THEN
      v_valid := char_length(v_text) <= 100;
    WHEN 'newsletterFromName' THEN
      -- the name the newsletters are sent under: one line of up to 100 characters, no control
      -- character (a line break in a name would split the header of the mail); empty falls back to
      -- emailFromName, then to the name of the shop
      v_valid := v_type = 'string' AND char_length(v_text) <= 100 AND v_text !~ '[[:cntrl:]]';
    WHEN 'newsletterTrustedDomains' THEN
      -- up to 50 host names, each in lower case with at least two labels of letters, digits and
      -- hyphens (a label of up to 63 characters, not starting or ending with a hyphen), the last one
      -- starting with a letter, the whole name of up to 253 characters; no scheme, path, port or dot
      -- at the end; none twice
      v_valid := CASE
        WHEN cartlify.shop_setting_list_valid(
          p_value,
          '^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
        ) THEN jsonb_array_length(p_value) <= 50
        ELSE false
      END;
    WHEN 'emailReplyTo' THEN
      v_valid := char_length(v_text) <= 254;
    WHEN 'logoUrl', 'logoPublicId' THEN
      v_valid := v_type = 'null' OR v_text <> '';
    WHEN 'shopCurrency' THEN
      v_valid := v_text ~ '^[a-z]{3}$';
    WHEN 'reservationMinutes' THEN
      v_valid := v_whole AND v_number > 0;
    WHEN 'paymentPageMinutes' THEN
      v_valid := v_whole AND v_number > 0;
    WHEN 'chatAutoCloseMinutes' THEN
      -- a chat of the support the customer gives no answer in closes after these minutes, up to a day
      v_valid := v_whole AND v_number BETWEEN 1 AND 1440;
    WHEN 'reviewCheckEnabled' THEN
      v_valid := v_type = 'boolean';
    WHEN 'avatarRemovalsLimit', 'reviewRemovalsLimit' THEN
      v_valid := v_whole AND v_number > 0;
    WHEN 'withdrawalGraceDays' THEN
      v_valid := v_whole AND v_number BETWEEN 0 AND 30;
    WHEN 'pickupKeepDays' THEN
      -- the days a pickup waits after it is ready before the reminder, and as many after it before
      -- the refusal of the system
      v_valid := v_whole AND v_number BETWEEN 1 AND 60;
    WHEN 'newsletterLimitCount' THEN
      v_valid := v_whole AND v_number BETWEEN 1 AND 100;
    WHEN 'newsletterLimitDays' THEN
      v_valid := v_whole AND v_number BETWEEN 1 AND 365;
    WHEN 'shopLocale' THEN
      v_valid := cartlify.locale_code_valid(v_text);
    WHEN 'sellerLegalName' THEN
      v_valid := v_type = 'null' OR char_length(v_text) <= 200;
    WHEN 'sellerAddress' THEN
      v_valid := v_type = 'null' OR char_length(v_text) <= 500;
    WHEN 'sellerTaxId' THEN
      v_valid := v_type = 'null' OR char_length(v_text) <= 50;
    WHEN 'sellerEmail' THEN
      v_valid := v_type = 'null' OR char_length(v_text) <= 254;
    WHEN 'sellerPhone' THEN
      v_valid := v_type = 'null' OR char_length(v_text) <= 30;
    WHEN 'sellerCountry', 'pickupCountry' THEN
      v_valid := v_type = 'null' OR v_text ~ '^[A-Z]{2}$';
    WHEN 'vatPayer', 'vatPayerNext', 'invoiceYearly' THEN
      v_valid := v_type IN ('null', 'boolean');
    WHEN 'sellerTaxIdLabel' THEN
      v_valid := v_type = 'null' OR cartlify.texts_valid(p_value, 30);
    WHEN 'maxOrderTotal' THEN
      v_valid := v_type = 'null' OR cartlify.shop_setting_money_valid(p_value, false);
    WHEN 'invoiceMode' THEN
      v_valid := v_type = 'null' OR v_text IN ('every_order', 'on_request');
    WHEN 'invoicePrefix', 'creditNotePrefix' THEN
      -- the series of the documents: what a fiscal service takes as a series too
      v_valid := v_type = 'null' OR v_text ~ '^[A-Z0-9_./-]{1,10}$';
    WHEN 'receiptMoment' THEN
      v_valid := v_type = 'null' OR v_text IN ('payment', 'shipment');
    WHEN 'documentFooter' THEN
      v_valid := v_type = 'null' OR cartlify.texts_valid(p_value, 1000);
    WHEN 'documentLocale' THEN
      v_valid := v_type = 'null' OR v_text IN ('shop', 'buyer');
    ELSE
      v_valid := false;
  END CASE;

  -- a value of another type leaves the test of its key unknown (null), which a CHECK would let
  -- through: unknown is a refusal
  RETURN coalesce(v_valid, false);
END;
$$;

-- Sets what the database owns in a new row of the data of the shop: the time, whatever the row
-- says.
CREATE OR REPLACE FUNCTION cartlify.shop_settings_before_insert () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."createdAt" := clock_timestamp() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shop_settings_before_insert ON cartlify.shop_settings;

CREATE TRIGGER trg_shop_settings_before_insert
BEFORE INSERT ON cartlify.shop_settings FOR EACH ROW
EXECUTE FUNCTION cartlify.shop_settings_before_insert ();

-- Guard: a row is history, added once and never changed or removed. The policies of db/03
-- deny every update and delete already; this guard says it a second time for a role that would
-- skip them (a superuser is not checked, as rls does not check it either). The refusal is
-- SHOP_SETTINGS_APPEND_ONLY with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.shop_settings_append_only () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SHOP_SETTINGS_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_shop_settings_append_only ON cartlify.shop_settings;

CREATE TRIGGER trg_shop_settings_append_only
BEFORE UPDATE OR DELETE ON cartlify.shop_settings FOR EACH ROW
EXECUTE FUNCTION cartlify.shop_settings_append_only ();

-- Guard: a series holds one kind of document (docs/taxes.md): a prefix of the invoices
-- (invoicePrefix: the invoices and the invoices that reverse a credit note) is not one the credit
-- notes are numbered in, nor the other way round (creditNotePrefix), the series a year of it (F2026)
-- included. A prefix may change or go: a new one starts a new series, and the corrections of the
-- documents made go on in the last series (tax_document_series). The refusal is
-- INVOICE_SERIES_TAKEN with the code 23514. As the owner: it reads every document, whoever writes
-- the row.
CREATE OR REPLACE FUNCTION cartlify.shop_settings_series_taken () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_prefix text := NEW.value #>> '{}';
BEGIN
  IF NEW.key IN ('invoicePrefix', 'creditNotePrefix') AND jsonb_typeof(NEW.value) = 'string'
     AND EXISTS (
       SELECT 1 FROM cartlify.tax_documents AS d
       WHERE d.kind = CASE WHEN NEW.key = 'invoicePrefix' THEN 'credit_note' ELSE 'invoice' END::cartlify."TaxDocumentKind"
         AND (
           d.series = v_prefix
           OR (length(d.series) = length(v_prefix) + 4 AND left(d.series, length(v_prefix)) = v_prefix
               AND right(d.series, 4) ~ '^[0-9]{4}$')
         )
     ) THEN
    RAISE EXCEPTION 'INVOICE_SERIES_TAKEN' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shop_settings_series_taken ON cartlify.shop_settings;

CREATE TRIGGER trg_shop_settings_series_taken
BEFORE INSERT ON cartlify.shop_settings FOR EACH ROW
EXECUTE FUNCTION cartlify.shop_settings_series_taken ();

------------------------------------------------------------
-- TAXES: THE COUNTRIES, THE GROUPS, THE DOCUMENTS
------------------------------------------------------------
-- The record of a country the shop sells to holds the rule of its tax and what the rule needs
-- (docs/taxes.md); the rules are general, the numbers and the choices are root's. A refusal names
-- the field that does not fit, with the code check_violation.

-- Checks a record of a country before it is written and owns what the database keeps there: the
-- time of the row and the moment the sales of the last 12 months passed the threshold (heldAt,
-- hold_tax_threshold writes it); a country that joins a group of a threshold takes the state of
-- the group, and a threshold that goes takes its state with it.
-- What each rule needs:
-- - a country with customs takes the rule recipient or buyer_at_receipt, a country without customs
--   any rule but buyer_at_receipt, or none at all (a shop that takes no tax in its own country);
-- - only the rule recipient has the registration with its number, label and kind (all of them with
--   the registration, none without), the limit of a parcel (its sum and both flags, or nothing) and
--   the threshold (its sum and flag; the group and the end only with them);
-- - the rule recipient needs rates; a rule that takes a tax, or a price without the tax of the
--   seller, needs the way the tax comes out of the delivery; the rules without a tax of the seller
--   (none, buyer_at_receipt, recipient across customs) need the price and the text for the
--   documents;
-- - the rates are a list of { group, rate, from }: the group null (the main rate) or a tax group, a
--   rate from 0 to 100 to the hundredth, from null (from the start) or a time; a group starts once at
--   a time and every group named has a rate from the start. That every tax group has a rate is
--   checked at the end of the transaction (shop_countries_group_check), so root may add a group and
--   its rates in one go.
CREATE OR REPLACE FUNCTION cartlify.shop_countries_before_write () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamp := clock_timestamp() AT TIME ZONE 'UTC';
  v_entry jsonb;
  v_key text;
  v_from text;
  v_keys text[] := ARRAY[]::text[];
  v_starts text[] := ARRAY[]::text[];
  v_from_start text[] := ARRAY[]::text[];
  v_needs_price boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."createdAt" := v_now;
    NEW."thresholdHeldAt" := NULL;
    NEW."salesStoppedAt" := NULL;
    NEW."salesStoppedFrom" := NULL;
  ELSE
    NEW.country := OLD.country;
    NEW."createdAt" := OLD."createdAt";
    -- the moments are the database's: a write of root keeps them (hold_tax_threshold and
    -- note_sales_stopped run as the owner)
    IF current_user <> 'cartlify_owner' THEN
      NEW."thresholdHeldAt" := OLD."thresholdHeldAt";
      NEW."salesStoppedAt" := OLD."salesStoppedAt";
      NEW."salesStoppedFrom" := OLD."salesStoppedFrom";
    END IF;
  END IF;

  -- a country that joins a group of a threshold takes the state of the group
  IF NEW."thresholdGroup" IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW."thresholdGroup" IS DISTINCT FROM OLD."thresholdGroup")
     AND EXISTS (
       SELECT 1 FROM cartlify.shop_countries AS c
       WHERE c."thresholdGroup" = NEW."thresholdGroup" AND c.country <> NEW.country
     ) THEN
    SELECT c."thresholdHeldAt"
    INTO NEW."thresholdHeldAt"
    FROM cartlify.shop_countries AS c
    WHERE c."thresholdGroup" = NEW."thresholdGroup" AND c.country <> NEW.country
    ORDER BY c.country
    LIMIT 1;
  END IF;

  -- a threshold that goes takes its state with it; a year starts on the 1st of January unless root
  -- named the month
  IF NEW."thresholdAmount" IS NULL THEN
    NEW."thresholdHeldAt" := NULL;
    NEW."thresholdInitialFrom" := NULL;
    NEW."salesStoppedAt" := NULL;
    NEW."salesStoppedFrom" := NULL;
  ELSIF NEW."thresholdPeriod" = 'year' AND NEW."thresholdStartMonth" IS NULL THEN
    NEW."thresholdStartMonth" := 1;
  END IF;

  IF (NOT NEW."customsFree" AND NEW.rule IS DISTINCT FROM 'recipient' AND NEW.rule IS DISTINCT FROM 'buyer_at_receipt')
     OR (NEW."customsFree" AND NEW.rule = 'buyer_at_receipt') THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_RULE_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.rule IS DISTINCT FROM 'recipient'
     AND (
       NEW.registered OR NEW."taxNumber" IS NOT NULL OR NEW."taxNumberLabel" IS NOT NULL
       OR NEW."taxNumberKind" IS NOT NULL OR NEW."parcelLimit" IS NOT NULL
       OR NEW."parcelLimitWithDelivery" IS NOT NULL OR NEW."parcelLimitWithVat" IS NOT NULL
       OR NEW."thresholdAmount" IS NOT NULL OR NEW."thresholdWithVat" IS NOT NULL
       OR NEW."thresholdGroup" IS NOT NULL OR NEW."thresholdPeriod" IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_RECIPIENT_ONLY' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.registered IS DISTINCT FROM (NEW."taxNumber" IS NOT NULL)
     OR NEW.registered IS DISTINCT FROM (NEW."taxNumberLabel" IS NOT NULL)
     OR NEW.registered IS DISTINCT FROM (NEW."taxNumberKind" IS NOT NULL) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_TAX_NUMBER_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  IF (NEW."parcelLimit" IS NULL) IS DISTINCT FROM (NEW."parcelLimitWithDelivery" IS NULL)
     OR (NEW."parcelLimit" IS NULL) IS DISTINCT FROM (NEW."parcelLimitWithVat" IS NULL) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_PARCEL_LIMIT_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  -- the threshold: its sum, its measure and its period together; a month only of a year
  IF (NEW."thresholdAmount" IS NULL) IS DISTINCT FROM (NEW."thresholdWithVat" IS NULL)
     OR (NEW."thresholdAmount" IS NULL) IS DISTINCT FROM (NEW."thresholdPeriod" IS NULL)
     OR (NEW."thresholdAmount" IS NULL AND NEW."thresholdGroup" IS NOT NULL)
     OR (NEW."thresholdPeriod" = 'rolling_12' AND NEW."thresholdStartMonth" IS NOT NULL)
     OR (NEW."thresholdStartMonth" IS NOT NULL AND NEW."thresholdStartMonth" NOT BETWEEN 1 AND 12) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_THRESHOLD_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.rule = 'recipient' AND jsonb_typeof(NEW.rates) = 'array' AND jsonb_array_length(NEW.rates) = 0 THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_RATES_REQUIRED' USING ERRCODE = 'check_violation';
  END IF;

  v_needs_price := NEW.rule IN ('none', 'buyer_at_receipt') OR (NEW.rule = 'recipient' AND NOT NEW."customsFree");

  IF v_needs_price AND NEW."exportPrice" IS NULL THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_EXPORT_PRICE_REQUIRED' USING ERRCODE = 'check_violation';
  END IF;

  IF v_needs_price AND NEW."exemptionText" IS NULL THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_EXEMPTION_TEXT_REQUIRED' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW."deliveryVat" IS NULL
     AND (NEW.rule IN ('seller', 'recipient') OR (v_needs_price AND NEW."exportPrice" = 'without_seller_vat')) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_DELIVERY_VAT_REQUIRED' USING ERRCODE = 'check_violation';
  END IF;

  -- the rates
  IF NEW.rates IS NULL OR jsonb_typeof(NEW.rates) <> 'array' OR jsonb_array_length(NEW.rates) > 1000 THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  FOR v_entry IN SELECT e FROM jsonb_array_elements(NEW.rates) AS e LOOP
    IF jsonb_typeof(v_entry) <> 'object'
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_entry) AS k)
         IS DISTINCT FROM ARRAY['from', 'group', 'rate']
       OR jsonb_typeof(v_entry -> 'rate') <> 'number'
       OR jsonb_typeof(v_entry -> 'group') NOT IN ('null', 'number')
       OR jsonb_typeof(v_entry -> 'from') NOT IN ('null', 'string') THEN
      RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    IF (v_entry ->> 'rate')::numeric < 0 OR (v_entry ->> 'rate')::numeric > 100
       OR (v_entry ->> 'rate')::numeric <> round((v_entry ->> 'rate')::numeric, 2) THEN
      RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    v_key := COALESCE(v_entry ->> 'group', 'main');
    IF v_key <> 'main' THEN
      IF v_key !~ '^[1-9][0-9]{0,8}$' THEN
        RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
      END IF;

      IF NOT EXISTS (SELECT 1 FROM cartlify.tax_groups AS g WHERE g.id = v_key::integer) THEN
        RAISE EXCEPTION 'TAX_GROUP_NOT_FOUND' USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    v_from := v_entry ->> 'from';
    IF v_from IS NOT NULL THEN
      -- a time in the form the server writes (UTC, to the millisecond at most)
      IF v_from !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$' THEN
        RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
      END IF;

      BEGIN
        PERFORM v_from::timestamptz;
      EXCEPTION WHEN others THEN
        RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
      END;
    ELSE
      v_from_start := v_from_start || v_key;
    END IF;

    IF (v_key || '@' || COALESCE(v_from, '')) = ANY (v_starts) THEN
      RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    v_starts := v_starts || (v_key || '@' || COALESCE(v_from, ''));
    v_keys := v_keys || v_key;
  END LOOP;

  -- every group named, the main rate too, has a rate in force from the start
  IF EXISTS (SELECT 1 FROM unnest(v_keys) AS k WHERE NOT (k = ANY (v_from_start)))
     OR (cardinality(v_keys) > 0 AND NOT ('main' = ANY (v_from_start))) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_RATES_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shop_countries_before_write ON cartlify.shop_countries;

CREATE TRIGGER trg_shop_countries_before_write
BEFORE INSERT OR UPDATE ON cartlify.shop_countries FOR EACH ROW
EXECUTE FUNCTION cartlify.shop_countries_before_write ();

-- At the end of the transaction that wrote a country: a country with rates has a rate from the
-- start for every tax group (SHOP_COUNTRY_GROUP_RATE_MISSING), and the countries of one group of the
-- threshold share its sum, its flag, its period (SHOP_COUNTRY_THRESHOLD_GROUP_MISMATCH). The route of
-- root writes the whole group in one go.
CREATE OR REPLACE FUNCTION cartlify.shop_countries_group_check () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_row cartlify.shop_countries%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM cartlify.shop_countries AS c WHERE c.country = NEW.country;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF jsonb_array_length(v_row.rates) > 0
     AND EXISTS (
       SELECT 1
       FROM cartlify.tax_groups AS g
       WHERE NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements(v_row.rates) AS e
         WHERE e -> 'group' = to_jsonb(g.id) AND e -> 'from' = 'null'::jsonb
       )
     ) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_GROUP_RATE_MISSING' USING ERRCODE = 'check_violation';
  END IF;

  IF v_row."thresholdGroup" IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM cartlify.shop_countries AS c
       WHERE c."thresholdGroup" = v_row."thresholdGroup"
         AND c.country <> v_row.country
         AND (
           c."thresholdAmount", c."thresholdWithVat", c."thresholdPeriod", c."thresholdStartMonth",
           c."thresholdInitialFrom", c."thresholdHeldAt"
         ) IS DISTINCT FROM (
           v_row."thresholdAmount", v_row."thresholdWithVat", v_row."thresholdPeriod",
           v_row."thresholdStartMonth", v_row."thresholdInitialFrom", v_row."thresholdHeldAt"
         )
     ) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_THRESHOLD_GROUP_MISMATCH' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_shop_countries_group_check ON cartlify.shop_countries;

CREATE CONSTRAINT TRIGGER trg_shop_countries_group_check
AFTER INSERT OR UPDATE ON cartlify.shop_countries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.shop_countries_group_check ();

-- At the end of the transaction that added a tax group: every country with rates has a rate from
-- the start for it (SHOP_COUNTRY_GROUP_RATE_MISSING); root adds the group with its rates in one go.
CREATE OR REPLACE FUNCTION cartlify.tax_groups_rates_check () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM cartlify.tax_groups AS g WHERE g.id = NEW.id)
     AND EXISTS (
       SELECT 1
       FROM cartlify.shop_countries AS c
       WHERE jsonb_array_length(c.rates) > 0
         AND NOT EXISTS (
           SELECT 1
           FROM jsonb_array_elements(c.rates) AS e
           WHERE e -> 'group' = to_jsonb(NEW.id) AND e -> 'from' = 'null'::jsonb
         )
     ) THEN
    RAISE EXCEPTION 'SHOP_COUNTRY_GROUP_RATE_MISSING' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_tax_groups_rates_check ON cartlify.tax_groups;

CREATE CONSTRAINT TRIGGER trg_tax_groups_rates_check
AFTER INSERT ON cartlify.tax_groups
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION cartlify.tax_groups_rates_check ();

-- A group a product is in cannot go: as its group (the foreign key refuses too) or as the class of a
-- country (TAX_GROUP_IN_USE). The rates of the countries forget the group with it.
CREATE OR REPLACE FUNCTION cartlify.tax_groups_before_delete () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM cartlify.products AS p
    WHERE p."taxGroupId" = OLD.id
      OR EXISTS (SELECT 1 FROM jsonb_each(p."taxExceptions") AS x WHERE x.value = to_jsonb(OLD.id))
  ) THEN
    RAISE EXCEPTION 'TAX_GROUP_IN_USE' USING ERRCODE = 'check_violation';
  END IF;

  UPDATE cartlify.shop_countries AS c
  SET rates = (
    SELECT COALESCE(jsonb_agg(e ORDER BY n), '[]'::jsonb)
    FROM jsonb_array_elements(c.rates) WITH ORDINALITY AS r (e, n)
    WHERE e -> 'group' IS DISTINCT FROM to_jsonb(OLD.id)
  )
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(c.rates) AS e WHERE e -> 'group' = to_jsonb(OLD.id));

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_tax_groups_before_delete ON cartlify.tax_groups;

CREATE TRIGGER trg_tax_groups_before_delete
BEFORE DELETE ON cartlify.tax_groups FOR EACH ROW
EXECUTE FUNCTION cartlify.tax_groups_before_delete ();

-- The countries that class a product in another group: { country: group id, or null for the main
-- rate }, a country two capital letters, a group one that exists (PRODUCT_TAX_EXCEPTIONS_INVALID,
-- TAX_GROUP_NOT_FOUND).
CREATE OR REPLACE FUNCTION cartlify.products_tax_exceptions_check () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_pair record;
BEGIN
  IF NEW."taxExceptions" IS NULL OR jsonb_typeof(NEW."taxExceptions") <> 'object' THEN
    RAISE EXCEPTION 'PRODUCT_TAX_EXCEPTIONS_INVALID' USING ERRCODE = 'check_violation';
  END IF;

  FOR v_pair IN SELECT x.key, x.value FROM jsonb_each(NEW."taxExceptions") AS x LOOP
    IF v_pair.key !~ '^[A-Z]{2}$' THEN
      RAISE EXCEPTION 'PRODUCT_TAX_EXCEPTIONS_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    CONTINUE WHEN jsonb_typeof(v_pair.value) = 'null';

    IF jsonb_typeof(v_pair.value) <> 'number' OR (v_pair.value #>> '{}') !~ '^[1-9][0-9]{0,8}$' THEN
      RAISE EXCEPTION 'PRODUCT_TAX_EXCEPTIONS_INVALID' USING ERRCODE = 'check_violation';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM cartlify.tax_groups AS g WHERE g.id = (v_pair.value #>> '{}')::integer) THEN
      RAISE EXCEPTION 'TAX_GROUP_NOT_FOUND' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_products_tax_exceptions_check ON cartlify.products;

CREATE TRIGGER trg_products_tax_exceptions_check
BEFORE INSERT OR UPDATE OF "taxExceptions" ON cartlify.products FOR EACH ROW
EXECUTE FUNCTION cartlify.products_tax_exceptions_check ();

-- The next number of a series of documents, without gaps: the lock of the series holds until the
-- end of the transaction that makes the document, so two documents never take one number and a
-- transaction that fails takes none. Internal: the trigger that makes a document calls it.
CREATE OR REPLACE FUNCTION cartlify.tax_document_number (p_series text) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_number integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.tax_documents:' || p_series));

  SELECT COALESCE(MAX(d.number), 0) + 1
  INTO v_number
  FROM cartlify.tax_documents AS d
  WHERE d.series = p_series;

  RETURN v_number;
END;
$$;

-- Sets what the database owns in a new document: the number of an invoice and of a credit note in
-- their series, and the time (whatever the row says).
CREATE OR REPLACE FUNCTION cartlify.tax_documents_before_insert () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('invoice', 'credit_note') AND NEW.series IS NOT NULL THEN
    NEW.number := cartlify.tax_document_number(NEW.series);
  ELSE
    NEW.number := NULL;
  END IF;

  -- the time after the number: the lock of the series may have kept this document waiting, and the
  -- documents of a series follow each other in their numbers and their times alike
  NEW."createdAt" := clock_timestamp() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tax_documents_before_insert ON cartlify.tax_documents;

CREATE TRIGGER trg_tax_documents_before_insert
BEFORE INSERT ON cartlify.tax_documents FOR EACH ROW
EXECUTE FUNCTION cartlify.tax_documents_before_insert ();

-- Guard: a document stays as it was made and is never removed. The steps of the database change
-- only what a receipt keeps of its provider (the state, the number, the link, the code, the text,
-- the tries, the error, the next try, who confirmed it by hand), and the cleanup of the retention
-- term empties the copy of the buyer (to {}). The refusal is TAX_DOCUMENT_APPEND_ONLY with the code
-- 42501; a superuser is not checked, as rls does not check it either.
CREATE OR REPLACE FUNCTION cartlify.tax_documents_append_only () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[];
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'TAX_DOCUMENT_APPEND_ONLY' USING ERRCODE = '42501';
  END IF;

  v_changed := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );

  IF current_user = 'cartlify_owner'
     AND OLD.kind IN ('receipt', 'return_receipt')
     AND v_changed <@ ARRAY[
       'provider', 'receiptState', 'receiptStateAt', 'receiptNumber', 'receiptUrl', 'receiptCode',
       'receiptText', 'receiptAttempts', 'receiptError', 'receiptNextAt', 'receiptConfirmedById'
     ] THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY['buyer']
     AND NEW.buyer = '{}'::jsonb THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'TAX_DOCUMENT_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_tax_documents_append_only ON cartlify.tax_documents;

CREATE TRIGGER trg_tax_documents_append_only
BEFORE UPDATE OR DELETE ON cartlify.tax_documents FOR EACH ROW
EXECUTE FUNCTION cartlify.tax_documents_append_only ();

-- The sales of a span of a threshold to its countries [p_from, p_to), p_to null for until now: the
-- orders paid in it (by their payment in the money journal) and, for a span until now, the
-- confirmed orders that wait for their payment, with the tax or without it (the tax the
-- confirmation fixed). A pickup is no sale to a country; the money that went back later does not
-- lower the sales (a threshold is passed by what was sold). The sum only, nothing of a buyer: the
-- app counts the threshold of a cart under the context of its buyer, and holds the lock of the
-- threshold while it confirms (db/01 gives it the execute right). It reads the orders and the
-- orders of every buyer as their owner (the policies *_select_owner of db/03: an order keeps the
-- moment it was paid, paidAt, the time of its payment in the money journal), whoever asks; a call
-- without an actor is TAX_THRESHOLD_FORBIDDEN.
CREATE OR REPLACE FUNCTION cartlify.tax_threshold_sales (
  p_countries text[],
  p_from timestamp without time zone,
  p_to timestamp without time zone,
  p_with_vat boolean
) RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_sales numeric;
BEGIN
  IF cartlify.current_actor_role() IS NULL THEN
    RAISE EXCEPTION 'TAX_THRESHOLD_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  WITH sold AS (
    SELECT o.id, o.total
    FROM cartlify.orders AS o
    JOIN cartlify.order_deliveries AS d ON d."orderId" = o.id
    WHERE d.country = ANY (p_countries)
      AND d.method <> 'pickup'
      AND (
        (
          o."paidAt" IS NOT NULL
          AND (p_from IS NULL OR o."paidAt" >= p_from)
          AND (p_to IS NULL OR o."paidAt" < p_to)
        )
        OR (p_to IS NULL AND o.confirmed AND o.status = 'waiting')
      )
  )
  SELECT COALESCE(SUM(
    s.total
    - CASE
        WHEN p_with_vat THEN 0
        ELSE
          COALESCE((SELECT SUM(i."taxAmount") FROM cartlify.order_items AS i WHERE i."orderId" = s.id), 0)
          + COALESCE((SELECT dd."taxAmount" FROM cartlify.order_deliveries AS dd WHERE dd."orderId" = s.id), 0)
      END
  ), 0)
  INTO v_sales
  FROM sold AS s;

  RETURN v_sales;
END;
$$;

-- A threshold over the last 12 months whose sales passed it (with the order a confirmation just
-- made) holds the tax of the recipient from now on, for its whole group, until root goes back to
-- the first rule (thresholdInitialFrom after the moment). The database counts the sales itself
-- (tax_threshold_sales of the last 12 months); a threshold of a year, one held already or one not
-- passed changes nothing. True when it holds now. The app calls it in the transaction of the
-- confirmation (db/01 gives the right); it writes as the owner whoever confirms.
CREATE OR REPLACE FUNCTION cartlify.hold_tax_threshold (p_country text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row cartlify.shop_countries%ROWTYPE;
  v_now timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_countries text[];
BEGIN
  IF cartlify.current_actor_role() IS NULL THEN
    RAISE EXCEPTION 'TAX_THRESHOLD_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row FROM cartlify.shop_countries AS c WHERE c.country = p_country;
  IF NOT FOUND OR v_row."thresholdPeriod" IS DISTINCT FROM 'rolling_12' THEN
    RETURN false;
  END IF;
  IF v_row."thresholdHeldAt" IS NOT NULL
     AND (v_row."thresholdInitialFrom" IS NULL OR v_row."thresholdHeldAt" > v_row."thresholdInitialFrom") THEN
    RETURN true;
  END IF;

  v_countries := CASE
    WHEN v_row."thresholdGroup" IS NULL THEN ARRAY[v_row.country]
    ELSE ARRAY(SELECT c.country FROM cartlify.shop_countries AS c WHERE c."thresholdGroup" = v_row."thresholdGroup")
  END;
  IF cartlify.tax_threshold_sales(v_countries, v_now - interval '12 months', NULL, v_row."thresholdWithVat")
     <= v_row."thresholdAmount" THEN
    RETURN false;
  END IF;

  UPDATE cartlify.shop_countries AS c
  SET "thresholdHeldAt" = v_now
  WHERE c.country = ANY (v_countries);
  RETURN true;
END;
$$;

-- A confirmation refused because a threshold passed where the shop is not registered stops the sales
-- of the threshold (TAX_SALES_STOPPED): the first refusal of a period of the threshold (p_from, the
-- start of the period; null for the last 12 months, where a stop counts for 12 months) is kept on
-- every country of the threshold, for the alert tax_sales_stopped of root, whether Redis is there or
-- not. A refusal of a period kept already changes nothing. Any actor of a confirmation: the app calls
-- it in a transaction of its own (the one of the confirmation is rolled back with its refusal); it
-- writes as the owner whoever confirms.
CREATE OR REPLACE FUNCTION cartlify.note_sales_stopped (p_country text, p_from timestamp) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row cartlify.shop_countries%ROWTYPE;
  v_now timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF cartlify.current_actor_role() IS NULL THEN
    RAISE EXCEPTION 'TAX_THRESHOLD_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row FROM cartlify.shop_countries AS c WHERE c.country = p_country;
  IF NOT FOUND OR v_row."thresholdAmount" IS NULL THEN
    RETURN;
  END IF;

  UPDATE cartlify.shop_countries AS c
  SET "salesStoppedAt" = v_now, "salesStoppedFrom" = p_from
  WHERE (c.country = v_row.country
         OR (v_row."thresholdGroup" IS NOT NULL AND c."thresholdGroup" = v_row."thresholdGroup"))
    AND (c."salesStoppedAt" IS NULL
         OR c."salesStoppedFrom" IS DISTINCT FROM p_from
         OR (p_from IS NULL AND c."salesStoppedAt" < v_now - interval '12 months'));
END;
$$;

-- The last value of a setting of the data of the shop root set to something (its latest row that is
-- not null): null when root never did.
CREATE OR REPLACE FUNCTION cartlify.shop_setting_last (p_key text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT s.value FROM cartlify.shop_settings AS s
  WHERE s.key = p_key AND jsonb_typeof(s.value) <> 'null'
  ORDER BY s.id DESC
  LIMIT 1;
$$;

-- The series of a kind of document now: its prefix, with the year of the day of the shop when root
-- asked for a series a year (F2026). Null when the shop makes no invoices (invoiceMode not set). A
-- correction of a document made (p_correction) is numbered whenever the shop had a series of its
-- kind: root took the prefix away, or the choice of a series a year, and the last one set holds.
CREATE OR REPLACE FUNCTION cartlify.tax_document_series (
  p_kind cartlify."TaxDocumentKind",
  p_correction boolean DEFAULT false
) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_key text := CASE WHEN p_kind = 'credit_note' THEN 'creditNotePrefix' ELSE 'invoicePrefix' END;
  v_prefix text := cartlify.shop_setting_now(v_key) #>> '{}';
  v_yearly jsonb := cartlify.shop_setting_now('invoiceYearly');
BEGIN
  IF p_correction AND v_prefix IS NULL THEN
    v_prefix := cartlify.shop_setting_last(v_key) #>> '{}';
  END IF;
  IF p_correction AND jsonb_typeof(v_yearly) IS DISTINCT FROM 'boolean' THEN
    v_yearly := cartlify.shop_setting_last('invoiceYearly');
  END IF;

  -- a new invoice only while the shop makes them; a correction of an invoice made (a credit note, an
  -- invoice that reverses one) whenever its series is there
  IF ((cartlify.shop_setting_now('invoiceMode') #>> '{}') IS NULL AND NOT p_correction)
     OR v_prefix IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_yearly::text = 'true' THEN
    RETURN v_prefix || to_char(cartlify.shop_today(), 'YYYY');
  END IF;

  RETURN v_prefix;
END;
$$;

-- The seller a document of an order names: the name, the address and the country of the shop, and
-- the tax number the sale is taxed under (the number of a country where the shop is registered
-- apart, when the order is taxed there by the rule recipient; else the one of the shop).
CREATE OR REPLACE FUNCTION cartlify.tax_document_seller (p_order_id integer) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_country text;
  v_rule cartlify."TaxRule";
  v_number text;
  v_label jsonb;
BEGIN
  SELECT i."taxCountry", i."taxRule"
  INTO v_country, v_rule
  FROM cartlify.order_items AS i
  WHERE i."orderId" = p_order_id AND i."taxRule" IS NOT NULL
  ORDER BY i.id
  LIMIT 1;

  IF v_rule = 'recipient' THEN
    SELECT c."taxNumber", c."taxNumberLabel"
    INTO v_number, v_label
    FROM cartlify.shop_countries AS c
    WHERE c.country = v_country AND c.registered;
  END IF;

  RETURN jsonb_build_object(
    'name', cartlify.shop_setting_now('sellerLegalName') #>> '{}',
    'address', cartlify.shop_setting_now('sellerAddress') #>> '{}',
    'country', cartlify.shop_setting_now('sellerCountry') #>> '{}',
    'taxNumber', COALESCE(v_number, cartlify.shop_setting_now('sellerTaxId') #>> '{}'),
    'taxNumberLabel', COALESCE(v_label, NULLIF(cartlify.shop_setting_now('sellerTaxIdLabel'), 'null'::jsonb))
  );
END;
$$;

-- The lines of an order as a document holds them, at the moment of the sale: each item (its name,
-- quantity, the price of the line with the tax and the tax in it, the rate) and the delivery by the
-- parts of its rates (one line without a rate when it holds no tax), each with the rule of its tax
-- and the country it is taxed in; the net of a unit to the cent for the eye, the sums of the line
-- exact.
CREATE OR REPLACE FUNCTION cartlify.tax_document_lines (p_order_id integer) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(jsonb_agg(l.line ORDER BY l.n, l.k), '[]'::jsonb)
  FROM (
    SELECT 0 AS n, i.id AS k,
      jsonb_build_object(
        'kind', 'item',
        'orderItemId', i.id,
        'name', COALESCE(
          i."productName",
          jsonb_build_object(COALESCE(cartlify.shop_setting_now('shopLocale') #>> '{}', 'und'), p.name)
        ),
        'quantity', i.quantity,
        'unitNet', round((i."totalPrice" - COALESCE(i."taxAmount", 0)) / i.quantity, cartlify.money_digits()),
        'rate', i."taxRate",
        'rule', i."taxRule",
        'country', i."taxCountry",
        'net', i."totalPrice" - COALESCE(i."taxAmount", 0),
        'tax', COALESCE(i."taxAmount", 0),
        'gross', i."totalPrice"
      ) AS line
    FROM cartlify.order_items AS i
    JOIN cartlify.products AS p ON p.id = i."productId"
    WHERE i."orderId" = p_order_id
    UNION ALL
    SELECT 1, row_number() OVER (),
      jsonb_build_object(
        'kind', 'delivery',
        'orderItemId', NULL,
        'name', NULL,
        'quantity', 1,
        'unitNet', (e ->> 'gross')::numeric - (e ->> 'tax')::numeric,
        'rate', (e ->> 'rate')::numeric,
        'rule', d."taxRule",
        'country', (
          SELECT i."taxCountry" FROM cartlify.order_items AS i WHERE i."orderId" = d."orderId" ORDER BY i.id LIMIT 1
        ),
        'net', (e ->> 'gross')::numeric - (e ->> 'tax')::numeric,
        'tax', (e ->> 'tax')::numeric,
        'gross', (e ->> 'gross')::numeric
      )
    FROM cartlify.order_deliveries AS d
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(d."taxLines", '[]'::jsonb)) AS e
    WHERE d."orderId" = p_order_id
    UNION ALL
    SELECT 1, 0,
      jsonb_build_object(
        'kind', 'delivery', 'orderItemId', NULL, 'name', NULL, 'quantity', 1,
        'unitNet', d.price, 'rate', NULL, 'rule', d."taxRule",
        'country', (
          SELECT i."taxCountry" FROM cartlify.order_items AS i WHERE i."orderId" = d."orderId" ORDER BY i.id LIMIT 1
        ),
        'net', d.price, 'tax', 0, 'gross', d.price
      )
    FROM cartlify.order_deliveries AS d
    WHERE d."orderId" = p_order_id AND d.price > 0
      AND jsonb_array_length(COALESCE(d."taxLines", '[]'::jsonb)) = 0
  ) AS l;
$$;

-- The sums by rate of the lines of a document (the part without a tax under a null rate).
CREATE OR REPLACE FUNCTION cartlify.tax_document_totals (p_lines jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('rate', t.rate, 'net', t.net, 'tax', t.tax, 'gross', t.gross) ORDER BY t.rate NULLS FIRST), '[]'::jsonb)
  FROM (
    SELECT (e ->> 'rate')::numeric AS rate,
      SUM((e ->> 'net')::numeric) AS net,
      SUM((e ->> 'tax')::numeric) AS tax,
      SUM((e ->> 'gross')::numeric) AS gross
    FROM jsonb_array_elements(p_lines) AS e
    GROUP BY (e ->> 'rate')::numeric
  ) AS t;
$$;

-- The language a document of an order is made in (documentLocale, docs/languages.md): the language
-- of the shop, or of the buyer when root chose it and the shop answers in it (the code itself, else
-- its shorter forms one at a time, as lookupLocale of src/helpers/locale.ts: zh-Hant-TW as zh-Hant,
-- then zh), else the language of the shop. Null while root has not chosen: no document is made then, as without invoiceMode. A credit note and a receipt take the
-- language of the document they belong to.
CREATE OR REPLACE FUNCTION cartlify.document_locale (p_order_id integer) RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_choice text := cartlify.shop_setting_now('documentLocale') #>> '{}';
  v_shop text := cartlify.shop_setting_now('shopLocale') #>> '{}';
  v_enabled jsonb := COALESCE(cartlify.shop_setting_now('enabledLocales'), '[]'::jsonb);
  v_buyer text;
BEGIN
  IF v_choice IS NULL OR v_shop IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_choice = 'buyer' THEN
    SELECT u.locale INTO v_buyer
    FROM cartlify.orders AS o
    JOIN cartlify.users AS u ON u.id = o."userId"
    WHERE o.id = p_order_id;
    WHILE v_buyer IS NOT NULL LOOP
      IF v_enabled ? v_buyer THEN
        RETURN v_buyer;
      END IF;
      v_buyer := substring(v_buyer FROM '^(.+)-[^-]+$');
    END LOOP;
  END IF;
  RETURN v_shop;
END;
$$;

-- Makes the invoice of a paid order in the transaction of its payment (pay_order), when the shop
-- makes one: of every order (invoiceMode every_order), or of an order the buyer asked one for
-- (on_request). The invoice keeps the copies of the moment: the seller, the buyer (the recipient
-- and the address of the delivery), the lines and the sums by rate, the text of a sale without
-- tax, the text at the foot; its number is the next of its series (tax_documents_before_insert).
-- Internal: pay_order calls it.
CREATE OR REPLACE FUNCTION cartlify.make_order_invoice (p_order_id integer, p_money_log_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_mode text := cartlify.shop_setting_now('invoiceMode') #>> '{}';
  v_series text := cartlify.tax_document_series('invoice');
  v_order cartlify.orders%ROWTYPE;
  v_delivery cartlify.order_deliveries%ROWTYPE;
  v_lines jsonb;
  v_rule cartlify."TaxRule";
  v_country text;
  v_currency text;
  v_id integer;
BEGIN
  IF v_series IS NULL OR v_mode IS NULL OR cartlify.document_locale(p_order_id) IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_order FROM cartlify.orders AS o WHERE o.id = p_order_id;
  IF v_mode = 'on_request' AND NOT v_order."invoiceRequested" THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_delivery FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id;
  SELECT i."taxRule", i."taxCountry" INTO v_rule, v_country
  FROM cartlify.order_items AS i WHERE i."orderId" = p_order_id ORDER BY i.id LIMIT 1;
  SELECT upper(m.currency) INTO v_currency FROM cartlify.money_log AS m WHERE m.id = p_money_log_id;

  v_lines := cartlify.tax_document_lines(p_order_id);

  INSERT INTO cartlify.tax_documents (
    kind, series, "orderId", "moneyLogId", locale, currency, seller, buyer, lines, totals, details,
    net, tax, gross, "taxCountry", "taxRule"
  )
  SELECT
    'invoice', v_series, p_order_id, p_money_log_id,
    cartlify.document_locale(p_order_id),
    COALESCE(v_currency, upper(cartlify.shop_setting_now('shopCurrency') #>> '{}')),
    cartlify.tax_document_seller(p_order_id),
    jsonb_build_object(
      'name', btrim(v_delivery."recipientFirstName" || ' ' || v_delivery."recipientLastName"),
      'country', v_delivery.country,
      'postalCode', v_delivery."postalCode",
      'city', v_delivery.city,
      'street', v_delivery.street,
      'house', v_delivery.house,
      'apartment', v_delivery.apartment
    ),
    v_lines,
    cartlify.tax_document_totals(v_lines),
    jsonb_build_object(
      'orderId', p_order_id,
      'soldAt', v_order."paidAt",
      'paymentProvider', v_order."paymentProvider",
      'exemptionText', CASE WHEN v_rule IN ('none', 'buyer_at_receipt') THEN (
        SELECT c."exemptionText" FROM cartlify.shop_countries AS c WHERE c.country = v_country
      ) END,
      'footer', NULLIF(cartlify.shop_setting_now('documentFooter'), 'null'::jsonb)
    ),
    (SELECT COALESCE(SUM((e ->> 'net')::numeric), 0) FROM jsonb_array_elements(v_lines) AS e),
    (SELECT COALESCE(SUM((e ->> 'tax')::numeric), 0) FROM jsonb_array_elements(v_lines) AS e),
    (SELECT COALESCE(SUM((e ->> 'gross')::numeric), 0) FROM jsonb_array_elements(v_lines) AS e),
    v_country,
    v_rule
  RETURNING id INTO v_id;

  -- the receipt of the sale, when the shop registers it at the payment
  IF (cartlify.shop_setting_now('receiptMoment') #>> '{}') = 'payment' THEN
    PERFORM cartlify.make_document_receipt(v_id);
  END IF;

  RETURN v_id;
END;
$$;

-- The tax a line of money of an order holds (docs/taxes.md), share by share of the copy of the
-- order (an item; a part of the delivery by its rate), each with its rule and its country: a payment
-- takes the lines of the copy of its part (the goods, the delivery, or all) by their sums; money that
-- went back to the buyer takes what each line has left after the lines counted before it (the
-- payment, the money that went back, the money that came back), the items a statement names by its
-- rows (the meta of the line), else every line of its part, everything for a part whole; each share
-- in proportion to what the line has left, the last taking the rest. The tax of a share is half up
-- and never more than the line has left; a share that takes the rest of a line takes the rest of its
-- tax (the rule of the remainder), so the money of an order and its tax meet to the cent. The shares
-- have the sign of the line. Null for a line of no sale (the money of a send, a late payment, the
-- way back). A deduction for the way back the buyer owes is money the shop kept of a refund of a
-- statement: the sale of that part, so it takes the shares of what the lines of its movement give
-- back (the goods line by the items of its rows, the delivery line by the rates of the delivery),
-- each in proportion, with its own sign (above 0), and the lines of its movement leave it out of
-- what they have left (docs/taxes.md). The credit notes take their lines from it, the report of the
-- tax reads it. Internal: the trigger of the journal calls it.
CREATE OR REPLACE FUNCTION cartlify.money_line_tax_shares (p_line cartlify.money_log) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_out jsonb := '[]'::jsonb;
  v_amount numeric := abs(p_line.amount);
  v_left numeric := abs(p_line.amount);
  v_sign numeric := sign(p_line.amount);
  v_paid boolean := p_line.event = 'money.payment';
  -- a deduction for the way back of a refund of a statement (a transfer, money sent outside the app)
  v_kept boolean := p_line.part = 'deduction' AND p_line.purpose = 'return'
    AND p_line.event IN ('money.refund', 'money.outside');
  v_weights numeric;
  v_share numeric;
  v_tax numeric;
  v_count integer;
  v_n integer := 0;
  r record;
BEGIN
  IF p_line."orderId" IS NULL OR p_line.amount = 0
     OR p_line.purpose IN ('late_payment', 'shipping')
     OR (p_line.part NOT IN ('goods', 'delivery', 'whole') AND NOT v_kept) THEN
    RETURN NULL;
  END IF;

  -- the name of an item is the texts of its languages, as the copy keeps it (the document writes
  -- it in its language)
  CREATE TEMP TABLE IF NOT EXISTS tax_share_targets (
    k integer, kind text, item_id integer, name jsonb, rate jsonb, rule jsonb, country jsonb,
    gross_left numeric, tax_left numeric, weight numeric, in_part boolean, taken numeric
  ) ON COMMIT DROP;
  DELETE FROM tax_share_targets;

  -- each line of the copy with what it holds: all of it for a payment and a deduction (cut down to
  -- its movement below), else what the lines of money counted before it left of it
  INSERT INTO tax_share_targets
  SELECT row_number() OVER (ORDER BY o.ord)::integer, o.line ->> 'kind',
    (o.line ->> 'orderItemId')::integer, o.line -> 'name', o.line -> 'rate', o.line -> 'rule',
    o.line -> 'country',
    CASE WHEN v_paid OR v_kept THEN (o.line ->> 'gross')::numeric ELSE COALESCE(c.gross, 0) END,
    CASE WHEN v_paid OR v_kept THEN (o.line ->> 'tax')::numeric ELSE COALESCE(c.tax, 0) END,
    0,
    (p_line.part = 'goods' AND o.line ->> 'kind' = 'item')
      OR (p_line.part = 'delivery' AND o.line ->> 'kind' = 'delivery')
      OR p_line.part = 'whole',
    0
  FROM jsonb_array_elements(cartlify.tax_document_lines(p_line."orderId")) WITH ORDINALITY AS o (line, ord)
  LEFT JOIN LATERAL (
    SELECT SUM((e ->> 'gross')::numeric) AS gross, SUM((e ->> 'tax')::numeric) AS tax
    FROM cartlify.money_log AS m
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m."taxShares", '[]'::jsonb)) AS e
    WHERE m."orderId" = p_line."orderId"
      AND m.id IS DISTINCT FROM p_line.id
      -- a deduction of the same movement is of what this line gives back, not before it (the rows
      -- of one transfer are settled by one statement, in any order)
      AND NOT (
        m.part = 'deduction'
        AND m.event = p_line.event
        AND m."transferKey" IS NOT DISTINCT FROM p_line."transferKey"
        AND m."returnId" IS NOT DISTINCT FROM p_line."returnId"
        AND m."createdAt" = p_line."createdAt"
      )
      AND e ->> 'kind' = o.line ->> 'kind'
      AND (e ->> 'orderItemId') IS NOT DISTINCT FROM (o.line ->> 'orderItemId')
      AND (e -> 'rate') IS NOT DISTINCT FROM (o.line -> 'rate')
  ) AS c ON true;

  -- a deduction: the lines of the copy its movement gives back, each with what the movement gives
  -- back of it (the items by the rows of its goods line, the delivery by the gross of each rate of
  -- the copy), the tax of that sum by its rate; the other lines are left out. The lines of the
  -- movement are read by their sums and rows, which they have from their start: a transfer is
  -- settled by one statement, money sent outside the app is written with its deduction last
  IF v_kept THEN
    UPDATE tax_share_targets AS t
    SET gross_left = round(d.amount * t.gross_left / d.total, cartlify.money_digits()), in_part = true
    FROM (
      SELECT
        (SELECT -SUM(m.amount)
         FROM cartlify.money_log AS m
         WHERE m."orderId" = p_line."orderId"
           AND m.event = p_line.event
           AND m.part = 'delivery'
           AND m.amount < 0
           AND m."transferKey" IS NOT DISTINCT FROM p_line."transferKey"
           AND m."returnId" IS NOT DISTINCT FROM p_line."returnId"
           AND m."createdAt" = p_line."createdAt") AS amount,
        (SELECT SUM(s.gross_left) FROM tax_share_targets AS s WHERE s.kind = 'delivery') AS total
    ) AS d
    WHERE t.kind = 'delivery' AND d.amount > 0 AND d.total > 0;

    UPDATE tax_share_targets AS t
    SET gross_left = x.amount, in_part = true
    FROM (
      SELECT ri."orderItemId" AS item_id, SUM((e ->> 'amount')::numeric) AS amount
      FROM cartlify.money_log AS m
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.meta) = 'array' THEN m.meta ELSE '[]'::jsonb END
      ) AS e
      JOIN cartlify.return_items AS ri ON ri.id = (e ->> 'returnItemId')::integer
      WHERE m."orderId" = p_line."orderId"
        AND m.event = p_line.event
        AND m.part = 'goods'
        AND m.amount < 0
        AND m."transferKey" IS NOT DISTINCT FROM p_line."transferKey"
        AND m."returnId" IS NOT DISTINCT FROM p_line."returnId"
        AND m."createdAt" = p_line."createdAt"
      GROUP BY ri."orderItemId"
    ) AS x
    WHERE t.kind = 'item' AND t.item_id = x.item_id;

    UPDATE tax_share_targets AS t
    SET gross_left = CASE WHEN t.in_part THEN t.gross_left ELSE 0 END,
        tax_left = CASE
          WHEN NOT t.in_part OR (t.rate #>> '{}') IS NULL OR (t.rate #>> '{}')::numeric = 0 THEN 0
          ELSE round(t.gross_left * (t.rate #>> '{}')::numeric / (100 + (t.rate #>> '{}')::numeric), cartlify.money_digits())
        END;
  END IF;

  -- the weights: the items of a decision (money given back by hand or taken by a bank: the items of
  -- the order with their sums), the items of the rows of a statement, else by what is left
  IF p_line.part = 'goods' AND jsonb_typeof(p_line.meta) = 'array'
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_line.meta) AS e WHERE e ? 'orderItemId')
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_line.meta) AS e WHERE e ? 'returnItemId') THEN
    UPDATE tax_share_targets AS t
    SET weight = COALESCE((
      SELECT SUM((e ->> 'amount')::numeric)
      FROM jsonb_array_elements(p_line.meta) AS e
      WHERE (e ->> 'orderItemId')::integer = t.item_id
    ), 0)
    WHERE t.kind = 'item';
  ELSIF p_line.part = 'goods' AND jsonb_typeof(p_line.meta) = 'array'
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(p_line.meta) AS e WHERE e ? 'returnItemId') THEN
    UPDATE tax_share_targets AS t
    SET weight = COALESCE((
      SELECT SUM((e ->> 'amount')::numeric)
      FROM jsonb_array_elements(p_line.meta) AS e
      JOIN cartlify.return_items AS ri ON ri.id = (e ->> 'returnItemId')::integer
      WHERE ri."orderItemId" = t.item_id
    ), 0)
    WHERE t.kind = 'item';
  ELSE
    UPDATE tax_share_targets AS t
    SET weight = t.gross_left
    WHERE t.in_part;
  END IF;

  DELETE FROM tax_share_targets WHERE gross_left <= 0;

  -- the targets the weights name, each its part of the money, never more than it has left
  SELECT COALESCE(SUM(weight), 0), count(*) INTO v_weights, v_count
  FROM tax_share_targets WHERE weight > 0;

  FOR r IN SELECT * FROM tax_share_targets WHERE weight > 0 ORDER BY k LOOP
    v_n := v_n + 1;
    v_share := CASE
      WHEN v_n = v_count THEN v_left
      ELSE round(v_amount * r.weight / v_weights, cartlify.money_digits())
    END;
    v_share := LEAST(v_share, r.gross_left, v_left);
    CONTINUE WHEN v_share <= 0;
    UPDATE tax_share_targets AS t SET taken = v_share WHERE t.k = r.k;
    v_left := v_left - v_share;
  END LOOP;

  -- what a target could not take (it had less left than its part, the cent of a rounding) goes to
  -- the other lines of the part that have something left, in their order: the money and its shares
  -- always meet
  FOR r IN SELECT * FROM tax_share_targets WHERE in_part ORDER BY k LOOP
    EXIT WHEN v_left <= 0;
    v_share := LEAST(r.gross_left - r.taken, v_left);
    CONTINUE WHEN v_share <= 0;
    UPDATE tax_share_targets AS t SET taken = t.taken + v_share WHERE t.k = r.k;
    v_left := v_left - v_share;
  END LOOP;

  FOR r IN SELECT * FROM tax_share_targets WHERE taken > 0 ORDER BY k LOOP
    v_tax := CASE
      WHEN r.taken >= r.gross_left THEN r.tax_left
      WHEN (r.rate #>> '{}') IS NULL OR (r.rate #>> '{}')::numeric = 0 THEN 0
      ELSE LEAST(r.tax_left, round(r.taken * (r.rate #>> '{}')::numeric / (100 + (r.rate #>> '{}')::numeric), cartlify.money_digits()))
    END;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'kind', r.kind, 'orderItemId', r.item_id, 'name', r.name, 'quantity', NULL,
      'unitNet', NULL, 'rate', r.rate, 'rule', r.rule, 'country', r.country,
      'net', v_sign * (r.taken - v_tax), 'tax', v_sign * v_tax, 'gross', v_sign * r.taken
    ));
  END LOOP;

  RETURN v_out;
END;
$$;

-- The shares of the line a line of money names (coversId), in the share of its sum, turned round:
-- money that came back to the shop for a part of a line that went to the buyer gives back the tax of
-- that part, counted when it came back (the time and the number of a decision of the line stay with
-- the decision). Each share half up, the last one the rest. Internal: the trigger of the journal
-- calls it.
CREATE OR REPLACE FUNCTION cartlify.money_reversed_tax_shares (p_line cartlify.money_log) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_source cartlify.money_log%ROWTYPE;
  v_ratio numeric;
  v_out jsonb := '[]'::jsonb;
  v_gross_left numeric;
  v_tax_left numeric;
  v_count integer;
  v_n integer := 0;
  v_gross numeric;
  v_tax numeric;
  e jsonb;
BEGIN
  SELECT * INTO v_source FROM cartlify.money_log AS m WHERE m.id = p_line."coversId";
  IF NOT FOUND OR v_source."taxShares" IS NULL OR v_source.amount = 0 THEN
    RETURN NULL;
  END IF;

  v_ratio := LEAST(1, abs(p_line.amount) / abs(v_source.amount));
  v_gross_left := round(-(SELECT SUM((x ->> 'gross')::numeric) FROM jsonb_array_elements(v_source."taxShares") AS x) * v_ratio, cartlify.money_digits());
  v_tax_left := round(-(SELECT SUM((x ->> 'tax')::numeric) FROM jsonb_array_elements(v_source."taxShares") AS x) * v_ratio, cartlify.money_digits());
  v_count := jsonb_array_length(v_source."taxShares");

  FOR e IN SELECT x FROM jsonb_array_elements(v_source."taxShares") AS x LOOP
    v_n := v_n + 1;
    IF v_n = v_count THEN
      v_gross := v_gross_left;
      v_tax := v_tax_left;
    ELSE
      v_gross := round(-(e ->> 'gross')::numeric * v_ratio, cartlify.money_digits());
      v_tax := round(-(e ->> 'tax')::numeric * v_ratio, cartlify.money_digits());
    END IF;
    v_out := v_out || jsonb_build_array((e - 'at' - 'decision' - 'reverses') || jsonb_build_object(
      'net', v_gross - v_tax, 'tax', v_tax, 'gross', v_gross
    ));
    v_gross_left := v_gross_left - v_gross;
    v_tax_left := v_tax_left - v_tax;
  END LOOP;

  RETURN v_out;
END;
$$;

-- The rows of statements a line of the money journal is about: the rows its meta names (returnItemId)
-- and the rows split off them since, their units with a result of their own ("splitFromId"). Internal
-- step.
CREATE OR REPLACE FUNCTION cartlify.money_line_return_rows (p_line_id integer) RETURNS TABLE (return_item_id integer) LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  WITH RECURSIVE named AS (
    SELECT DISTINCT (e.value ->> 'returnItemId')::integer AS id
    FROM cartlify.money_log AS l
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
    ) AS e (value)
    WHERE l.id = p_line_id AND e.value ? 'returnItemId'
    UNION
    SELECT i.id FROM cartlify.return_items AS i JOIN named AS n ON i."splitFromId" = n.id
  )
  SELECT n.id FROM named AS n
$$;

-- The last line of a statement that paid a row with its own money, as it stood before the failure
-- given (being written): a transfer or money sent outside the app, of the goods, not turned round by
-- another failure, naming the row or a row it was split off. Null when none did. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_line_before (p_item_id integer, p_failure_id integer) RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  WITH RECURSIVE origin AS (
    SELECT i.id, i."splitFromId" FROM cartlify.return_items AS i WHERE i.id = p_item_id
    UNION ALL
    SELECT i.id, i."splitFromId" FROM cartlify.return_items AS i JOIN origin AS o ON i.id = o."splitFromId"
  )
  SELECT max(l.id)
  FROM cartlify.money_log AS l
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
  ) AS e (value)
  WHERE l."returnId" = (SELECT i."returnId" FROM cartlify.return_items AS i WHERE i.id = p_item_id)
    AND l.purpose = 'return'
    AND l.part = 'goods'
    AND l.event IN ('money.refund', 'money.outside')
    AND (e.value ->> 'returnItemId')::integer IN (SELECT o.id FROM origin AS o)
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.money_log AS f
      WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id AND f.id IS DISTINCT FROM p_failure_id
    )
$$;

-- The last line of a statement that paid a row with its own money (a transfer or money sent outside
-- the app, of the goods, not turned round by a failure), naming the row or a row it was split off.
-- Null when none did. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_line (p_item_id integer) RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  WITH RECURSIVE origin AS (
    SELECT i.id, i."splitFromId" FROM cartlify.return_items AS i WHERE i.id = p_item_id
    UNION ALL
    SELECT i.id, i."splitFromId" FROM cartlify.return_items AS i JOIN origin AS o ON i.id = o."splitFromId"
  )
  SELECT max(l.id)
  FROM cartlify.money_log AS l
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
  ) AS e (value)
  WHERE l."returnId" = (SELECT i."returnId" FROM cartlify.return_items AS i WHERE i.id = p_item_id)
    AND l.purpose = 'return'
    AND l.part = 'goods'
    AND l.event IN ('money.refund', 'money.outside')
    AND (e.value ->> 'returnItemId')::integer IN (SELECT o.id FROM origin AS o)
    AND NOT EXISTS (
      SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
    )
$$;

-- What money already with the buyer pays of the rows of the statements of an order: no row names a
-- line, the marks of the rows say it. The shares the decisions gave the items (money given back by
-- hand or taken by a bank whose money reached the buyer, money_source_lost; the meta of the line:
-- { orderItemId, quantity, unitPrice, amount, at }) go to the units of the rows of the item marked as
-- paid ("paidUnits"), in the order things happened, so what a row took never changes later: the units
-- by when they came back, the shares by when they were decided. A share gives its units to the marked
-- units that have room, each taking up to its room of what is left of the share (15 for two units
-- at 10: one unit all of it, the next 5). A share takes units no share took (4 off a unit and then 10
-- for a unit bought back: two units; the 10 waits for its unit while none is marked), unless the
-- shares of the item up to it are for more units than the order has: then it tops up the units other
-- shares took first and takes new ones after (the system shares a line among all the units of the
-- order on top of a part off one), so what a row took never moves to a unit marked later. The
-- delivery shares, at most what the delivery still had to give back (its price less the own money
-- of the statements that gave it). The room of a unit is its price, at most what its row gives back for it (a row lowered takes
-- no more). A share decided after the own money of a row moved (a transfer, money sent outside the
-- app) does not go to it: the row was paid, the share is of other units; unless the unit was marked
-- after the decision (the reception found it is the unit the money paid); less what the reception found the row had had another way already, a loss of the shop
-- the line records ({ lost, lostOrderItemId, lostReturnItemId }: record_return_paid_units). quantity
-- counts the units the shares pay all of (bought back at their price). The shares of the delivery go
-- to the row that took the delivery back ("paidDelivery"). A row whose money was refused takes none.
-- at: when the row took it. p_with_lost: the money that never reached the buyer too (a refund made by
-- hand that failed, money_source_lost), for what tells the story of the money. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_shares_of (p_order_id integer, p_with_lost boolean) RETURNS TABLE (
  return_item_id integer,
  return_id integer,
  source_id integer,
  order_item_id integer,
  part text,
  amount numeric,
  quantity integer,
  at timestamp
) LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_item  record;
  v_share record;
  v_row   record;
  v_slots jsonb;
  v_slot  jsonb;
  v_n     integer;
  v_k     integer;
  v_unit  integer;
  v_used  integer[];
  v_cum   integer;
  v_stack boolean;
  v_dcap  numeric;
  v_given numeric;
  v_room  numeric;
  v_take  numeric;
  v_got   jsonb;
  v_key   text;
  v_lost  numeric;
BEGIN
  FOR v_item IN
    SELECT DISTINCT i."orderItemId" AS id, oi."unitPrice" AS price, oi.quantity AS units
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
    WHERE r."orderId" = p_order_id AND i."paidUnits" > 0 AND i.money <> 'refused'
  LOOP
    v_cum := 0;
    -- the units marked, in their order: [{ row, return, setAt, room }]
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'row', x.id, 'return', x."returnId", 'setAt', x.set_at, 'ownAt', x.own_at,
             'room', x.room, 'cap', x.room
           ) ORDER BY x.set_at, x.created, x."returnId", x.id, x.n), '[]'::jsonb)
    INTO v_slots
    FROM (
      SELECT
        i.id,
        i."returnId",
        r."createdAt" AS created,
        COALESCE(i."goodsSetAt", i."createdAt") AS set_at,
        (SELECT o."createdAt" FROM cartlify.money_log AS o WHERE o.id = cartlify.return_row_line (i.id)) AS own_at,
        LEAST(v_item.price, CASE
          WHEN g.n < i.quantity THEN round(i.amount / i.quantity, cartlify.money_digits())
          ELSE i.amount - round(i.amount / i.quantity, cartlify.money_digits()) * (i.quantity - 1)
        END) AS room,
        g.n
      FROM cartlify.return_items AS i
      JOIN cartlify.returns AS r ON r.id = i."returnId"
      CROSS JOIN LATERAL generate_series(1, i."paidUnits") AS g (n)
      WHERE r."orderId" = p_order_id AND i."orderItemId" = v_item.id AND i."paidUnits" > 0 AND i.money <> 'refused'
    ) AS x;
    -- what each row took of each share: { "row:line": { amount, full, at } }
    v_got := '{}'::jsonb;
    FOR v_share IN
      SELECT
        l.id AS line_id,
        (x.e ->> 'quantity')::integer AS units,
        (x.e ->> 'amount')::numeric AS amount,
        COALESCE((x.e ->> 'at')::timestamp, l."createdAt") AS decided_at
      FROM cartlify.money_log AS l
      CROSS JOIN LATERAL jsonb_array_elements(l.meta) WITH ORDINALITY AS x (e, o)
      WHERE l."orderId" = p_order_id
        AND l."moneyUse" IS NOT NULL
        AND jsonb_typeof(l.meta) = 'array'
        AND cartlify.money_line_decided_later (l)
        AND (p_with_lost OR NOT cartlify.money_source_lost (l.id))
        AND x.e ? 'orderItemId'
        AND x.e ? 'amount'
        AND (x.e ->> 'orderItemId')::integer = v_item.id
        AND COALESCE((x.e ->> 'quantity')::integer, 0) > 0
      ORDER BY COALESCE((x.e ->> 'at')::timestamp, l."createdAt"), l.id, x.o
    LOOP
      v_given := v_share.amount;
      v_unit := 0;
      v_n := jsonb_array_length(v_slots);
      v_used := '{}';
      v_cum := v_cum + v_share.units;
      v_stack := v_cum > v_item.units;
      -- the units no share took; stacking, the units other shares took first, then new ones
      FOR v_pass IN 1..2 LOOP
        CONTINUE WHEN v_pass = 2 AND NOT v_stack;
        v_k := 0;
        WHILE v_unit < v_share.units AND v_k < v_n AND v_given > 0 LOOP
          v_slot := v_slots -> v_k;
          v_room := (v_slot ->> 'room')::numeric;
          IF v_room > 0 AND NOT (v_k = ANY (v_used))
             AND (
               CASE
                 WHEN v_stack AND v_pass = 1 THEN v_room < (v_slot ->> 'cap')::numeric
                 ELSE v_room >= (v_slot ->> 'cap')::numeric
               END
             )
             AND (
               v_slot ->> 'ownAt' IS NULL
               OR (v_slot ->> 'ownAt')::timestamp > v_share.decided_at
               OR (v_slot ->> 'setAt')::timestamp >= v_share.decided_at
             ) THEN
            v_used := v_used || v_k;
            v_unit := v_unit + 1;
            v_take := LEAST(v_given, v_room);
            v_given := v_given - v_take;
            v_slots := jsonb_set(v_slots, ARRAY[v_k::text, 'room'], to_jsonb(v_room - v_take));
            v_key := (v_slot ->> 'row') || ':' || v_share.line_id::text;
            v_got := v_got || jsonb_build_object(v_key, jsonb_build_object(
              'row', (v_slot ->> 'row')::integer,
              'return', (v_slot ->> 'return')::integer,
              'line', v_share.line_id,
              'amount', COALESCE((v_got -> v_key ->> 'amount')::numeric, 0) + v_take,
              'full', COALESCE((v_got -> v_key ->> 'full')::integer, 0)
                + CASE WHEN v_room - v_take <= 0 THEN 1 ELSE 0 END,
              'at', GREATEST((v_slot ->> 'setAt')::timestamp, v_share.decided_at)
            ));
          END IF;
          v_k := v_k + 1;
        END LOOP;
      END LOOP;
    END LOOP;
    FOR v_row IN
      SELECT e.value AS got FROM jsonb_each(v_got) AS e
      ORDER BY (e.value ->> 'row')::integer, (e.value ->> 'line')::integer
    LOOP
      v_lost := COALESCE((
        SELECT SUM((m ->> 'lost')::numeric)
        FROM cartlify.money_log AS l
        CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS m
        WHERE l.id = (v_row.got ->> 'line')::integer AND m ? 'lost'
          AND (m ->> 'lostReturnItemId')::integer = (v_row.got ->> 'row')::integer
      ), 0);
      return_item_id := (v_row.got ->> 'row')::integer;
      return_id := (v_row.got ->> 'return')::integer;
      source_id := (v_row.got ->> 'line')::integer;
      order_item_id := v_item.id;
      part := 'goods';
      amount := GREATEST((v_row.got ->> 'amount')::numeric - v_lost, 0);
      quantity := CASE WHEN v_lost = 0 THEN (v_row.got ->> 'full')::integer ELSE 0 END;
      at := (v_row.got ->> 'at')::timestamp;
      RETURN NEXT;
    END LOOP;
  END LOOP;
  FOR v_row IN
    SELECT i.id, i."returnId", COALESCE(i."goodsSetAt", i."createdAt") AS set_at
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id AND i."paidDelivery" AND i.money <> 'refused'
    ORDER BY r."createdAt", r.id, i.id
    LIMIT 1
  LOOP
    -- what the delivery still had to give back: the price less what the own money of the statements
    -- of the order gave back of it (a transfer, money sent outside the app, not failed)
    v_dcap := COALESCE((SELECT d.price FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id), 0)
      + COALESCE((
        SELECT SUM(l.amount)
        FROM cartlify.money_log AS l
        JOIN cartlify.returns AS r ON r.id = l."returnId"
        WHERE r."orderId" = p_order_id
          AND l.purpose = 'return'
          AND l.part = 'delivery'
          AND l.event IN ('money.refund', 'money.outside')
          AND NOT EXISTS (
            SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
          )
      ), 0);
    FOR v_share IN
      SELECT l.id AS line_id, (x.e ->> 'delivery')::numeric AS amount,
             COALESCE((x.e ->> 'at')::timestamp, l."createdAt") AS decided_at
      FROM cartlify.money_log AS l
      CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS x (e)
      WHERE l."orderId" = p_order_id
        AND l."moneyUse" IS NOT NULL
        AND jsonb_typeof(l.meta) = 'array'
        AND cartlify.money_line_decided_later (l)
        AND (p_with_lost OR NOT cartlify.money_source_lost (l.id))
        AND x.e ? 'delivery'
      ORDER BY COALESCE((x.e ->> 'at')::timestamp, l."createdAt"), l.id
    LOOP
      EXIT WHEN v_dcap <= 0;
      CONTINUE WHEN v_share.amount <= 0;
      return_item_id := v_row.id;
      return_id := v_row."returnId";
      source_id := v_share.line_id;
      order_item_id := NULL;
      part := 'delivery';
      amount := LEAST(v_share.amount, v_dcap);
      quantity := 0;
      at := GREATEST(v_row.set_at, v_share.decided_at);
      v_dcap := v_dcap - amount;
      RETURN NEXT;
    END LOOP;
  END LOOP;
END;
$$;

-- What money already with the buyer pays of the rows of the statements of an order, the money that
-- reached the buyer only (return_row_shares_of): what the rows have. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_shares (p_order_id integer) RETURNS TABLE (
  return_item_id integer,
  return_id integer,
  source_id integer,
  order_item_id integer,
  part text,
  amount numeric,
  quantity integer,
  at timestamp
) LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT * FROM cartlify.return_row_shares_of (p_order_id, false)
$$;

-- The line of money that went back to the buyer which a line of money that came back to the shop is
-- about: the line it names (coversId); for money the buyer gave back outside the app for rows of a
-- statement, the line that paid the first of the rows (its own, return_row_line, or the money already
-- with the buyer its marks take, return_row_shares). Null when there is none. Internal.
CREATE OR REPLACE FUNCTION cartlify.money_returned_source (p_line cartlify.money_log) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(
    p_line."coversId",
    CASE WHEN p_line.event = 'money.received' AND p_line.purpose = 'return' THEN (
      SELECT COALESCE(
        cartlify.return_row_line (ri.id),
        (
          SELECT min(sh.source_id)
          FROM cartlify.return_row_shares (p_line."orderId") AS sh
          WHERE sh.return_item_id = ri.id AND sh.part = 'goods'
        )
      )
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_line.meta) = 'array' THEN p_line.meta ELSE '[]'::jsonb END) WITH ORDINALITY AS e (value, o)
      JOIN cartlify.return_items AS ri ON ri.id = (e.value ->> 'returnItemId')::integer
      WHERE cartlify.return_row_line (ri.id) IS NOT NULL OR ri."paidUnits" > 0
      ORDER BY e.o
      LIMIT 1
    ) END
  )
$$;

-- The tax of money that came back to the shop after it went to the buyer (docs/taxes.md), turned
-- round from the line it is about: a refund that failed after it was sent takes back all of it;
-- money the buyer gave back outside the app takes back its share of it (the part of the sum); for
-- rows of a statement, the share of the item of each row of the line that paid it, of the decision
-- of the line in force. Every share counts when the money came back: the time and the number of a
-- decision stay with the decision. Null when there is no such line or it has no tax. Internal: the
-- trigger of the journal calls it.
CREATE OR REPLACE FUNCTION cartlify.money_returned_tax_shares (p_line cartlify.money_log) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_source integer := cartlify.money_returned_source(p_line);
  v_line cartlify.money_log%ROWTYPE;
  v_out jsonb := '[]'::jsonb;
  v_share jsonb;
  v_ratio numeric;
  v_gross numeric;
  v_tax numeric;
  e record;
BEGIN
  IF p_line."orderId" IS NULL OR p_line.purpose IN ('late_payment', 'shipping') OR v_source IS NULL THEN
    RETURN NULL;
  END IF;

  -- a correction of money the buyer gave back outside the app (correct_money_received): the shares of
  -- that line for the item of each row, in the part of the row the correction moved, with its sign
  -- (more came back: more of the tax counts again; less: less); for the delivery or the way back,
  -- the shares of that line in the part of its sum the correction moved
  IF p_line.event = 'money.correction' THEN
    SELECT * INTO v_line FROM cartlify.money_log AS m WHERE m.id = p_line."coversId";
    IF v_line.event IS DISTINCT FROM 'money.received' OR v_line."taxShares" IS NULL THEN
      RETURN NULL;
    END IF;
    IF jsonb_typeof(v_line.meta) IS DISTINCT FROM 'array' THEN
      v_ratio := p_line.amount / NULLIF(v_line.amount, 0);
      IF v_ratio IS NULL THEN
        RETURN NULL;
      END IF;
      FOR v_share IN SELECT sh FROM jsonb_array_elements(v_line."taxShares") AS sh LOOP
        v_gross := round((v_share ->> 'gross')::numeric * v_ratio, cartlify.money_digits());
        v_tax := round((v_share ->> 'tax')::numeric * v_ratio, cartlify.money_digits());
        CONTINUE WHEN v_gross = 0;
        v_out := v_out || jsonb_build_array((v_share - 'at' - 'decision' - 'reverses') || jsonb_build_object(
          'net', v_gross - v_tax, 'tax', v_tax, 'gross', v_gross
        ));
      END LOOP;
      RETURN CASE WHEN jsonb_array_length(v_out) = 0 THEN NULL ELSE v_out END;
    END IF;
    FOR e IN
      SELECT (c.value ->> 'amount')::numeric / NULLIF((r.value ->> 'amount')::numeric, 0) AS ratio,
             ri."orderItemId" AS item_id
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_line.meta) = 'array' THEN p_line.meta ELSE '[]'::jsonb END) AS c (value)
      JOIN jsonb_array_elements(v_line.meta) AS r (value)
        ON (r.value ->> 'returnItemId') = (c.value ->> 'returnItemId')
      JOIN cartlify.return_items AS ri ON ri.id = (c.value ->> 'returnItemId')::integer
    LOOP
      CONTINUE WHEN e.ratio IS NULL;
      FOR v_share IN
        SELECT sh FROM jsonb_array_elements(v_line."taxShares") AS sh
        WHERE sh ->> 'kind' = 'item' AND (sh ->> 'orderItemId')::integer = e.item_id
      LOOP
        v_gross := round((v_share ->> 'gross')::numeric * e.ratio, cartlify.money_digits());
        v_tax := round((v_share ->> 'tax')::numeric * e.ratio, cartlify.money_digits());
        CONTINUE WHEN v_gross = 0;
        v_out := v_out || jsonb_build_array((v_share - 'at' - 'decision' - 'reverses') || jsonb_build_object(
          'net', v_gross - v_tax, 'tax', v_tax, 'gross', v_gross
        ));
      END LOOP;
    END LOOP;
    RETURN CASE WHEN jsonb_array_length(v_out) = 0 THEN NULL ELSE v_out END;
  END IF;

  IF p_line.event = 'money.refund_failed' THEN
    RETURN (
      SELECT jsonb_agg((x.e - 'at' - 'decision' - 'reverses') || jsonb_build_object(
        'net', -(x.e ->> 'net')::numeric, 'tax', -(x.e ->> 'tax')::numeric, 'gross', -(x.e ->> 'gross')::numeric
      ) ORDER BY x.o)
      FROM cartlify.money_log AS m
      CROSS JOIN LATERAL jsonb_array_elements(m."taxShares") WITH ORDINALITY AS x (e, o)
      WHERE m.id = v_source
    );
  END IF;

  -- money given back outside the app for rows of a statement: each row the share of its item in the
  -- lines that paid it (its own line and the money already with the buyer its marks take,
  -- return_row_shares), each in the part of the row it paid
  IF p_line.event = 'money.received' AND p_line."coversId" IS NULL THEN
    FOR e IN
      SELECT (x.value ->> 'amount')::numeric * p.amount / NULLIF(ri.amount, 0) AS amount,
             ri."orderItemId" AS item_id, p.line_id
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_line.meta) = 'array' THEN p_line.meta ELSE '[]'::jsonb END) AS x (value)
      JOIN cartlify.return_items AS ri ON ri.id = (x.value ->> 'returnItemId')::integer
      CROSS JOIN LATERAL (
        SELECT sh.source_id AS line_id, sh.amount
        FROM cartlify.return_row_shares (p_line."orderId") AS sh
        WHERE sh.return_item_id = ri.id AND sh.part = 'goods'
        UNION ALL
        SELECT cartlify.return_row_line (ri.id),
               ri.amount - COALESCE((
                 SELECT SUM(sh.amount)
                 FROM cartlify.return_row_shares (p_line."orderId") AS sh
                 WHERE sh.return_item_id = ri.id AND sh.part = 'goods'
               ), 0)
        WHERE cartlify.return_row_line (ri.id) IS NOT NULL
      ) AS p
    LOOP
      -- the share of the item the line holds now: of its decision in force (the last one, not the
      -- shares that turn an older one round), the goods before the rest
      SELECT x.sh INTO v_share
      FROM cartlify.money_log AS m
      CROSS JOIN LATERAL jsonb_array_elements(m."taxShares") WITH ORDINALITY AS x (sh, o)
      WHERE m.id = e.line_id AND x.sh ->> 'kind' = 'item'
        AND (x.sh ->> 'orderItemId')::integer = e.item_id
        AND NOT COALESCE((x.sh ->> 'reverses')::boolean, false)
      ORDER BY COALESCE((x.sh ->> 'decision')::integer, 0) DESC, x.o
      LIMIT 1;
      CONTINUE WHEN v_share IS NULL OR (v_share ->> 'gross')::numeric = 0 OR e.amount IS NULL OR e.amount <= 0;
      v_ratio := LEAST(1, e.amount / abs((v_share ->> 'gross')::numeric));
      v_gross := round(-(v_share ->> 'gross')::numeric * v_ratio, cartlify.money_digits());
      v_tax := round(-(v_share ->> 'tax')::numeric * v_ratio, cartlify.money_digits());
      v_out := v_out || jsonb_build_array((v_share - 'at' - 'decision' - 'reverses') || jsonb_build_object(
        'net', v_gross - v_tax, 'tax', v_tax, 'gross', v_gross
      ));
    END LOOP;
    RETURN CASE WHEN jsonb_array_length(v_out) = 0 THEN NULL ELSE v_out END;
  END IF;

  -- the share of the sum of the line it is about, turned round
  v_line := p_line;
  v_line."coversId" := v_source;
  RETURN cartlify.money_reversed_tax_shares(v_line);
END;
$$;

-- Whether a line is money given back by hand or taken by a bank: what it was for is a decision
-- (the meta of the line), and so are its tax and its documents. So is the money root sent another
-- way for a refund made by hand that failed before root said what it was for (the line
-- money.outside that names it): the decision is then of that money. Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_line_decided_later (p_line cartlify.money_log) RETURNS boolean LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT (p_line.event = 'money.refund' AND p_line.purpose = 'hand')
    OR p_line.event = 'money.dispute_withdrawn'
    OR (
      p_line.event = 'money.outside' AND p_line.purpose = 'hand'
      AND EXISTS (
        SELECT 1 FROM cartlify.money_log AS r WHERE r.id = p_line."coversId" AND r."moneyUse" IS NULL
      )
    )
$$;

-- The tax of a decision of what money given back by hand or taken by a bank was for (docs/taxes.md):
-- the items of the order it names by their sums, the delivery, and for money given back by hand
-- the rest, a compensation, by what every line has left; what a bank took past the goods is a loss
-- of the shop and lowers no tax. Each share with the time of the decision (at) and its number
-- (decision: 1, 2, ...); a decision made again first turns round the shares the line had (p_old, with
-- the number of the new one), so the shares of the line always add up to its decision now and each
-- counts in its own time. Internal: the trigger of the journal calls it.
CREATE OR REPLACE FUNCTION cartlify.money_decision_tax_shares (p_line cartlify.money_log, p_old jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_at       text := to_jsonb((now() AT TIME ZONE 'UTC')::timestamp(3)) #>> '{}';
  v_number   integer := COALESCE((
    SELECT max((e ->> 'decision')::integer) FROM jsonb_array_elements(COALESCE(p_old, '[]'::jsonb)) AS e
  ), 0) + 1;
  v_part     cartlify.money_log := p_line;
  v_items    jsonb;
  v_goods    numeric;
  v_delivery numeric;
  v_lost     numeric;
  v_rest     numeric;
  v_out      jsonb := '[]'::jsonb;
BEGIN
  -- the shares of the decision the line had (its own, not the ones it turned round), turned round
  v_out := COALESCE((
    SELECT jsonb_agg(e || jsonb_build_object(
      'net', -(e ->> 'net')::numeric, 'tax', -(e ->> 'tax')::numeric, 'gross', -(e ->> 'gross')::numeric,
      'at', v_at, 'decision', v_number, 'reverses', true
    ) ORDER BY o)
    FROM jsonb_array_elements(COALESCE(p_old, '[]'::jsonb)) WITH ORDINALITY AS x (e, o)
    WHERE (e ->> 'decision')::integer = v_number - 1 AND NOT COALESCE((e ->> 'reverses')::boolean, false)
  ), '[]'::jsonb);

  IF jsonb_typeof(p_line.meta) <> 'array' THEN
    RETURN v_out;
  END IF;

  -- the items less what the reception found lost of them (the shop had paid the rows another way
  -- already: a loss, which lowers no tax)
  v_items := COALESCE((
    SELECT jsonb_agg(e || jsonb_build_object('amount', (e ->> 'amount')::numeric - COALESCE((
      SELECT SUM((x ->> 'lost')::numeric)
      FROM jsonb_array_elements(p_line.meta) AS x
      WHERE x ? 'lost' AND (x ->> 'lostOrderItemId')::integer = (e ->> 'orderItemId')::integer
    ), 0)))
    FROM jsonb_array_elements(p_line.meta) AS e
    WHERE e ? 'orderItemId'
  ), '[]'::jsonb);
  v_goods := COALESCE((SELECT SUM((e ->> 'amount')::numeric) FROM jsonb_array_elements(v_items) AS e), 0);
  v_delivery := COALESCE((
    SELECT SUM((e ->> 'delivery')::numeric) FROM jsonb_array_elements(p_line.meta) AS e WHERE e ? 'delivery'
  ), 0);
  v_lost := COALESCE((
    SELECT SUM((e ->> 'lost')::numeric) FROM jsonb_array_elements(p_line.meta) AS e WHERE e ? 'lost'
  ), 0);
  v_rest := abs(p_line.amount) - v_goods - v_delivery - v_lost;

  IF v_goods > 0 THEN
    v_part.part := 'goods';
    v_part.amount := -v_goods;
    v_part.meta := v_items;
    v_out := v_out || COALESCE(cartlify.money_line_tax_shares(v_part), '[]'::jsonb);
  END IF;
  IF v_delivery > 0 THEN
    v_part.part := 'delivery';
    v_part.amount := -v_delivery;
    v_part.meta := NULL;
    v_out := v_out || COALESCE(cartlify.money_line_tax_shares(v_part), '[]'::jsonb);
  END IF;
  IF v_rest > 0 AND p_line.purpose = 'hand' THEN
    v_part.part := 'whole';
    v_part.amount := -v_rest;
    v_part.meta := NULL;
    v_out := v_out || COALESCE(cartlify.money_line_tax_shares(v_part), '[]'::jsonb);
  END IF;

  -- the time and the number of the decision in each share of it
  RETURN (
    SELECT COALESCE(jsonb_agg(CASE WHEN e ? 'at' THEN e ELSE e || jsonb_build_object('at', v_at, 'decision', v_number) END ORDER BY o), '[]'::jsonb)
    FROM jsonb_array_elements(v_out) WITH ORDINALITY AS x (e, o)
  );
END;
$$;

-- The tax of a line of money of an order, kept with it (money_line_tax_shares): a payment, money
-- that went back to the buyer when it went (a refund once it is sent, money sent outside the app),
-- money that came back to the shop (the tax of the line it names, turned round). Money given back by
-- hand and what a bank took hold none when they move, as what they were for is not known: the
-- decision (the meta of the line: decide_money_use, share_money_line) gives them
-- (money_decision_tax_shares), and a decision made again gives the old ones turned round and the
-- new ones. Written by the database only: what a writer of the line puts there is dropped.
CREATE OR REPLACE FUNCTION cartlify.money_log_tax_shares () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF cartlify.money_line_decided_later(NEW) THEN
    IF TG_OP = 'INSERT' THEN
      NEW."taxShares" := NULL;
      IF jsonb_typeof(NEW.meta) = 'array' THEN
        NEW."taxShares" := cartlify.money_decision_tax_shares(NEW, NULL);
      END IF;
    ELSE
      NEW."taxShares" := OLD."taxShares";
      IF NEW.meta IS DISTINCT FROM OLD.meta THEN
        NEW."taxShares" := COALESCE(OLD."taxShares", '[]'::jsonb)
          || cartlify.money_decision_tax_shares(NEW, OLD."taxShares");
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    NEW."taxShares" := OLD."taxShares";
    IF OLD."taxShares" IS NOT NULL OR NEW.event <> 'money.refund'
       OR NEW.state IS DISTINCT FROM 'sent' OR OLD.state IS NOT DISTINCT FROM 'sent' THEN
      RETURN NEW;
    END IF;
  ELSE
    NEW."taxShares" := NULL;
    IF NEW.event = 'money.refund' AND NEW.state IS DISTINCT FROM 'sent' THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.event IN ('money.refund_failed', 'money.received')
     OR (NEW.event = 'money.correction' AND NEW.purpose = 'return') THEN
    NEW."taxShares" := cartlify.money_returned_tax_shares(NEW);
  ELSIF NEW.event IN ('money.payment', 'money.refund', 'money.outside') THEN
    NEW."taxShares" := cartlify.money_line_tax_shares(NEW);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_log_tax_shares ON cartlify.money_log;

CREATE TRIGGER trg_money_log_tax_shares
BEFORE INSERT OR UPDATE OF state, meta ON cartlify.money_log FOR EACH ROW
EXECUTE FUNCTION cartlify.money_log_tax_shares ();

-- Makes the document a line of money for the goods or the delivery of an order gives, when the
-- order has an invoice (docs/taxes.md): money that went back to the buyer (a refund once it is
-- sent, money sent outside the app) gives a credit note that lowers the invoice by its lines; money
-- that came back to the shop after that (a refund that failed after it was sent, money the buyer
-- gave back) gives an invoice that reverses the credit note. Money given back by hand and what a
-- bank took give theirs at the decision (make_money_decision_documents). A refund in
-- several lines (the goods, the delivery: one transfer, or one movement with no transfer written at
-- once, log_money_changes: money already with the buyer, money sent outside the app) gives one
-- credit note of all of them, which names the lines it holds (details.moneyLogIds); a deduction
-- for the way back of the movement lowers it to what went to the buyer, one line for each share of
-- the order (the way back has no document of its own, docs/taxes.md); the documents
-- of a line are made once. Internal: the trigger of the journal calls it.
CREATE OR REPLACE FUNCTION cartlify.make_money_tax_document (p_line_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_line cartlify.money_log%ROWTYPE;
  v_invoice cartlify.tax_documents%ROWTYPE;
  v_credit cartlify.tax_documents%ROWTYPE;
  v_lines jsonb;
  v_ids integer[];
  v_kind cartlify."TaxDocumentKind";
  v_other integer;
  v_source integer;
BEGIN
  SELECT * INTO v_line FROM cartlify.money_log AS m WHERE m.id = p_line_id;

  IF v_line."orderId" IS NULL
     OR v_line.purpose IN ('late_payment', 'shipping')
     OR v_line.part NOT IN ('goods', 'delivery', 'whole')
     OR EXISTS (
       SELECT 1 FROM cartlify.tax_documents AS d
       WHERE d.kind IN ('invoice', 'credit_note')
         AND (d."moneyLogId" = p_line_id OR d.details -> 'moneyLogIds' @> to_jsonb(p_line_id))
     ) THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_invoice
  FROM cartlify.tax_documents AS d
  WHERE d."orderId" = v_line."orderId" AND d.kind = 'invoice' AND d."correctsId" IS NULL
  ORDER BY d.id
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_line.amount < 0 THEN
    v_kind := 'credit_note';
    -- the lines of the same transfer that went out with it, each for the lines of the invoice it is
    -- about (the goods the items, the delivery the delivery)
    v_ids := ARRAY[p_line_id];
    IF v_line.event = 'money.refund' AND v_line."transferKey" IS NOT NULL THEN
      v_ids := ARRAY(
        SELECT m.id
        FROM cartlify.money_log AS m
        WHERE m."orderId" = v_line."orderId"
          AND m.event = 'money.refund'
          AND m."transferKey" = v_line."transferKey"
          AND m.state = 'sent'
          AND (
            (m.amount < 0 AND m.part IN ('goods', 'delivery', 'whole'))
            -- the deduction for the way back of the transfer lowers it
            OR m.part = 'deduction'
          )
          AND NOT EXISTS (
            SELECT 1 FROM cartlify.tax_documents AS d
            WHERE d.kind = 'credit_note'
              AND (d."moneyLogId" = m.id OR d.details -> 'moneyLogIds' @> to_jsonb(m.id))
          )
        ORDER BY m.id
      );
    ELSIF v_line."transferKey" IS NULL AND v_line."returnId" IS NOT NULL
          AND v_line.event IN ('money.refund', 'money.outside') THEN
      -- the lines of one movement of a statement with no transfer (money already with the buyer, money
      -- sent outside the app), written by one statement (log_money_changes) in this transaction
      v_ids := ARRAY(
        SELECT m.id
        FROM cartlify.money_log AS m
        WHERE m."orderId" = v_line."orderId"
          AND m."returnId" = v_line."returnId"
          AND m.event = v_line.event
          AND m."transferKey" IS NULL
          AND m."createdAt" = v_line."createdAt"
          AND (m.event <> 'money.refund' OR m.state = 'sent')
          AND (
            (m.amount < 0 AND m.part IN ('goods', 'delivery', 'whole'))
            -- the deduction for the way back of the money sent outside the app lowers it
            OR m.part = 'deduction'
          )
          AND NOT EXISTS (
            SELECT 1 FROM cartlify.tax_documents AS d
            WHERE d.kind = 'credit_note'
              AND (d."moneyLogId" = m.id OR d.details -> 'moneyLogIds' @> to_jsonb(m.id))
          )
        ORDER BY m.id
      );
    END IF;

    -- the tax each of them holds, share by share (money_log.taxShares, money_line_tax_shares)
    v_lines := '[]'::jsonb;
    FOREACH v_other IN ARRAY v_ids LOOP
      v_lines := v_lines || COALESCE(
        (SELECT m."taxShares" FROM cartlify.money_log AS m WHERE m.id = v_other), '[]'::jsonb
      );
    END LOOP;

    -- a deduction for the way back holds the sale of what the shop kept: the lines of the credit
    -- note are of what went to the buyer, one for each share of the order, in their order
    IF EXISTS (SELECT 1 FROM cartlify.money_log AS m WHERE m.id = ANY (v_ids) AND m.part = 'deduction') THEN
      v_lines := (
        SELECT COALESCE(
          jsonb_agg(
            g.line || jsonb_build_object('net', g.net, 'tax', g.tax, 'gross', g.gross)
            ORDER BY g.first
          ),
          '[]'::jsonb
        )
        FROM (
          SELECT (array_agg(x.e ORDER BY x.o))[1] AS line,
                 min(x.o) AS first,
                 SUM((x.e ->> 'net')::numeric) AS net,
                 SUM((x.e ->> 'tax')::numeric) AS tax,
                 SUM((x.e ->> 'gross')::numeric) AS gross
          FROM jsonb_array_elements(v_lines) WITH ORDINALITY AS x (e, o)
          GROUP BY x.e ->> 'kind', x.e ->> 'orderItemId', x.e -> 'rate', x.e -> 'rule', x.e -> 'country'
        ) AS g
        WHERE g.gross <> 0
      );
    END IF;
  ELSE
    -- money the buyer has had counts again for the shop (a refund that failed after it was sent,
    -- money the buyer gave back): an invoice that reverses the credit note of the line it is about
    -- (the latest one not reversed, a decision made again gives a new one) by the shares of this line
    -- a correction of money the buyer gave back is about what that money is about
    v_source := cartlify.money_returned_source(
      CASE
        WHEN v_line.event = 'money.correction'
          THEN (SELECT m FROM cartlify.money_log AS m WHERE m.id = v_line."coversId")
        ELSE v_line
      END
    );
    SELECT * INTO v_credit
    FROM cartlify.tax_documents AS d
    WHERE d.kind = 'credit_note'
      AND (d."moneyLogId" = v_source OR d.details -> 'moneyLogIds' @> to_jsonb(v_source))
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.tax_documents AS x
        WHERE x.kind = 'invoice' AND x."correctsId" = d.id
          AND x.details ->> 'event' NOT IN ('money.received', 'money.correction')
      )
    ORDER BY d.id DESC
    LIMIT 1;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    v_ids := ARRAY[p_line_id];
    v_kind := 'invoice';
    IF v_line.event = 'money.refund_failed' THEN
      -- a transfer fails whole: its credit note turned round, once, whichever of its lines comes first
      IF EXISTS (
        SELECT 1 FROM cartlify.tax_documents AS d
        WHERE d.kind = 'invoice' AND d."correctsId" = v_credit.id AND d.details ->> 'event' = 'money.refund_failed'
      ) THEN
        RETURN NULL;
      END IF;
      v_lines := (
        SELECT COALESCE(jsonb_agg(e || jsonb_build_object(
          'net', -(e ->> 'net')::numeric, 'tax', -(e ->> 'tax')::numeric, 'gross', -(e ->> 'gross')::numeric
        )), '[]'::jsonb)
        FROM jsonb_array_elements(v_credit.lines) AS e
      );
    ELSE
      v_lines := COALESCE(v_line."taxShares", '[]'::jsonb);
    END IF;
  END IF;

  IF jsonb_array_length(v_lines) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN cartlify.add_money_tax_document(
    v_kind, v_invoice, CASE WHEN v_kind = 'credit_note' THEN v_invoice.id ELSE v_credit.id END,
    v_line, v_lines, v_ids
  );
END;
$$;

-- Writes a document a line of money of an order gives (a credit note of the invoice, an invoice that
-- reverses a credit note) with its lines, numbered in its series (a correction of an invoice made
-- whenever the shop had a series, tax_document_series), with the copies of the invoice, and its
-- receipt. Null when the shop has no series or there are no lines. Internal step.
CREATE OR REPLACE FUNCTION cartlify.add_money_tax_document (
  p_kind cartlify."TaxDocumentKind",
  p_invoice cartlify.tax_documents,
  p_corrects integer,
  p_line cartlify.money_log,
  p_lines jsonb,
  p_ids integer[]
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_series text;
  v_id integer;
BEGIN
  IF p_lines IS NULL OR jsonb_array_length(p_lines) = 0 THEN
    RETURN NULL;
  END IF;

  v_series := cartlify.tax_document_series(p_kind, true);
  IF v_series IS NULL THEN
    RETURN NULL;
  END IF;

  INSERT INTO cartlify.tax_documents (
    kind, series, "orderId", "moneyLogId", "correctsId", locale, currency, seller, buyer, lines,
    totals, details, net, tax, gross, "taxCountry", "taxRule"
  )
  VALUES (
    p_kind, v_series, p_invoice."orderId", p_line.id, p_corrects,
    p_invoice.locale, p_invoice.currency, p_invoice.seller, p_invoice.buyer, p_lines,
    cartlify.tax_document_totals(p_lines),
    jsonb_build_object(
      'orderId', p_invoice."orderId",
      'invoice', p_invoice.series || '-' || p_invoice.number,
      'corrects', (SELECT d.series || '-' || d.number FROM cartlify.tax_documents AS d WHERE d.id = p_corrects),
      'moneyLogIds', to_jsonb(p_ids),
      'returnId', p_line."returnId",
      'event', p_line.event,
      'method', p_line.method,
      'footer', p_invoice.details -> 'footer'
    ),
    (SELECT SUM((e ->> 'net')::numeric) FROM jsonb_array_elements(p_lines) AS e),
    (SELECT SUM((e ->> 'tax')::numeric) FROM jsonb_array_elements(p_lines) AS e),
    (SELECT SUM((e ->> 'gross')::numeric) FROM jsonb_array_elements(p_lines) AS e),
    p_invoice."taxCountry", p_invoice."taxRule"
  )
  RETURNING id INTO v_id;

  PERFORM cartlify.make_document_receipt(v_id);

  RETURN v_id;
END;
$$;

-- The documents of a decision of what money given back by hand or taken by a bank was for, when the
-- order has an invoice (docs/taxes.md): the credit note the line had and nothing reversed is
-- reversed by an invoice (a decision made again), and the shares of the decision now give a new
-- credit note (none for a loss of the shop). Internal: the trigger of the journal calls it.
CREATE OR REPLACE FUNCTION cartlify.make_money_decision_documents (p_line_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_line cartlify.money_log%ROWTYPE;
  v_invoice cartlify.tax_documents%ROWTYPE;
  v_credit cartlify.tax_documents%ROWTYPE;
  v_number integer;
  v_lines jsonb;
BEGIN
  SELECT * INTO v_line FROM cartlify.money_log AS m WHERE m.id = p_line_id;
  IF v_line."orderId" IS NULL OR v_line.purpose IN ('late_payment', 'shipping') THEN
    RETURN;
  END IF;

  SELECT * INTO v_invoice
  FROM cartlify.tax_documents AS d
  WHERE d."orderId" = v_line."orderId" AND d.kind = 'invoice' AND d."correctsId" IS NULL
  ORDER BY d.id
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT * INTO v_credit
  FROM cartlify.tax_documents AS d
  WHERE d.kind = 'credit_note' AND d."moneyLogId" = p_line_id
    AND NOT EXISTS (SELECT 1 FROM cartlify.tax_documents AS x WHERE x.kind = 'invoice' AND x."correctsId" = d.id)
  ORDER BY d.id DESC
  LIMIT 1;
  IF FOUND THEN
    PERFORM cartlify.add_money_tax_document(
      'invoice', v_invoice, v_credit.id, v_line,
      (
        SELECT jsonb_agg(e || jsonb_build_object(
          'net', -(e ->> 'net')::numeric, 'tax', -(e ->> 'tax')::numeric, 'gross', -(e ->> 'gross')::numeric
        ))
        FROM jsonb_array_elements(v_credit.lines) AS e
      ),
      ARRAY[p_line_id]
    );
  END IF;

  -- the shares of the decision now: those of its number, not the old ones it turned round
  v_number := (
    SELECT max((e ->> 'decision')::integer)
    FROM jsonb_array_elements(COALESCE(v_line."taxShares", '[]'::jsonb)) AS e
  );
  v_lines := (
    SELECT jsonb_agg(e - 'at' - 'decision' - 'reverses' ORDER BY o)
    FROM jsonb_array_elements(COALESCE(v_line."taxShares", '[]'::jsonb)) WITH ORDINALITY AS x (e, o)
    WHERE (e ->> 'decision')::integer = v_number AND NOT COALESCE((e ->> 'reverses')::boolean, false)
  );
  PERFORM cartlify.add_money_tax_document('credit_note', v_invoice, v_invoice.id, v_line, v_lines, ARRAY[p_line_id]);
END;
$$;

-- The documents of the journal (docs/taxes.md): a refund when it is sent, a line written as it is
-- (money sent outside the app, a refund that failed after it was sent, money the buyer gave back),
-- and the decision of what money given back by hand or taken by a bank was for make their documents
-- in the same transaction.
CREATE OR REPLACE FUNCTION cartlify.money_log_tax_documents () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NEW.event = 'money.refund' THEN
    IF NEW.state = 'sent' AND (TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM 'sent') THEN
      PERFORM cartlify.make_money_tax_document(NEW.id);
    END IF;
  ELSIF TG_OP = 'INSERT' AND NEW.event IN ('money.outside', 'money.refund_failed', 'money.received') THEN
    PERFORM cartlify.make_money_tax_document(NEW.id);
  END IF;

  -- a decision of what money given back by hand or taken by a bank was for
  IF cartlify.money_line_decided_later(NEW) AND jsonb_typeof(NEW.meta) = 'array'
     AND (TG_OP = 'INSERT' OR NEW.meta IS DISTINCT FROM OLD.meta) THEN
    PERFORM cartlify.make_money_decision_documents(NEW.id);
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_log_tax_documents ON cartlify.money_log;

CREATE TRIGGER trg_money_log_tax_documents
AFTER INSERT OR UPDATE OF state, meta ON cartlify.money_log FOR EACH ROW
EXECUTE FUNCTION cartlify.money_log_tax_documents ();

-- The fiscal receipt of a document of ours (docs/taxes.md): a receipt for an invoice (a sale, or an
-- invoice that reverses a credit note), a return receipt for a credit note, when the shop makes
-- receipts (root wrote the moment of the receipt, receiptMoment). The row waits for the worker of
-- the receipts, which registers it at the provider of the app (RECEIPT_PROVIDER, the env: the
-- database does not know it, the row takes the name at its first try). A correction follows the
-- receipt it corrects: a credit note of an invoice without a receipt (the sale was not registered:
-- the shop made no receipts then, or the receipt waits for the shipment) gets none now, the
-- shipment makes it after the receipt of the sale. Once a document. Internal: the steps that make
-- the documents call it.
CREATE OR REPLACE FUNCTION cartlify.make_document_receipt (p_document_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_doc cartlify.tax_documents%ROWTYPE;
  v_kind cartlify."TaxDocumentKind";
  v_corrects integer;
  v_id integer;
BEGIN
  IF (cartlify.shop_setting_now('receiptMoment') #>> '{}') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_doc FROM cartlify.tax_documents AS d WHERE d.id = p_document_id;
  IF NOT FOUND OR v_doc.kind NOT IN ('invoice', 'credit_note')
     OR EXISTS (SELECT 1 FROM cartlify.tax_documents AS r WHERE r."documentId" = v_doc.id) THEN
    RETURN NULL;
  END IF;

  IF v_doc.kind = 'invoice' AND v_doc."correctsId" IS NULL THEN
    v_kind := 'receipt';
  ELSE
    -- a credit note corrects the receipt of its invoice; an invoice that reverses a credit note the
    -- return receipt of that credit note
    SELECT r.id INTO v_corrects
    FROM cartlify.tax_documents AS r
    WHERE r."documentId" = v_doc."correctsId";
    IF v_corrects IS NULL THEN
      RETURN NULL;
    END IF;
    v_kind := CASE WHEN v_doc.kind = 'credit_note' THEN 'return_receipt' ELSE 'receipt' END;
  END IF;

  INSERT INTO cartlify.tax_documents (
    kind, "orderId", "moneyLogId", "correctsId", "documentId", locale, currency, seller, buyer,
    lines, totals, details, net, tax, gross, "taxCountry", "taxRule", "receiptState",
    "receiptStateAt", "receiptNextAt"
  )
  VALUES (
    v_kind, v_doc."orderId", v_doc."moneyLogId", v_corrects, v_doc.id, v_doc.locale, v_doc.currency,
    v_doc.seller, v_doc.buyer, v_doc.lines, v_doc.totals,
    jsonb_build_object('document', v_doc.series || '-' || v_doc.number),
    v_doc.net, v_doc.tax, v_doc.gross, v_doc."taxCountry", v_doc."taxRule", 'pending',
    clock_timestamp() AT TIME ZONE 'UTC', clock_timestamp() AT TIME ZONE 'UTC'
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- The receipt of the sale when the order is sent (receiptMoment shipment; a pickup is ready when it
-- is marked sent), and after it the receipts of the credit notes and of the invoices that reversed
-- them, which came before (a part refunded before the parcel went), in their order.
CREATE OR REPLACE FUNCTION cartlify.orders_receipt_at_shipment () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_doc integer;
BEGIN
  IF (cartlify.shop_setting_now('receiptMoment') #>> '{}') IS DISTINCT FROM 'shipment' THEN
    RETURN NULL;
  END IF;

  FOR v_doc IN
    SELECT d.id
    FROM cartlify.tax_documents AS d
    WHERE d."orderId" = NEW.id AND d.kind IN ('invoice', 'credit_note')
    ORDER BY d.id
  LOOP
    PERFORM cartlify.make_document_receipt(v_doc);
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_receipt_at_shipment ON cartlify.orders;

CREATE TRIGGER trg_orders_receipt_at_shipment
AFTER UPDATE OF status ON cartlify.orders FOR EACH ROW
WHEN (OLD.status = 'paid' AND NEW.status = 'shipped')
EXECUTE FUNCTION cartlify.orders_receipt_at_shipment ();

-- The answer of the provider for a receipt that waits, written by the worker of the receipts (the
-- system): the provider that took it, the state (pending: to send again at p_next_at, or taken and
-- registered later; registered; refused: its data needs a person, no more tries), what the provider
-- gave (its number, the link to check it, the code and the text to print; null keeps what was
-- there) and the last error. A receipt that does not wait any more (another try wrote it, an admin
-- confirmed it by hand) is left as it is. True when the receipt became registered with this
-- answer: the buyer gets the mail of the receipt once.
CREATE OR REPLACE FUNCTION cartlify.record_receipt_result (
  p_document_id integer,
  p_provider text,
  p_state text,
  p_number text,
  p_url text,
  p_code text,
  p_text text,
  p_error text,
  p_next_at timestamp
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_doc cartlify.tax_documents%ROWTYPE;
  v_state cartlify."ReceiptState";
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'RECEIPT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_state NOT IN ('pending', 'registered', 'refused') OR p_provider IS NULL
     OR (p_state = 'pending' AND p_next_at IS NULL) THEN
    RAISE EXCEPTION 'RECEIPT_RESULT_INVALID';
  END IF;
  v_state := p_state::cartlify."ReceiptState";

  SELECT * INTO v_doc
  FROM cartlify.tax_documents AS d
  WHERE d.id = p_document_id AND d.kind IN ('receipt', 'return_receipt')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECEIPT_NOT_FOUND';
  END IF;
  IF v_doc."receiptState" <> 'pending' THEN
    RETURN false;
  END IF;

  UPDATE cartlify.tax_documents AS d
  SET provider = p_provider,
    "receiptState" = v_state,
    "receiptStateAt" = CASE
      WHEN v_state <> v_doc."receiptState" THEN clock_timestamp() AT TIME ZONE 'UTC'
      ELSE d."receiptStateAt"
    END,
    "receiptNumber" = COALESCE(left(p_number, 100), d."receiptNumber"),
    -- a link to check the receipt on https only (tax_documents_receipt_url_chk): another one is
    -- not kept
    "receiptUrl" = COALESCE(
      CASE WHEN length(p_url) <= 2048 AND p_url ~ '^https://[^[:space:]]+$' THEN p_url END,
      d."receiptUrl"
    ),
    -- the image of the code a provider gives, within a size: another one is not kept
    "receiptCode" = COALESCE(CASE WHEN length(p_code) <= 200000 THEN p_code END, d."receiptCode"),
    "receiptText" = COALESCE(left(p_text, 500), d."receiptText"),
    "receiptAttempts" = d."receiptAttempts" + 1,
    "receiptError" = left(p_error, 500),
    "receiptNextAt" = CASE WHEN v_state = 'pending' THEN p_next_at END
  WHERE d.id = p_document_id;

  RETURN v_state = 'registered';
END;
$$;

-- An admin or root made the receipt by hand at the fiscal service (the provider refused it, or does
-- not answer for long): the receipt is confirmed with the number it got there, and the link when
-- there is one; it is not sent any more. p_provider is the provider of the app. A receipt that
-- is registered, or confirmed already, is not confirmed again (RECEIPT_STATE_INVALID).
CREATE OR REPLACE FUNCTION cartlify.confirm_receipt_manual (
  p_document_id integer,
  p_provider text,
  p_number text,
  p_url text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_doc cartlify.tax_documents%ROWTYPE;
BEGIN
  -- root or an admin root allowed to handle the money: a receipt confirmed by hand stops its tries
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'RECEIPT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- the link the admin gives is shown to the buyer: https only
  IF btrim(COALESCE(p_number, '')) = '' OR length(p_number) > 100 OR p_provider IS NULL
     OR length(COALESCE(p_url, '')) > 2048
     OR (btrim(COALESCE(p_url, '')) <> '' AND btrim(p_url) !~ '^https://[^[:space:]]+$') THEN
    RAISE EXCEPTION 'RECEIPT_RESULT_INVALID';
  END IF;

  SELECT * INTO v_doc
  FROM cartlify.tax_documents AS d
  WHERE d.id = p_document_id AND d.kind IN ('receipt', 'return_receipt')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECEIPT_NOT_FOUND';
  END IF;
  IF v_doc."receiptState" NOT IN ('pending', 'refused') THEN
    RAISE EXCEPTION 'RECEIPT_STATE_INVALID';
  END IF;

  UPDATE cartlify.tax_documents AS d
  SET provider = COALESCE(d.provider, p_provider),
    "receiptState" = 'manual',
    "receiptStateAt" = clock_timestamp() AT TIME ZONE 'UTC',
    "receiptNumber" = btrim(p_number),
    "receiptUrl" = NULLIF(btrim(COALESCE(p_url, '')), ''),
    "receiptNextAt" = NULL,
    "receiptConfirmedById" = cartlify.current_actor_id()
  WHERE d.id = p_document_id;
END;
$$;

------------------------------------------------------------
-- RETURNS: THE STATEMENTS OF WITHDRAWAL AND OF RETURN
------------------------------------------------------------

-- Whether the goods of an order were never handed over to the buyer: a paid order that was not
-- sent (no parcel of it the carrier took: one it took makes the order a sent one for the statements,
-- decision 16 of the delivery), or a pickup that is ready and not collected (shipped, the goods
-- still on the shelf of the shop). A statement for such an order takes its goods back at once.
-- Internal step: the returns functions call it with the status they read under the lock of the
-- order; the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.order_goods_on_shelf (p_order_id integer, p_status cartlify."OrderStatus") RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT (
      p_status = 'paid'
      AND NOT EXISTS (
        SELECT 1
        FROM cartlify.order_shipments AS s
        WHERE s."orderId" = p_order_id
          AND s."returnId" IS NULL
          AND s.direction = 'to_buyer'
          AND s.state NOT IN ('created', 'void_pending', 'voided')
      )
    )
    OR (
      p_status = 'shipped'
      AND EXISTS (
        SELECT 1 FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id AND d.method = 'pickup'
      )
    );
$$;

-- What the buyer gave the shop back outside the app for a row of a statement (record_money_received:
-- the share of the row in the goods line, with the corrections of it). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_received (p_item_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM((m.value ->> 'amount')::numeric), 0)
  FROM cartlify.return_items AS i
  JOIN cartlify.money_log AS l ON l."returnId" = i."returnId"
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
  ) AS m (value)
  WHERE i.id = p_item_id
    AND l.event IN ('money.received', 'money.correction')
    AND l.purpose = 'return'
    AND (m.value ->> 'returnItemId')::integer = p_item_id
$$;

-- How many units of a row of q units costing p_amount the money p_received pays all of, by the
-- shares of the units (return_row_shares_of): each unit but the last its part of the sum rounded to
-- the money of the shop, the last what is left (10.00 for three units: 3.33, 3.33, 3.34). The first k
-- units are paid once the money reaches the shares of k units (6.66 two of the three), all of them
-- once it reaches the sum. A unit whose share rounds to nothing is paid only with the whole sum.
-- What money the buyer gave back covers (item_units_stated, refresh_return_state; item 1 after the
-- last round of the logic). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_units_covered (
  p_quantity integer,
  p_amount numeric,
  p_received numeric
) RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT CASE
    WHEN p_quantity <= 0 OR p_received <= 0 THEN 0
    WHEN p_received >= p_amount THEN p_quantity
    WHEN round(p_amount / p_quantity, cartlify.money_digits ()) <= 0 THEN 0
    ELSE LEAST(
      p_quantity - 1,
      floor(p_received / round(p_amount / p_quantity, cartlify.money_digits ()))::integer
    )
  END
$$;

-- The units of an item of an order its statements hold (item 2 of the last round of the logic): a
-- row whose money was refused gives its units back, and a row whose goods never came to the shop and
-- whose money the buyer gave back outside the app (return_row_received) gives back the units that
-- money covers (return_row_units_covered), the units of the part left held. Every count of the units already stated (a new
-- statement, the results of the goods, the status of the order by its parcels, the alerts and the
-- cancels of the app, the page of withdrawal) reads it; the units of one statement left out when it
-- is given, and with p_over_manual an open row of a statement of the form without the code no admin
-- accepted yet (its goods still expected, no money back: a statement of the account or of the code
-- takes those units over, create_return). Internal step; the app reads it too.
CREATE OR REPLACE FUNCTION cartlify.item_units_stated (
  p_order_item_id integer,
  p_except_return_id integer DEFAULT NULL,
  p_over_manual boolean DEFAULT false
) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM(
    CASE
      WHEN i.goods = 'not_arrived' AND i.money = 'refunded' AND i.amount > 0 THEN
        i.quantity - cartlify.return_row_units_covered (i.quantity, i.amount, cartlify.return_row_received (i.id))
      ELSE i.quantity
    END
  ), 0)::integer
  FROM cartlify.return_items AS i
  WHERE i."orderItemId" = p_order_item_id AND i.money <> 'refused'
    AND (p_except_return_id IS NULL OR i."returnId" <> p_except_return_id)
    AND NOT (
      p_over_manual
      AND i.goods = 'expected'
      AND i.money = 'not_refunded'
      AND EXISTS (
        SELECT 1 FROM cartlify.returns AS r
        WHERE r.id = i."returnId" AND r.source = 'form_manual'
          AND r."closedAt" IS NULL AND r."acceptedAt" IS NULL
      )
    )
$$;

-- What the buyer gave the shop back outside the app of the delivery that went back with the
-- statements of an order (the lines of the part delivery, with the corrections of them). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_delivery_received (p_order_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM(l.amount), 0)
  FROM cartlify.money_log AS l
  WHERE l."orderId" = p_order_id
    AND l.purpose = 'return'
    AND l.part = 'delivery'
    AND (l.event = 'money.received' OR (l.event = 'money.correction' AND l.method IS NOT NULL))
$$;

-- Refreshes what the statements of an order say about it. A statement is over when none of its rows
-- waits for its goods or for its money (every row has a result of the goods other than expected, and
-- its money is refunded or refused; a row whose transfer failed is still owed its money) and no way
-- back the shop owes is left (return_way_back_owed; none for a statement whose goods were all
-- refused), and no transfer of its money is on its way (a way back left alone goes by a transfer of
-- its own, with no row to wait for it): it is
-- closed in the name of the actor of the context, who set the last result (empty for the system).
-- The state of the order is one value for the whole order: none, open or open_partial while a
-- statement is open (partial when part of the money went back), then full when every unit of every
-- item went back with its money and the delivery (a line of the money journal that sent it,
-- return_delivery_sent, or money already with the buyer that paid it), partial when some did, declined when none did.
-- What the buyer gave back outside the app is no return (decision 7 of the final check of the
-- logic): a row whose money came back whole (return_row_received) went back with no money, and of
-- one whose money came back in part the units that money covers did not go back
-- (return_row_units_covered, item 1 after the last round of the logic); the delivery that came back
-- (return_delivery_received) did not go back. A paid order whose every unit
-- is back (on the shelf, written off or lost) becomes cancelled, and so does a shipped one whose
-- statements are all closed with all the money and the delivery back (the buyer refused the parcel):
-- a cancelled order is not sent, so what held it (orders.holds) goes with the cancel. A statement it
-- closes gets a line of the journal of the statements (return.finish), and so does each of
-- p_return_ids, the statements whose step it follows, when the status of the order changes
-- (return.order_status). Internal step: runs as the owner, the app has no execute right (db/01); the
-- functions below call it in their own transaction.
CREATE OR REPLACE FUNCTION cartlify.refresh_return_state (p_order_id integer, p_return_ids integer[]) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_any    boolean;
  v_open   boolean;
  v_money  boolean;
  v_full   boolean;
  v_whole  boolean;
  v_shelf  boolean;
  v_order_status text;
  v_status cartlify."ReturnStatus";
  v_closed integer[];
BEGIN
  WITH closed AS (
  UPDATE cartlify.returns AS r
  SET
    "closedAt" = now() AT TIME ZONE 'UTC',
    "closedById" = cartlify.current_actor_id()
  WHERE r."orderId" = p_order_id
    AND r."closedAt" IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM cartlify.return_items AS i
      WHERE i."returnId" = r.id
        AND (i.goods = 'expected' OR i.money IN ('not_refunded', 'pending', 'failed'))
    )
    AND COALESCE(cartlify.return_way_back_owed (r.id), 0) = 0
    AND NOT EXISTS (
      SELECT 1
      FROM cartlify.money_log AS l
      WHERE l."returnId" = r.id
        AND l.purpose = 'return'
        AND l.event = 'money.refund'
        AND l.state = 'in_transit'
        AND NOT EXISTS (
          SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
        )
    )
  RETURNING r.id
  )
  SELECT array_agg(c.id ORDER BY c.id) INTO v_closed FROM closed AS c;

  PERFORM cartlify.log_return_step (c.id, 'return.finish', '[]'::jsonb)
  FROM unnest(v_closed) AS c (id);

  SELECT
    EXISTS (SELECT 1 FROM cartlify.returns AS r WHERE r."orderId" = p_order_id),
    EXISTS (SELECT 1 FROM cartlify.returns AS r WHERE r."orderId" = p_order_id AND r."closedAt" IS NULL),
    EXISTS (
      SELECT 1
      FROM cartlify.return_items AS i
      JOIN cartlify.returns AS r ON r.id = i."returnId"
      WHERE r."orderId" = p_order_id AND i.money = 'refunded'
        AND cartlify.return_row_received (i.id) < i.amount
    )
    -- the delivery the buyer still has of it
    OR cartlify.return_delivery_sent (p_order_id) - cartlify.return_delivery_received (p_order_id) > 0
  INTO v_any, v_open, v_money;

  -- every unit of every item of the order came back with its money
  v_full := NOT EXISTS (
    SELECT 1
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
      AND oi.quantity > COALESCE(
        (
          SELECT SUM(
            i.quantity - cartlify.return_row_units_covered (i.quantity, i.amount, cartlify.return_row_received (i.id))
          )
          FROM cartlify.return_items AS i
          WHERE i."orderItemId" = oi.id AND i.money = 'refunded'
        ),
        0
      )
  );

  -- ... and the whole delivery went with them, when the buyer paid for one: what a transfer or
  -- money sent outside the app gave back of it and what money already with the buyer paid of it
  -- (the shares of the delivery the row that took it back holds, return_row_shares_of) make its price
  IF v_full AND COALESCE(
    (SELECT d.price FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id), 0
  ) > 0 THEN
    v_full := cartlify.return_delivery_sent (p_order_id) - cartlify.return_delivery_received (p_order_id) + COALESCE((
      SELECT SUM(s.amount)
      FROM cartlify.return_row_shares_of (p_order_id, false) AS s
      JOIN cartlify.return_items AS i ON i.id = s.return_item_id
      WHERE s.part = 'delivery' AND i.money = 'refunded'
    ), 0) >= (SELECT d.price FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id);
  END IF;

  v_status := CASE
    WHEN NOT v_any THEN 'none'
    WHEN v_open AND v_money THEN 'open_partial'
    WHEN v_open THEN 'open'
    WHEN v_full THEN 'full'
    WHEN v_money THEN 'partial'
    ELSE 'declined'
  END;

  -- every unit of every item is back with the shop, whatever became of the money
  v_whole := NOT EXISTS (
    SELECT 1
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
      AND oi.quantity > COALESCE(
        (
          SELECT SUM(i.quantity)
          FROM cartlify.return_items AS i
          WHERE i."orderItemId" = oi.id AND i.goods IN ('to_stock', 'written_off', 'lost')
        ),
        0
      )
  );

  SELECT o.status::text INTO v_order_status FROM cartlify.orders AS o WHERE o.id = p_order_id;

  v_shelf := cartlify.order_goods_on_shelf (p_order_id, v_order_status::cartlify."OrderStatus");

  -- a paid order the carrier took a parcel of is a sent one (decision 16 of the delivery)
  IF (v_shelf AND v_whole)
     OR (v_order_status = 'shipped' AND v_status = 'full')
     OR (v_order_status = 'paid' AND NOT v_shelf AND v_status = 'full') THEN
    UPDATE cartlify.orders AS o
    SET status = 'cancelled', "cancelledAt" = now() AT TIME ZONE 'UTC', holds = '[]'::jsonb
    WHERE o.id = p_order_id;

    PERFORM cartlify.log_return_step (
      s.id,
      'return.order_status',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('status', v_order_status, 'cancelled'))
      )
    )
    FROM unnest(p_return_ids) AS s (id);
  END IF;

  UPDATE cartlify.orders AS o
  SET "returnStatus" = v_status
  WHERE o.id = p_order_id
    AND o."returnStatus" IS DISTINCT FROM v_status;
END;
$$;

-- Locks what every function that changes a statement of an order locks, in one order for all of them:
-- the order, then every statement of the order in the order of their ids; the rows follow, in the
-- function. Two of them that meet on an order wait for one another's order, never for a statement
-- each holds (the closing of the statements of the order, refresh_return_state, touches them all).
-- Returns the id of the order (RETURN_NOT_FOUND for a statement that is not there). Internal step:
-- runs as the owner, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.lock_return_order (p_return_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
BEGIN
  SELECT r."orderId" INTO v_order_id FROM cartlify.returns AS r WHERE r.id = p_return_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETURN_NOT_FOUND';
  END IF;

  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  PERFORM 1 FROM cartlify.returns AS r WHERE r."orderId" = v_order_id ORDER BY r.id FOR UPDATE;

  RETURN v_order_id;
END;
$$;

-- The parcels of the delivery provider a statement takes units from before the carrier took them
-- (decisions 16 and 22 of the delivery): every parcel only made whose boxes hold an item of the
-- statement waits for its void (the worker of the voids, or the admin, closes it), the others stay;
-- the admin makes a parcel of what is left. A statement of the form without the code does it once
-- an admin accepted it. A refusal voids none: its units are the ones of the parcels the carrier
-- took, a parcel only made that holds the same item holds other units of it. Internal step:
-- create_return and accept_return call it under the lock of the order; the app has no execute
-- right (db/01).
CREATE OR REPLACE FUNCTION cartlify.void_statement_parcels (p_return_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.order_shipments AS s
  SET state = 'void_pending'
  WHERE s."orderId" = (
      SELECT r."orderId"
      FROM cartlify.returns AS r
      WHERE r.id = p_return_id AND r.reason IS DISTINCT FROM 'refused'
    )
    AND s.state = 'created'
    AND s."providerParcelId" IS NOT NULL
    AND s."returnId" IS NULL
    AND s.direction = 'to_buyer'
    AND EXISTS (
      SELECT 1
      FROM cartlify.shipment_boxes AS b
      CROSS JOIN LATERAL jsonb_array_elements(b.items) AS e
      JOIN cartlify.return_items AS i
        ON i."returnId" = p_return_id AND i."orderItemId" = (e.value ->> 'orderItemId')::integer
      WHERE b."shipmentId" = s.id
    );
END;
$$;

-- The results that bring back at once the units of the rows of a statement that wait for their goods
-- while those goods are still on the shelf of the shop: a list for apply_return_results ({ itemId,
-- quantity, goods: to_stock }), NULL for none. Every unit of the rows when the goods of the order
-- were never handed over (order_goods_on_shelf); with p_in_part, an order the carrier took a part of
-- (decision 16 of the delivery; an order of a carrier shipped with its first parcel, or a paid one
-- something holds; a send by hand lays every unit out at once) gives back the units still on the
-- shelf, the ones of the parcels it has not taken and the ones in
-- no parcel, the units of the rows of the other statements of the
-- item counted on the shelf first, as they were. Internal step: the functions of the statements call
-- it under the lock of the order with the status they read; the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.return_shelf_results (
  p_return_id integer,
  p_status cartlify."OrderStatus",
  p_in_part boolean
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT jsonb_agg(
    jsonb_build_object('itemId', i.id, 'quantity', u.units, 'goods', 'to_stock') ORDER BY i.id
  )
  FROM cartlify.return_items AS i
  JOIN cartlify.returns AS r ON r.id = i."returnId"
  JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN cartlify.order_goods_on_shelf (r."orderId", p_status) THEN i.quantity
      WHEN p_in_part AND (
        p_status = 'paid'
        OR (
          p_status = 'shipped'
          AND EXISTS (
            SELECT 1 FROM cartlify.order_deliveries AS d
            WHERE d."orderId" = r."orderId" AND d.method = 'carrier'
          )
        )
      ) THEN LEAST(
        i.quantity,
        oi.quantity
          - (
            SELECT COALESCE(SUM((e.value ->> 'quantity')::integer), 0)
            FROM cartlify.order_shipments AS s
            JOIN cartlify.shipment_boxes AS b ON b."shipmentId" = s.id
            CROSS JOIN LATERAL jsonb_array_elements(b.items) AS e
            WHERE s."orderId" = r."orderId"
              AND s."returnId" IS NULL
              AND s.direction = 'to_buyer'
              AND s.state NOT IN ('created', 'void_pending', 'voided')
              AND (e.value ->> 'orderItemId')::integer = oi.id
          )
          - cartlify.item_units_stated (oi.id, r.id)
      )
      ELSE 0
    END AS units
  ) AS u
  WHERE r.id = p_return_id AND i.goods = 'expected' AND u.units > 0;
$$;

-- Makes a statement of withdrawal or of return for the items of a paid, shipped or delivered order
-- and returns its id. The one place a statement is made, for every source: an admin (any basis, any
-- reason of an admin), the buyer from the account (withdrawal, an order of their own), the system
-- for the public form (withdrawal, the code in the link vouched for the order, or a form without
-- one that an admin checks by hand). RETURN_FORBIDDEN for any other actor; a buyer that does not own
-- the order finds none (RETURN_ORDER_NOT_FOUND). p_items is a list of { orderItemId, quantity }: each
-- item of the order once, units not above what the order bought less what other statements hold (a
-- row whose money was refused gives its units back); a statement of withdrawal takes no item whose
-- product has no right of withdrawal (RETURN_ITEM_NOT_RETURNABLE) and, for a delivered order, only
-- until the end of the period of its contract (withdrawal_ends_at with the grace and the time zone
-- of the shop, which the server gives; RETURN_PERIOD_OVER). The moment of the statement is now; an
-- admin may name a moment of the past (a parcel refused at the door), never of the future and never
-- before the order was paid (RETURN_STATED_AT_INVALID). The name
-- and the email are what the answers go to (RETURN_CONTACT_REQUIRED); the address and the browser
-- come from the context of the request. An extension names a statement of the same order. The reason
-- shop_cancel (a paid order, basis other) takes the goods back to the stock at once and cancels the
-- order when all of it is back; the reason refused (a shipped order, basis withdrawal) takes whatever is left of the
-- order (RETURN_REASON_INVALID for the other basis, RETURN_ORDER_NOT_RETURNABLE for the other status),
-- whatever the right of withdrawal of its items, with the moment of the admin (RETURN_STATED_AT_INVALID
-- without it or before the send). The reason not_delivered (an admin, basis other, a sent order)
-- names goods that never reached the buyer. The system makes a statement of its own (source system, basis
-- other, only the reasons dispute_lost and provider_refund, which nobody else gives:
-- RETURN_REASON_INVALID) for a paid order not sent whose money went back to the buyer another way:
-- it takes whatever is left of the order and brings the goods back at once, as shop_cancel. A
-- statement of the buyer or of an admin (any basis, any reason) for a paid order that was not sent
-- brings the goods back at once too (return_shelf_results; its money goes back after the commit),
-- and cancels the order when it is all of it. A pickup that is ready and
-- not collected (shipped, its goods still on the shelf of the shop) is a paid order that was not
-- sent for all of this: the shop cancels it, and a statement of the buyer brings its goods back.
-- Each statement gets the next number of its order (the code the buyer and the admins see). A
-- statement from the account or with the code takes the units an open form without the code holds
-- (take_back_manual_units): the form gives them up as not arrived, refused, stated_again. The
-- parcels of the delivery provider the carrier has not taken that hold an item of the statement wait
-- for their void (void_statement_parcels; a form without the code once accepted). A paid order the
-- carrier took a parcel of is a sent one (decision 16 of the delivery): a statement of the buyer
-- brings back at once only the units still on the shelf, the ones on their way are expected; the
-- shop cancels only units still on the shelf (shop_cancel of a unit on its way:
-- RETURN_ORDER_NOT_RETURNABLE).
CREATE OR REPLACE FUNCTION cartlify.create_return (
  p_order_id integer,
  p_items jsonb,
  p_source cartlify."ReturnSource",
  p_basis cartlify."ReturnBasis",
  p_reason cartlify."ReturnReason",
  p_description text,
  p_contact_name text,
  p_contact_email text,
  p_stated_at timestamp without time zone,
  p_extends_id integer,
  p_grace_days integer,
  p_time_zone text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor     integer := cartlify.current_actor_id();
  -- to the millisecond the columns keep, so that the moment of a statement made in the same
  -- millisecond as the payment is not before it
  v_now       timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_stated    timestamp;
  v_paid_at   timestamp;
  v_name      text := btrim(p_contact_name);
  v_email     text := btrim(p_contact_email);
  v_status    cartlify."OrderStatus";
  v_confirmed boolean;
  v_owner     integer;
  v_delivered timestamp;
  v_days      integer;
  v_return_id integer;
  v_row       jsonb;
  v_item      record;
  v_taken     integer;
  v_on_shelf  boolean;
  v_number    integer;
  v_results   jsonb;
  -- the units the statements of the form without the code gave up to this one
  v_given     jsonb := '[]'::jsonb;
  -- the parcels of the delivery provider a refusal takes: a provider tells it of a parcel that goes
  -- back, so only the parcels coming back; the admin tells it from the buyer or the carrier, and the
  -- provider may skip the state going back or never send it, so every parcel not delivered
  v_back      cartlify."ParcelState"[] := CASE
    WHEN p_source = 'system' THEN ARRAY['returning', 'returned']::cartlify."ParcelState"[]
    ELSE ARRAY['sent', 'returning', 'returned']::cartlify."ParcelState"[]
  END;
BEGIN
  IF p_source = 'admin' THEN
    IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
      RAISE EXCEPTION 'RETURN_FORBIDDEN';
    END IF;
  ELSIF p_source = 'account' THEN
    IF cartlify.current_actor_role () IS DISTINCT FROM 'USER' OR v_actor IS NULL OR p_basis <> 'withdrawal' THEN
      RAISE EXCEPTION 'RETURN_FORBIDDEN';
    END IF;
  ELSIF p_source = 'system' THEN
    IF NOT cartlify.is_system () THEN
      RAISE EXCEPTION 'RETURN_FORBIDDEN';
    END IF;
  ELSIF NOT cartlify.is_system () OR p_basis <> 'withdrawal' THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the reasons of the system are its own, and nobody else gives them; beside them the system tells
  -- a parcel the carrier says the buyer refused (decision 16 of the delivery)
  IF (p_source = 'system')
     <> COALESCE(p_reason IN ('dispute_lost', 'provider_refund'), false)
     AND NOT (p_source = 'system' AND p_reason IS NOT DISTINCT FROM 'refused') THEN
    RAISE EXCEPTION 'RETURN_REASON_INVALID';
  END IF;

  IF p_stated_at IS NOT NULL AND p_source <> 'admin'
     AND NOT (p_source = 'system' AND p_reason IS NOT DISTINCT FROM 'refused') THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- a buyer finds the order of another no more than a stranger finds none: the lock is taken only
  -- on an order they own
  IF p_source = 'account' AND NOT EXISTS (
    SELECT 1 FROM cartlify.orders AS o WHERE o.id = p_order_id AND o."userId" = v_actor
  ) THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_FOUND';
  END IF;

  SELECT o.status, o.confirmed, o."userId", o."deliveredAt", o."withdrawalDays", o."paidAt"
  INTO v_status, v_confirmed, v_owner, v_delivered, v_days, v_paid_at
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_FOUND';
  END IF;

  IF NOT v_confirmed OR v_status NOT IN ('paid', 'shipped', 'delivered') THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;

  -- the goods were never handed over: a paid order not sent, or a pickup ready and not collected
  v_on_shelf := cartlify.order_goods_on_shelf (p_order_id, v_status);

  -- anybody who knows the order and its recipient can send the form without the code: one such
  -- statement waits for the check of an admin at a time per order (under the lock of the order);
  -- once an admin accepted it, another may come for the units left
  IF p_source = 'form_manual' AND EXISTS (
    SELECT 1
    FROM cartlify.returns AS r
    WHERE r."orderId" = p_order_id
      AND r.source = 'form_manual'
      AND r."closedAt" IS NULL
      AND r."acceptedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'RETURN_MANUAL_UNDER_REVIEW';
  END IF;

  IF v_name IS NULL OR v_name = '' OR v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'RETURN_CONTACT_REQUIRED';
  END IF;

  v_stated := COALESCE(p_stated_at, v_now);

  -- never of the future, and never before the order was paid: a withdrawal cannot come before the
  -- purchase, and a moment long gone would bring a period that is over back
  IF v_stated > v_now OR v_stated < v_paid_at THEN
    RAISE EXCEPTION 'RETURN_STATED_AT_INVALID';
  END IF;

  -- a parcel refused is told with the moment the carrier gives, which is the admin's to give (or the
  -- one of the event of the provider; the period and the reports count from it) and never before
  -- the parcel was sent: the parcels of the provider the refusal takes when there are, all of them else
  IF p_reason = 'refused' THEN
    IF p_stated_at IS NULL OR v_stated < COALESCE(
      (
        SELECT MAX(sh."shippedAt")
        FROM cartlify.order_shipments AS sh
        WHERE sh."orderId" = p_order_id AND sh."returnId" IS NULL
          AND sh.state = ANY (v_back)
      ),
      (
        SELECT MAX(sh."shippedAt")
        FROM cartlify.order_shipments AS sh
        WHERE sh."orderId" = p_order_id AND sh."returnId" IS NULL
      ),
      v_paid_at
    ) THEN
      RAISE EXCEPTION 'RETURN_STATED_AT_INVALID';
    END IF;
  END IF;

  -- the reasons that cancel an order. shop_cancel: the shop cancels a paid order that was not sent
  -- (outside the withdrawal); its goods are on the shelf, so they come back to the stock at once
  -- and, when it is the whole order, the order is cancelled; dispute_lost and provider_refund are the
  -- same for the system. refused: the buyer refused a parcel that was sent (a withdrawal). refused
  -- and the reasons of the system take whatever is left of the order, a part named is widened
  IF p_reason IN ('shop_cancel', 'dispute_lost', 'provider_refund') THEN
    IF p_basis <> 'other' THEN
      RAISE EXCEPTION 'RETURN_REASON_INVALID';
    END IF;
    -- the shop cancels units still on the shelf of an order the carrier took a part of too (an
    -- order of a carrier shipped with its first parcel, or a paid one something holds): its units
    -- are checked once the rows are there
    IF NOT v_on_shelf AND NOT (
      p_reason = 'shop_cancel'
      AND (
        v_status = 'paid'
        OR (
          v_status = 'shipped'
          AND EXISTS (
            SELECT 1 FROM cartlify.order_deliveries AS d
            WHERE d."orderId" = p_order_id AND d.method = 'carrier'
          )
        )
      )
    ) THEN
      RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
    END IF;
  ELSIF p_reason = 'refused' THEN
    IF p_basis <> 'withdrawal' THEN
      RAISE EXCEPTION 'RETURN_REASON_INVALID';
    END IF;
    -- a sent order, or a paid one the carrier took a parcel of (decision 16 of the delivery), or a
    -- pickup ready at the shop nobody collected, whose refusal the system registers (decision 14 of
    -- the check of the logic): its goods are on the shelf and come back at once
    IF v_status NOT IN ('paid', 'shipped')
       OR (v_on_shelf AND NOT (v_status = 'shipped' AND p_source = 'system')) THEN
      RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
    END IF;
  ELSIF p_reason = 'not_delivered' THEN
    -- the shop: goods of a sent order that never reached the buyer (a parcel lost or coming back),
    -- the buyer has nothing to send back
    IF p_basis <> 'other' OR p_source <> 'admin' THEN
      RAISE EXCEPTION 'RETURN_REASON_INVALID';
    END IF;
    IF v_status NOT IN ('paid', 'shipped') OR v_on_shelf THEN
      RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
    END IF;
  END IF;

  -- a parcel of the delivery provider refused takes the units of its parcels (v_back) that no
  -- statement holds; the other parcels of the order may be delivered (decision 39 of the delivery)
  IF p_reason = 'refused' AND EXISTS (
    SELECT 1
    FROM cartlify.order_shipments AS sh
    WHERE sh."orderId" = p_order_id AND sh."returnId" IS NULL AND sh."providerParcelId" IS NOT NULL
  ) THEN
    SELECT COALESCE(
      jsonb_agg(jsonb_build_object('orderItemId', oi.id, 'quantity', b.units) ORDER BY oi.id),
      '[]'::jsonb
    )
    INTO p_items
    FROM cartlify.order_items AS oi
    CROSS JOIN LATERAL (
      SELECT LEAST(
        oi.quantity - cartlify.item_units_stated (oi.id),
        (
          SELECT COALESCE(SUM((e.value ->> 'quantity')::integer), 0)
          FROM cartlify.order_shipments AS s
          JOIN cartlify.shipment_boxes AS x ON x."shipmentId" = s.id
          CROSS JOIN LATERAL jsonb_array_elements(x.items) AS e
          WHERE s."orderId" = p_order_id
            AND s."returnId" IS NULL
            AND s.direction = 'to_buyer'
            AND s.state = ANY (v_back)
            AND (e.value ->> 'orderItemId')::integer = oi.id
        )
      ) AS units
    ) AS b
    WHERE oi."orderId" = p_order_id AND b.units > 0;
  ELSIF p_reason IN ('refused', 'dispute_lost', 'provider_refund') THEN
    SELECT COALESCE(
      jsonb_agg(jsonb_build_object('orderItemId', oi.id, 'quantity', oi.quantity - t.taken) ORDER BY oi.id),
      '[]'::jsonb
    )
    INTO p_items
    FROM cartlify.order_items AS oi
    CROSS JOIN LATERAL (SELECT cartlify.item_units_stated (oi.id) AS taken) AS t
    WHERE oi."orderId" = p_order_id AND oi.quantity > t.taken;
  END IF;

  -- the list: each item of the order once, with whole units above 0
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;

  FOR v_row IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
    IF jsonb_typeof(v_row) <> 'object'
       OR jsonb_typeof(v_row -> 'orderItemId') IS DISTINCT FROM 'number'
       OR (v_row ->> 'orderItemId') !~ '^[1-9][0-9]{0,9}$'
       OR (v_row ->> 'orderItemId')::bigint > 2147483647 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
    END IF;

    IF jsonb_typeof(v_row -> 'quantity') IS DISTINCT FROM 'number'
       OR (v_row ->> 'quantity') !~ '^[1-9][0-9]{0,8}$' THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_INVALID';
    END IF;
  END LOOP;

  IF (SELECT COUNT(DISTINCT (e.value ->> 'orderItemId')) FROM jsonb_array_elements(p_items) AS e)
     <> jsonb_array_length(p_items) THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REPEATED';
  END IF;

  -- each item is one of the order, and its units are there to take
  FOR v_item IN
    SELECT (e.value ->> 'orderItemId')::integer AS id, (e.value ->> 'quantity')::integer AS quantity
    FROM jsonb_array_elements(p_items) AS e
    ORDER BY 1
  LOOP
    DECLARE
      v_oi record;
    BEGIN
      SELECT oi.quantity, oi.withdrawal
      INTO v_oi
      FROM cartlify.order_items AS oi
      WHERE oi.id = v_item.id AND oi."orderId" = p_order_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
      END IF;

      v_taken := cartlify.item_units_stated (v_item.id);

      -- a form without the code holds units until an admin checks it: the buyer who states them
      -- from the account or with the code takes them, the form gives them up (stated_again)
      IF v_item.quantity > v_oi.quantity - v_taken AND p_source IN ('account', 'form_code') THEN
        v_given := v_given || cartlify.take_back_manual_units (
          p_order_id, v_item.id, v_item.quantity - (v_oi.quantity - v_taken), COALESCE(v_actor, v_owner)
        );

        v_taken := cartlify.item_units_stated (v_item.id);
      END IF;

      IF v_item.quantity > v_oi.quantity - v_taken THEN
        RAISE EXCEPTION 'RETURN_QUANTITY_EXCEEDED';
      END IF;

      -- a parcel refused is recorded whatever is in it: the money is a decision of the admin
      IF p_basis = 'withdrawal' AND p_reason IS DISTINCT FROM 'refused'
         AND v_oi.withdrawal IN ('perishable', 'personalised', 'periodical') THEN
        RAISE EXCEPTION 'RETURN_ITEM_NOT_RETURNABLE';
      END IF;
    END;
  END LOOP;

  -- the period of a delivered order, as of the moment of the statement; it starts with the
  -- delivery, so a paid or shipped order has none; 14 days is the least the law gives
  -- a grace or a zone the server did not give leaves no end to compare with: the period is over
  IF p_basis = 'withdrawal' AND v_status = 'delivered' AND v_delivered IS NOT NULL
     AND NOT COALESCE(
       v_stated <= cartlify.withdrawal_ends_at (v_delivered, COALESCE(v_days, 14), p_grace_days, p_time_zone),
       false
     ) THEN
    RAISE EXCEPTION 'RETURN_PERIOD_OVER';
  END IF;

  IF p_extends_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM cartlify.returns AS r WHERE r.id = p_extends_id AND r."orderId" = p_order_id
  ) THEN
    RAISE EXCEPTION 'RETURN_EXTENDS_INVALID';
  END IF;

  -- the number of the statement in its order, under the lock of the order: 1, 2, 3...
  SELECT COALESCE(MAX(r.number), 0) + 1 INTO v_number FROM cartlify.returns AS r WHERE r."orderId" = p_order_id;

  INSERT INTO cartlify.returns (
    "orderId", number, "extendsId", "statedAt", source, "createdById", basis, reason, description,
    "contactName", "contactEmail", ip, "userAgent", "createdAt", "updatedAt"
  )
  VALUES (
    p_order_id,
    v_number,
    p_extends_id,
    v_stated,
    p_source,
    CASE WHEN p_source IN ('admin', 'account') THEN v_actor END,
    p_basis,
    p_reason,
    NULLIF(btrim(p_description), ''),
    v_name,
    v_email,
    NULLIF(current_setting('cartlify.request_ip', true), ''),
    NULLIF(current_setting('cartlify.request_user_agent', true), ''),
    v_now,
    v_now
  )
  RETURNING id INTO v_return_id;

  INSERT INTO cartlify.return_items ("returnId", "orderItemId", quantity, amount, "createdAt", "updatedAt")
  SELECT v_return_id, oi.id, (e.value ->> 'quantity')::integer,
         oi."unitPrice" * (e.value ->> 'quantity')::integer, v_now, v_now
  FROM jsonb_array_elements(p_items) AS e
  JOIN cartlify.order_items AS oi ON oi.id = (e.value ->> 'orderItemId')::integer
  ORDER BY oi.id;

  -- a cancel by the shop of an order the carrier took a part of names only units still on the
  -- shelf: a unit on its way is the buyer's to refuse (refused) or a parcel lost (not_delivered)
  IF p_reason = 'shop_cancel' AND NOT v_on_shelf AND (
    SELECT COALESCE(SUM((e.value ->> 'quantity')::integer), 0)
    FROM jsonb_array_elements(
      COALESCE(cartlify.return_shelf_results (v_return_id, v_status, true), '[]'::jsonb)
    ) AS e
  ) < (SELECT SUM(i.quantity) FROM cartlify.return_items AS i WHERE i."returnId" = v_return_id) THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;

  PERFORM cartlify.log_return_step (
    v_return_id,
    'return.create',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('source', p_source),
        jsonb_build_array('basis', p_basis),
        jsonb_build_array('reason', p_reason),
        jsonb_build_array('extendsId', p_extends_id),
        jsonb_build_array(
          'items',
          (
            SELECT jsonb_agg(
              jsonb_build_object('itemId', i.id, 'orderItemId', i."orderItemId", 'quantity', i.quantity)
              ORDER BY i.id
            )
            FROM cartlify.return_items AS i
            WHERE i."returnId" = v_return_id
          )
        ),
        -- the words stay on the statement
        jsonb_build_array('described', CASE WHEN btrim(p_description) <> '' THEN true END)
      )
    )
  );

  -- the units a form without the code gave up: a line of that statement, and one of this
  IF v_given <> '[]'::jsonb THEN
    PERFORM cartlify.log_return_step (
      g.id,
      'return.units_taken',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array('items', g.items),
          jsonb_build_array('toReturnId', v_return_id)
        )
      )
    )
    FROM (
      SELECT
        (e.value ->> 'returnId')::integer AS id,
        jsonb_agg(e.value - 'returnId' ORDER BY (e.value ->> 'itemId')::integer) AS items
      FROM jsonb_array_elements(v_given) AS e
      GROUP BY 1
      ORDER BY 1
    ) AS g;

    PERFORM cartlify.log_return_step (
      v_return_id,
      'return.units_added',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array(
            'items',
            (
              SELECT jsonb_agg(
                jsonb_build_object(
                  'orderItemId', e.value -> 'orderItemId',
                  'quantity', e.value -> 'quantity',
                  'fromReturnId', e.value -> 'returnId'
                )
                ORDER BY (e.value ->> 'itemId')::integer
              )
              FROM jsonb_array_elements(v_given) AS e
            )
          )
        )
      )
    );
  END IF;

  -- the goods on the shelf come back at once: every unit of a cancel by the shop or by the system
  -- (one of a paid order the carrier took a part of names only units on the shelf, checked above);
  -- of a statement of an admin, whatever its basis and reason, or of the buyer (from the account, or
  -- from the form with the code of the order), the units of a paid order that was not sent or of a
  -- pickup not collected, and for the buyer also the units still on the shelf of a paid order the
  -- carrier took a part of, the ones on their way expected (return_shelf_results). A form has no
  -- actor, so the buyer of the order stands for the author of the results; the money goes back
  -- after the commit
  IF p_reason IN ('shop_cancel', 'dispute_lost', 'provider_refund') THEN
    SELECT jsonb_agg(
      jsonb_build_object('itemId', i.id, 'quantity', i.quantity, 'goods', 'to_stock') ORDER BY i.id
    )
    INTO v_results
    FROM cartlify.return_items AS i
    WHERE i."returnId" = v_return_id;
  ELSIF p_source IN ('account', 'form_code', 'admin') THEN
    v_results := cartlify.return_shelf_results (v_return_id, v_status, p_source <> 'admin');
  -- the refusal of a pickup nobody collected, the system's (decision 14 of the check of the logic)
  ELSIF p_source = 'system' AND p_reason = 'refused' AND v_on_shelf THEN
    v_results := cartlify.return_shelf_results (v_return_id, v_status, false);
  END IF;

  IF v_results IS NOT NULL THEN
    PERFORM cartlify.apply_return_results (v_return_id, v_results, COALESCE(v_actor, v_owner), true);
  END IF;

  -- the units given up may let money already with the buyer pay a row that waited
  IF v_given <> '[]'::jsonb THEN
    PERFORM cartlify.return_settle_paid_rows (p_order_id, '{}'::jsonb);
  END IF;

  -- the parcels not taken that hold its items are not sent (a form without the code waits for the
  -- check of an admin)
  IF p_source <> 'form_manual' THEN
    PERFORM cartlify.void_statement_parcels (v_return_id);
  END IF;

  PERFORM cartlify.refresh_return_state (p_order_id, ARRAY[v_return_id]);

  RETURN v_return_id;
END;
$$;

-- Takes units of an item from the open statements of the form without the code of an order, for a
-- statement of the buyer from the account or with the code: the oldest rows first, each unit as not
-- arrived with its money refused and the code stated_again (a row that gives up a part of its units
-- is split, apply_return_results). Returns what they gave up, a list of { returnId, itemId,
-- orderItemId, quantity } (itemId, the row of the form that holds the units now). create_return
-- writes the lines of the journal once the new statement is there, and then closes a form whose
-- every row has its result. Internal step: create_return calls it under the lock of the order; the
-- app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.take_back_manual_units (
  p_order_id integer,
  p_order_item_id integer,
  p_units integer,
  p_actor integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row   record;
  v_left  integer := p_units;
  v_take  integer;
  v_item  integer;
  v_given jsonb := '[]'::jsonb;
BEGIN
  FOR v_row IN
    SELECT i.id, i."returnId", i.quantity
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id
      AND r.source = 'form_manual'
      AND r."closedAt" IS NULL
      AND r."acceptedAt" IS NULL
      AND i."orderItemId" = p_order_item_id
      AND i.goods = 'expected'
      AND i.money = 'not_refunded'
    ORDER BY i.id
  LOOP
    EXIT WHEN v_left <= 0;

    v_take := LEAST(v_left, v_row.quantity);

    PERFORM cartlify.apply_return_results (
      v_row."returnId",
      jsonb_build_array(
        jsonb_build_object('itemId', v_row.id, 'quantity', v_take, 'goods', 'not_arrived')
      ),
      p_actor,
      false
    );

    -- the units just given up carry the reason
    UPDATE cartlify.return_items AS i
    SET "refusedCode" = 'stated_again'
    WHERE i."returnId" = v_row."returnId"
      AND i."orderItemId" = p_order_item_id
      AND i.goods = 'not_arrived'
      AND i.money = 'refused'
      AND i."refusedCode" IS NULL
      AND i."goodsSetAt" = (now() AT TIME ZONE 'UTC')::timestamp(3)
    RETURNING i.id INTO v_item;

    v_given := v_given || jsonb_build_array(
      jsonb_build_object(
        'returnId', v_row."returnId", 'itemId', v_item, 'orderItemId', p_order_item_id, 'quantity', v_take
      )
    );

    v_left := v_left - v_take;
  END LOOP;

  RETURN v_given;
END;
$$;

-- Brings units of a returned item back through the batches they were sold from, in the order of the
-- sale (the allocations of the order for the variant, by id), and writes the lines of the stock log
-- with the row of the statement. to_stock: the units go back into their batches and into the stock
-- (stock.return). written_off and lost: they come back and go out at once, the same batches and the
-- stock as they were, a line for each (stock.return, stock.return_write_off, with the goods as the
-- reason): the cost of the loss is the cost of the batches. RETURN_ALLOCATIONS_MISSING when the
-- order has not taken so many units from batches (an order paid before the batches). Internal step:
-- runs as the owner, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.return_units_to_batches (
  p_order_id integer,
  p_variant_id integer,
  p_quantity integer,
  p_return_item_id integer,
  p_goods cartlify."ReturnGoods"
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  a         record;
  v_left    integer := p_quantity;
  v_take    integer;
  v_cost    numeric;
  v_batches jsonb := '[]'::jsonb;
  v_stock   integer;
BEGIN
  SELECT v.stock
  INTO v_stock
  FROM cartlify.product_variants AS v
  WHERE v.id = p_variant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VARIANT_NOT_FOUND';
  END IF;

  FOR a IN
    SELECT al.id, al."batchId", al.quantity, al.returned
    FROM cartlify.order_batch_allocations AS al
    WHERE al."orderId" = p_order_id AND al."variantId" = p_variant_id
    ORDER BY al.id
    FOR UPDATE
  LOOP
    EXIT WHEN v_left = 0;
    v_take := LEAST(a.quantity - a.returned, v_left);
    CONTINUE WHEN v_take <= 0;

    UPDATE cartlify.order_batch_allocations AS al
    SET returned = al.returned + v_take
    WHERE al.id = a.id;

    -- a unit that goes out at once leaves the batch as it was
    IF p_goods = 'to_stock' THEN
      UPDATE cartlify.product_batches AS b
      SET remaining = b.remaining + v_take
      WHERE b.id = a."batchId";
    END IF;

    SELECT b."unitCost" INTO v_cost FROM cartlify.product_batches AS b WHERE b.id = a."batchId";

    v_batches := v_batches || jsonb_build_object(
      'batchId', a."batchId",
      'quantity', v_take,
      'unitCost', trim_scale(v_cost)::text
    );
    v_left := v_left - v_take;
  END LOOP;

  IF v_left > 0 THEN
    RAISE EXCEPTION 'RETURN_ALLOCATIONS_MISSING';
  END IF;

  IF p_goods = 'to_stock' THEN
    UPDATE cartlify.product_variants AS v
    SET "stock" = v."stock" + p_quantity
    WHERE v.id = p_variant_id
    RETURNING v."stock" INTO v_stock;

    PERFORM cartlify.log_stock_change (
      p_variant_id, 'stock.return', p_quantity, v_stock,
      jsonb_build_array(jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_batches)),
      NULL, NULL, p_order_id, p_return_item_id
    );
  ELSE
    PERFORM cartlify.log_stock_change (
      p_variant_id, 'stock.return', p_quantity, v_stock + p_quantity,
      jsonb_build_array(jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_batches)),
      NULL, NULL, p_order_id, p_return_item_id
    );
    PERFORM cartlify.log_stock_change (
      p_variant_id, 'stock.return_write_off', -p_quantity, v_stock,
      jsonb_build_array(
        jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_batches),
        jsonb_build_object('field', 'reason', 'old', NULL, 'new', p_goods::text)
      ),
      NULL, NULL, p_order_id, p_return_item_id
    );
  END IF;
END;
$$;

-- Sets what became of the goods of the rows of a statement, in the name of the actor given; the
-- callers check who may (receive_return_items for an admin, create_return for the cancels that bring
-- the goods back at once). Internal step: runs as the owner, the app has no execute right (db/01).
-- All the results or none, on an order that is not cancelled (RETURN_ORDER_NOT_RETURNABLE: a cancel
-- puts the units back itself). p_results is a list of { itemId, quantity, goods, notAcceptedReason,
-- paidUnits }: the units of a row that waits for its goods (RETURN_ITEM_NOT_EXPECTED) get one of
-- to_stock, written_off, lost (the parcel confirmed first: receive_return_items asks for it),
-- not_accepted (with the reason, RETURN_NOT_ACCEPTED_REASON_REQUIRED) or not_arrived. A result for
-- fewer units than the row holds splits it: the units with the result are a row of their own, which
-- names the row it was split off ("splitFromId"), the rest waits on, so one unit may come late or be
-- refused alone; the money of each row is the price of its units, and units whose money was settled
-- ahead of the goods keep that state in both rows. The units that come back move the stock
-- (return_units_to_batches); the units that are not accepted or never came have their money refused
-- with the goods, which only a row with no money settled takes (RETURN_ITEM_MONEY_SETTLED); goods paid
-- ahead that never came are not arrived with their money back. A row paid in part (the payment held
-- only some of it, return_row_paid) takes the result of all its units at once and is not refused until
-- the rest is paid (RETURN_ITEM_MONEY_SETTLED).
-- The units money already with the buyer was given for (a decision on a refund made by hand or on what
-- a bank took: a unit bought back, or a part of its price off; money_item_units_left): the admin says
-- how many of the units that came back (to_stock, written_off, lost) are such units (paidUnits, at
-- most the units of the result and, all the results together, the units left: RETURN_PAID_UNITS_INVALID;
-- none for a unit not accepted or not arrived), required while units of the item may still come in
-- another statement (RETURN_PAID_UNITS_REQUIRED). When no other unit of the item is left to come (every
-- unit of it is in a statement), there is no choice: the units that came back are marked by themselves,
-- as many as are left, and the units the money pays are not refused (RETURN_ITEM_MONEY_SETTLED). The
-- marks pay the rows (return_row_shares); a row the shop had paid another way already gives what the
-- marks have no room for to a loss of the shop (record_return_paid_units), and a row they pay all of
-- is refunded at once (return_settle_paid_rows). The results are shaped first, then worked in the
-- order of the variants of the rows, so two admins that take in the same variants in another order do
-- not lock them crosswise. A step of its own (p_step) writes its line of the journal
-- (return.receive: the result of each row, the units only of goods that moved no stock), pays the
-- rows its marks pay and closes the statement when every row has its result (refresh_return_state);
-- a part of another step leaves all of that to it (take_back_manual_units).
CREATE OR REPLACE FUNCTION cartlify.apply_return_results (
  p_return_id integer,
  p_results jsonb,
  p_actor integer,
  p_step boolean
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor    integer := p_actor;
  v_now      timestamp := now() AT TIME ZONE 'UTC';
  v_order_id integer;
  v_status   cartlify."OrderStatus";
  v_result   jsonb;
  v_row      record;
  v_goods    cartlify."ReturnGoods";
  v_reason   cartlify."ReturnNotAcceptedReason";
  v_quantity integer;
  v_target   integer;
  v_part     numeric;
  v_refused  boolean;
  v_item     record;
  v_marks    jsonb := '{}'::jsonb;
  v_n        integer;
  v_paid     integer;
  v_auto     integer;
  v_given_marks boolean;
  v_marked   integer[] := ARRAY[]::integer[];
  v_said     jsonb := '[]'::jsonb;
  -- the actor is an admin without the right of the money (or of an account deleted): the money of
  -- the goods put back on the shelf waits for root or an admin with the right, whatever the right
  -- of the account becomes later (CLAUDE.md, the right of the money, 3)
  v_hold     boolean := EXISTS (
    SELECT 1 FROM cartlify.users AS u
    WHERE u.id = p_actor AND u.role = 'ADMIN' AND NOT (u."canManageMoney" AND u."deletedAt" IS NULL)
  );
BEGIN
  v_order_id := cartlify.lock_return_order (p_return_id);
  SELECT o.status INTO v_status FROM cartlify.orders AS o WHERE o.id = v_order_id;
  IF v_status = 'cancelled' THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;
  IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' OR jsonb_array_length(p_results) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;
  -- the shape of every result, before anything is read of a row
  FOR v_result IN SELECT e.value FROM jsonb_array_elements(p_results) AS e LOOP
    IF jsonb_typeof(v_result) <> 'object'
       OR jsonb_typeof(v_result -> 'itemId') IS DISTINCT FROM 'number'
       OR (v_result ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
       OR (v_result ->> 'itemId')::bigint > 2147483647 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
    END IF;
    IF jsonb_typeof(v_result -> 'quantity') IS DISTINCT FROM 'number'
       OR (v_result ->> 'quantity') !~ '^[1-9][0-9]{0,8}$' THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_INVALID';
    END IF;
    IF (v_result ->> 'goods') IS NULL
       OR (v_result ->> 'goods') NOT IN ('to_stock', 'written_off', 'not_accepted', 'lost', 'not_arrived') THEN
      RAISE EXCEPTION 'RETURN_GOODS_INVALID';
    END IF;
    IF (v_result ->> 'goods') = 'not_accepted' THEN
      IF (v_result ->> 'notAcceptedReason') IS NULL
         OR (v_result ->> 'notAcceptedReason') NOT IN ('unsealed', 'mixed', 'used', 'damaged', 'other') THEN
        RAISE EXCEPTION 'RETURN_NOT_ACCEPTED_REASON_REQUIRED';
      END IF;
    ELSIF (v_result ->> 'notAcceptedReason') IS NOT NULL THEN
      RAISE EXCEPTION 'RETURN_GOODS_INVALID';
    END IF;
    IF v_result ? 'paidUnits' AND (
      jsonb_typeof(v_result -> 'paidUnits') IS DISTINCT FROM 'number'
      OR (v_result ->> 'paidUnits') !~ '^[0-9]{1,9}$'
      OR (v_result ->> 'paidUnits')::integer > (v_result ->> 'quantity')::integer
      OR ((v_result ->> 'goods') IN ('not_accepted', 'not_arrived') AND (v_result ->> 'paidUnits')::integer > 0)
    ) THEN
      RAISE EXCEPTION 'RETURN_PAID_UNITS_INVALID';
    END IF;
  END LOOP;
  -- the units money already with the buyer pays, by the item of the rows: the units left, whether
  -- another unit of the item may still come (a choice), and the marks of each result (given, or by
  -- themselves when there is no choice: as many as are left, on the units that came back in order)
  FOR v_item IN
    SELECT
      i."orderItemId" AS item_id,
      cartlify.money_item_units_left (v_order_id, i."orderItemId") AS units_left,
      -- a choice: a unit of the item may still come in another statement, or waits in another row
      oi.quantity > cartlify.item_units_stated (i."orderItemId")
      OR (
        SELECT COALESCE(SUM(x.quantity), 0)
        FROM cartlify.return_items AS x
        WHERE x."orderItemId" = i."orderItemId" AND x.money <> 'refused' AND x.goods = 'expected'
      ) > SUM((e.value ->> 'quantity')::integer) AS more_to_come
    FROM jsonb_array_elements(p_results) AS e (value)
    JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
    JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
    GROUP BY i."orderItemId", oi.quantity
  LOOP
    IF v_item.units_left <= 0 THEN
      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(p_results) AS e (value)
        JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
        WHERE i."orderItemId" = v_item.item_id AND COALESCE((e.value ->> 'paidUnits')::integer, 0) > 0
      ) THEN
        RAISE EXCEPTION 'RETURN_PAID_UNITS_INVALID';
      END IF;
      CONTINUE;
    END IF;
    v_paid := 0;
    v_auto := v_item.units_left;
    v_given_marks := false;
    v_n := 0;
    FOR v_result IN
      SELECT e.value
      FROM jsonb_array_elements(p_results) WITH ORDINALITY AS e (value, n)
      JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
      WHERE i."orderItemId" = v_item.item_id
      ORDER BY e.n
    LOOP
      v_n := v_n + 1;
      IF (v_result ->> 'goods') IN ('to_stock', 'written_off', 'lost') THEN
        IF v_item.more_to_come THEN
          IF NOT v_result ? 'paidUnits' THEN
            RAISE EXCEPTION 'RETURN_PAID_UNITS_REQUIRED';
          END IF;
          v_paid := v_paid + (v_result ->> 'paidUnits')::integer;
          v_marks := v_marks || jsonb_build_object(v_item.item_id::text || ':' || v_n::text, (v_result ->> 'paidUnits')::integer);
        ELSIF v_result ? 'paidUnits' THEN
          -- no choice, the marks given: they must come to what is to be marked (below)
          v_given_marks := true;
          v_paid := v_paid + (v_result ->> 'paidUnits')::integer;
          v_marks := v_marks || jsonb_build_object(v_item.item_id::text || ':' || v_n::text, (v_result ->> 'paidUnits')::integer);
        ELSE
          v_marks := v_marks || jsonb_build_object(
            v_item.item_id::text || ':' || v_n::text,
            LEAST(v_auto, (v_result ->> 'quantity')::integer)
          );
          v_paid := v_paid + LEAST(v_auto, (v_result ->> 'quantity')::integer);
          v_auto := v_auto - LEAST(v_auto, (v_result ->> 'quantity')::integer);
        END IF;
      END IF;
    END LOOP;
    IF v_paid > v_item.units_left THEN
      RAISE EXCEPTION 'RETURN_PAID_UNITS_INVALID';
    END IF;
    -- no other unit can come: the marks given are all the units left, or all the units that came
    IF NOT v_item.more_to_come AND v_given_marks AND v_paid <> LEAST(v_item.units_left, (
      SELECT COALESCE(SUM((e.value ->> 'quantity')::integer), 0)
      FROM jsonb_array_elements(p_results) AS e (value)
      JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
      WHERE i."orderItemId" = v_item.item_id AND (e.value ->> 'goods') IN ('to_stock', 'written_off', 'lost')
    )) THEN
      RAISE EXCEPTION 'RETURN_PAID_UNITS_INVALID';
    END IF;
    -- no other unit can bring them: the units the money pays are among the ones that came back,
    -- never refused nor missing
    IF NOT v_item.more_to_come AND v_paid < v_item.units_left AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_results) AS e (value)
      JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
      WHERE i."orderItemId" = v_item.item_id AND (e.value ->> 'goods') IN ('not_accepted', 'not_arrived')
    ) THEN
      RAISE EXCEPTION 'RETURN_ITEM_MONEY_SETTLED';
    END IF;
  END LOOP;
  -- the results in the order of the variants of their rows (a row that is not there last: it is
  -- refused when its turn comes), the results of one row in the order they were given
  FOR v_result IN
    SELECT e.value || jsonb_build_object('n', (
      SELECT count(*)
      FROM jsonb_array_elements(p_results) WITH ORDINALITY AS y (value, m)
      JOIN cartlify.return_items AS j ON j.id = (y.value ->> 'itemId')::integer AND j."returnId" = p_return_id
      WHERE j."orderItemId" = i."orderItemId" AND y.m <= e.n
    ))
    FROM jsonb_array_elements(p_results) WITH ORDINALITY AS e (value, n)
    LEFT JOIN cartlify.return_items AS i
      ON i.id = (e.value ->> 'itemId')::integer AND i."returnId" = p_return_id
    LEFT JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
    ORDER BY oi."variantId" NULLS LAST, i.id NULLS LAST, e.n
  LOOP
    v_goods := (v_result ->> 'goods')::cartlify."ReturnGoods";
    v_reason := (v_result ->> 'notAcceptedReason')::cartlify."ReturnNotAcceptedReason";
    v_quantity := (v_result ->> 'quantity')::integer;
    SELECT i.*, oi."unitPrice" AS "unitPrice", oi."variantId" AS "variantId"
    INTO v_row
    FROM cartlify.return_items AS i
    JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
    WHERE i.id = (v_result ->> 'itemId')::integer AND i."returnId" = p_return_id
    FOR UPDATE OF i;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
    END IF;
    IF v_row.goods <> 'expected' THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_EXPECTED';
    END IF;
    IF v_quantity > v_row.quantity THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_EXCEEDED';
    END IF;
    -- money already on its way or back is not refused with the goods (a transfer that failed sent
    -- nothing); goods paid ahead that never came are not arrived with their money back (the shop
    -- gets it back outside the app)
    IF v_goods IN ('not_accepted', 'not_arrived') AND v_row.money NOT IN ('not_refunded', 'failed')
       AND NOT (v_goods = 'not_arrived' AND v_row.money = 'refunded') THEN
      RAISE EXCEPTION 'RETURN_ITEM_MONEY_SETTLED';
    END IF;
    -- a row paid in part (the payment held only some of it, the rest goes outside the app) stays
    -- whole until the rest is paid: the result of all its units at once, and its goods not refused
    IF v_row.money IN ('not_refunded', 'failed', 'pending')
       AND cartlify.return_row_paid (v_row.id) > 0
       AND cartlify.return_row_paid (v_row.id) < v_row.amount
       AND (v_goods IN ('not_accepted', 'not_arrived') OR v_quantity < v_row.quantity) THEN
      RAISE EXCEPTION 'RETURN_ITEM_MONEY_SETTLED';
    END IF;
    v_paid := COALESCE((v_marks ->> (v_row."orderItemId"::text || ':' || (v_result ->> 'n')))::integer, 0);
    v_refused := v_goods IN ('not_accepted', 'not_arrived') AND v_row.money IN ('not_refunded', 'failed');
    IF v_quantity < v_row.quantity THEN
      -- the units with the result are a row of their own, which names the row it came of (the lines
      -- of the money journal name that one), the rest of the row waits on; the money of the row goes
      -- by the units. Units refused with their goods carry none of the money
      v_part := round(v_row.amount * v_quantity / v_row.quantity, cartlify.money_digits());
      UPDATE cartlify.return_items AS i
      SET quantity = i.quantity - v_quantity,
          amount = i.amount - v_part,
          "paidUnits" = LEAST(i."paidUnits", i.quantity - v_quantity)
      WHERE i.id = v_row.id;
      INSERT INTO cartlify.return_items (
        "returnId", "orderItemId", quantity, goods, "notAcceptedReason", money, amount, "amountNote",
        "paidUnits", "splitFromId", "goodsSetAt", "goodsSetById", "moneyAwaitsManager", "createdAt",
        "updatedAt"
      )
      VALUES (
        p_return_id, v_row."orderItemId", v_quantity, v_goods, v_reason,
        CASE WHEN v_refused THEN 'refused'::cartlify."ReturnMoney" ELSE v_row.money END,
        v_part, v_row."amountNote", v_paid, v_row.id,
        v_now, v_actor,
        v_hold AND v_goods = 'to_stock' AND v_row.money IN ('not_refunded', 'failed'),
        v_row."createdAt", v_now
      )
      RETURNING id INTO v_target;
    ELSE
      UPDATE cartlify.return_items AS i
      SET goods = v_goods,
          "notAcceptedReason" = v_reason,
          money = CASE WHEN v_refused THEN 'refused' ELSE i.money END,
          "paidUnits" = v_paid,
          "goodsSetAt" = v_now,
          "goodsSetById" = v_actor,
          "moneyAwaitsManager" = v_hold AND v_goods = 'to_stock' AND i.money IN ('not_refunded', 'failed')
      WHERE i.id = v_row.id;
      v_target := v_row.id;
    END IF;
    IF v_paid > 0 THEN
      v_marked := v_marked || v_target;
    END IF;
    IF v_goods IN ('to_stock', 'written_off', 'lost') THEN
      PERFORM cartlify.return_units_to_batches (v_order_id, v_row."variantId", v_quantity, v_target, v_goods);
    END IF;
    -- the units that moved are in the stock journal, on the lines that name the row
    v_said := v_said || jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'itemId', v_target,
          'goods', v_goods,
          'quantity', CASE WHEN v_goods IN ('not_accepted', 'not_arrived') THEN v_quantity END,
          'notAcceptedReason', v_reason,
          'paidUnits', NULLIF(v_paid, 0)
        )
      )
    );
  END LOOP;
  -- the marks pay the rows: what a row paid another way already has no room for is a loss, a row
  -- they pay all of is refunded
  FOR v_n IN SELECT unnest(v_marked) LOOP
    PERFORM cartlify.record_return_paid_units (v_n);
  END LOOP;

  IF p_step THEN
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.receive',
      cartlify.return_step_meta (jsonb_build_array(jsonb_build_array('results', v_said)))
    );
    PERFORM cartlify.return_settle_paid_rows (v_order_id, '{}'::jsonb);
    PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);
  END IF;
END;
$$;

-- Refuses a statement of the form without the code that no admin accepted yet
-- (RETURN_NOT_ACCEPTED): its goods and its money wait for the check. Internal step: runs as the
-- owner, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.assert_return_accepted (p_return_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM cartlify.returns AS r
    WHERE r.id = p_return_id AND r.source = 'form_manual' AND r."acceptedAt" IS NULL
  ) THEN
    RAISE EXCEPTION 'RETURN_NOT_ACCEPTED';
  END IF;
END;
$$;

-- An admin or root accepts a statement of the form without the code as the buyer's, once
-- (RETURN_ALREADY_ACCEPTED), while it is open (RETURN_ALREADY_CLOSED): only then its goods and its
-- money are handled, it leaves the check of the admins, a statement of the buyer no longer takes
-- its units over, and the form may take another statement without the code for the units left.
-- Now a statement of the buyer, its goods still on the shelf come back at once in the name of the
-- admin, as for a statement from the account (return_shelf_results: a paid order not sent, a pickup
-- not collected, the units on the shelf of a paid order the carrier took a part of); its money goes
-- back after the commit. RETURN_NOT_MANUAL for a statement of another source, RETURN_FORBIDDEN for
-- anyone else, RETURN_NOT_FOUND for a statement that is not there.
CREATE OR REPLACE FUNCTION cartlify.accept_return (p_return_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor   integer := cartlify.current_actor_id();
  v_row     record;
  v_order   integer;
  v_results jsonb;
BEGIN
  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the same order of locks as the other functions of the statements
  v_order := cartlify.lock_return_order (p_return_id);

  SELECT r.source, r."acceptedAt", r."closedAt"
  INTO v_row
  FROM cartlify.returns AS r
  WHERE r.id = p_return_id;

  IF v_row.source <> 'form_manual' THEN
    RAISE EXCEPTION 'RETURN_NOT_MANUAL';
  END IF;

  IF v_row."closedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_ALREADY_CLOSED';
  END IF;

  IF v_row."acceptedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_ALREADY_ACCEPTED';
  END IF;

  UPDATE cartlify.returns AS r
  SET "acceptedAt" = (now() AT TIME ZONE 'UTC')::timestamp(3),
      "acceptedById" = v_actor
  WHERE r.id = p_return_id;

  PERFORM cartlify.log_return_step (p_return_id, 'return.accept', '[]'::jsonb);

  -- now the statement of the buyer: the goods still on the shelf come back at once (a cancelled
  -- order has none), and the parcels not taken that hold its items are not sent
  v_results := cartlify.return_shelf_results (
    p_return_id, (SELECT o.status FROM cartlify.orders AS o WHERE o.id = v_order), true
  );
  IF v_results IS NOT NULL THEN
    PERFORM cartlify.apply_return_results (p_return_id, v_results, v_actor, true);
  END IF;

  PERFORM cartlify.void_statement_parcels (p_return_id);
END;
$$;

-- An admin or root took a pickup back from ready to paid (the step of its status, in the same
-- transaction; an order sent by parcels never goes back to paid): the goods are on the shelf again, so the units the open
-- statements of the order wait for come back at once in the name of the admin (return_shelf_results,
-- apply_return_results: a line return.receive of each statement), the parcels only made that hold
-- their items wait for their void, and their money goes back after the commit, as for a statement of
-- an order not sent. A statement of the form without the code no admin accepted yet waits for the
-- check (accept_return brings its goods back then). Nothing for an order that is not paid or whose
-- goods are not on the shelf. Returns the statements whose goods came back, by id. RETURN_FORBIDDEN
-- for anyone but an admin or root with an account.
CREATE OR REPLACE FUNCTION cartlify.return_goods_back_on_step_back (p_order_id integer) RETURNS integer[] LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor   integer := cartlify.current_actor_id();
  v_status  cartlify."OrderStatus";
  v_return  record;
  v_results jsonb;
  v_ids     integer[] := ARRAY[]::integer[];
BEGIN
  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the same order of locks as the other functions of the statements (lock_return_order)
  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = p_order_id FOR UPDATE;
  PERFORM 1 FROM cartlify.returns AS r WHERE r."orderId" = p_order_id ORDER BY r.id FOR UPDATE;

  FOR v_return IN
    SELECT r.id
    FROM cartlify.returns AS r
    WHERE r."orderId" = p_order_id
      AND r."closedAt" IS NULL
      AND (r.source <> 'form_manual' OR r."acceptedAt" IS NOT NULL)
    ORDER BY r.id
  LOOP
    -- the last of them may cancel the order (every unit back): read it again each time
    SELECT o.status INTO v_status FROM cartlify.orders AS o WHERE o.id = p_order_id;
    EXIT WHEN v_status IS DISTINCT FROM 'paid';

    v_results := cartlify.return_shelf_results (v_return.id, v_status, false);
    CONTINUE WHEN v_results IS NULL;

    PERFORM cartlify.apply_return_results (v_return.id, v_results, v_actor, true);
    PERFORM cartlify.void_statement_parcels (v_return.id);
    v_ids := v_ids || v_return.id;
  END LOOP;

  RETURN v_ids;
END;
$$;

-- Sets what became of the goods of the rows of a statement; admin or root only (RETURN_FORBIDDEN),
-- a statement of the form without the code once accepted (RETURN_NOT_ACCEPTED); the work is
-- apply_return_results. Goods that came (to_stock, written_off, not_accepted) or were lost on the
-- way have a result only with the parcel to the shop confirmed: one not confirmed yet (or none,
-- the buyer told of no parcel) is confirmed in the same step by p_parcel (an object: buyerPaid,
-- cost, and for a parcel written now carrier, trackingNumber, trackingUrl; confirm_return_parcel);
-- without it RETURN_PARCEL_REQUIRED. Goods that did not arrive need no parcel.
CREATE OR REPLACE FUNCTION cartlify.receive_return_items (
  p_return_id integer,
  p_results jsonb,
  p_parcel jsonb DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor integer := cartlify.current_actor_id();
  v_order integer;
BEGIN
  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  PERFORM cartlify.assert_return_accepted (p_return_id);

  v_order := cartlify.lock_return_order (p_return_id);

  -- a cancel put the units of a cancelled order back itself (apply_return_results says so too):
  -- before the parcel is looked at
  IF (SELECT o.status FROM cartlify.orders AS o WHERE o.id = v_order) = 'cancelled' THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;

  IF jsonb_typeof(p_results) = 'array'
     AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_results) AS e WHERE e.value ->> 'goods' <> 'not_arrived'
     )
     AND NOT EXISTS (
       SELECT 1 FROM cartlify.order_shipments AS sh
       WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop' AND sh."confirmedAt" IS NOT NULL
     ) THEN
    IF p_parcel IS NULL OR jsonb_typeof(p_parcel) <> 'object' THEN
      RAISE EXCEPTION 'RETURN_PARCEL_REQUIRED';
    END IF;

    PERFORM cartlify.confirm_return_parcel (
      p_return_id,
      v_actor,
      (p_parcel ->> 'buyerPaid')::numeric,
      (p_parcel ->> 'cost')::numeric,
      p_parcel ->> 'carrier',
      p_parcel ->> 'trackingNumber',
      p_parcel ->> 'trackingUrl'
    );
  END IF;

  PERFORM cartlify.apply_return_results (p_return_id, p_results, v_actor, true);
END;
$$;

-- Takes back a result of the goods of a row of a statement set by mistake (a foreign thing taken to
-- the shelf, goods refused that were fine), for root only (RETURN_FORBIDDEN): the row waits for its
-- goods again. Only while nothing followed the result: the statement is open, or closed by this very
-- result (the last row refused, in the step that closed it: the statement opens again, return.reopen,
-- as after a refund the bank sent back), never one closed another way (RETURN_ALREADY_CLOSED), on an
-- order not cancelled (RETURN_ORDER_NOT_RETURNABLE), the result is to_stock, not_accepted or
-- not_arrived (RETURN_RESULT_FINAL: goods written off or lost went out of the stock for good, goods
-- not accepted already on their way back to the buyer, a row closed with a code), no money of the row
-- moved and no money already with the buyer pays it (RETURN_ITEM_MONEY_SETTLED); a row that waits
-- has no result to take back (RETURN_RESULT_NOT_SET). Goods taken to the shelf leave it through the
-- batches they came into, as the line stock.return of the row says, a line stock.return_undo of the
-- stock journal with the row (RETURN_STOCK_MOVED when the units are no longer there to take: sold or
-- written off since, or reserved by an order that waits for its payment). Money refused with the goods is owed again. A line of the journal of the
-- statements (return.result_undo) says what the result was; the state of the statements is refreshed.
CREATE OR REPLACE FUNCTION cartlify.undo_return_result (p_item_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_return   integer;
  v_order    integer;
  v_row      record;
  v_line     record;
  e          jsonb;
  v_take     integer;
  v_left     integer;
  a          record;
  v_stock    integer;
  v_closed   timestamp;
  v_code     text;
BEGIN
  IF NOT cartlify.is_root () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  SELECT i."returnId" INTO v_return FROM cartlify.return_items AS i WHERE i.id = p_item_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
  END IF;

  v_order := cartlify.lock_return_order (v_return);

  IF (SELECT o.status FROM cartlify.orders AS o WHERE o.id = v_order) = 'cancelled' THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;
  SELECT r."closedAt", r."closeCode"::text INTO v_closed, v_code
  FROM cartlify.returns AS r WHERE r.id = v_return;

  SELECT i.*, oi."variantId" AS "variantId"
  INTO v_row
  FROM cartlify.return_items AS i
  JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
  WHERE i.id = p_item_id
  FOR UPDATE OF i;

  IF v_row.goods = 'expected' THEN
    RAISE EXCEPTION 'RETURN_RESULT_NOT_SET';
  END IF;
  -- a closed statement: only the result that closed it (set in the step that closed it, no code)
  IF v_closed IS NOT NULL
     AND (v_code IS NOT NULL OR v_row."goodsSetAt" IS DISTINCT FROM v_closed) THEN
    RAISE EXCEPTION 'RETURN_ALREADY_CLOSED';
  END IF;
  IF v_row.goods NOT IN ('to_stock', 'not_accepted', 'not_arrived')
     OR v_row."backShipmentId" IS NOT NULL
     OR v_row."refusedCode" IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_RESULT_FINAL';
  END IF;
  IF v_row.money NOT IN ('not_refunded', 'refused')
     OR v_row."paidUnits" > 0
     OR cartlify.return_row_paid (p_item_id) <> 0 THEN
    RAISE EXCEPTION 'RETURN_ITEM_MONEY_SETTLED';
  END IF;

  IF v_row.goods = 'to_stock' THEN
    -- the units free to leave the shelf: the ones an order that waits for its payment reserved stay
    SELECT v.stock - v."reservedStock" INTO v_stock
    FROM cartlify.product_variants AS v WHERE v.id = v_row."variantId" FOR UPDATE;

    -- the batches the units came into: the line stock.return of the row (one, a result is set once)
    SELECT l.id, c -> 'new' AS batches
    INTO v_line
    FROM cartlify.stock_log AS l
    CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS c
    WHERE l."returnItemId" = p_item_id AND l.event = 'stock.return' AND c ->> 'field' = 'batches'
    ORDER BY l.id DESC
    LIMIT 1;

    IF v_line.id IS NULL OR v_stock < v_row.quantity THEN
      RAISE EXCEPTION 'RETURN_STOCK_MOVED';
    END IF;

    FOR e IN SELECT x.value FROM jsonb_array_elements(v_line.batches) AS x LOOP
      v_take := (e ->> 'quantity')::integer;

      UPDATE cartlify.product_batches AS b
      SET remaining = b.remaining - v_take
      WHERE b.id = (e ->> 'batchId')::integer AND b.remaining >= v_take;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'RETURN_STOCK_MOVED';
      END IF;

      -- the allocations of the order on the batch take the units back, the latest first
      v_left := v_take;
      FOR a IN
        SELECT al.id, al.returned
        FROM cartlify.order_batch_allocations AS al
        WHERE al."orderId" = v_order AND al."variantId" = v_row."variantId"
          AND al."batchId" = (e ->> 'batchId')::integer AND al.returned > 0
        ORDER BY al.id DESC
        FOR UPDATE
      LOOP
        EXIT WHEN v_left = 0;
        UPDATE cartlify.order_batch_allocations AS al
        SET returned = al.returned - LEAST(a.returned, v_left)
        WHERE al.id = a.id;
        v_left := v_left - LEAST(a.returned, v_left);
      END LOOP;
    END LOOP;

    UPDATE cartlify.product_variants AS v
    SET "stock" = v."stock" - v_row.quantity
    WHERE v.id = v_row."variantId"
    RETURNING v."stock" INTO v_stock;

    PERFORM cartlify.log_stock_change (
      v_row."variantId", 'stock.return_undo', -v_row.quantity, v_stock,
      jsonb_build_array(jsonb_build_object('field', 'batches', 'old', NULL, 'new', v_line.batches)),
      NULL, NULL, v_order, p_item_id
    );
  END IF;

  UPDATE cartlify.return_items AS i
  SET goods = 'expected',
      "notAcceptedReason" = NULL,
      money = 'not_refunded',
      "goodsSetAt" = NULL,
      "goodsSetById" = NULL,
      "moneyAwaitsManager" = false
  WHERE i.id = p_item_id;

  -- the statement this result closed opens again: its row waits for its goods
  IF v_closed IS NOT NULL THEN
    UPDATE cartlify.returns AS r
    SET "closedAt" = NULL, "closedById" = NULL
    WHERE r.id = v_return;
    PERFORM cartlify.log_return_step (v_return, 'return.reopen', '[]'::jsonb);
  END IF;

  PERFORM cartlify.log_return_step (
    v_return,
    'return.result_undo',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('itemId', p_item_id),
        jsonb_build_array('goods', v_row.goods, 'expected'),
        jsonb_build_array('notAcceptedReason', v_row."notAcceptedReason"),
        jsonb_build_array('quantity', v_row.quantity)
      )
    )
  );
  PERFORM cartlify.refresh_return_state (v_order, ARRAY[v_return]);
END;
$$;

-- Whether the shop pays the way back of a statement: a statement outside the withdrawal, or a
-- withdrawal whose contract says the shop pays (an order without a contract told the buyer nothing,
-- so the shop pays). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_shop_pays_way_back (p_return_id integer) RETURNS boolean LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT r.basis <> 'withdrawal' OR o."returnShippingPaidBy" IS DISTINCT FROM 'buyer'
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id
$$;

-- What the shop still owes the buyer for the way back of a statement: the sum of the receipt on the
-- parcel to the shop it confirmed (buyerPaid), when the shop pays the way back and did not pay the
-- carrier, less what the parts way_back of the money journal gave back (a transfer on its way or
-- sent, money outside the app; a failure gives its part back; money the buyer gave back of it does
-- not count: it went). Never below 0. None for a statement
-- whose goods were all refused (not accepted, not arrived, closed without money): the shop pays no
-- way back of goods it refused, whoever the contract says pays it (a clause of the contract). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_way_back_owed (p_return_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT CASE
    WHEN NOT cartlify.return_shop_pays_way_back (p_return_id) THEN 0
    WHEN NOT EXISTS (
      SELECT 1 FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id AND i.money <> 'refused'
    ) THEN 0
    ELSE GREATEST(
      0,
      COALESCE(
        (
          SELECT sh."buyerPaid"
          FROM cartlify.order_shipments AS sh
          WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop' AND sh."confirmedAt" IS NOT NULL
        ),
        0
      )
      - COALESCE(
        (
          SELECT -SUM(l.amount)
          FROM cartlify.money_log AS l
          WHERE l."returnId" = p_return_id AND l.purpose = 'return' AND l.part = 'way_back'
            -- money the buyer gave back of it (and its corrections) does not make it owed again
            AND NOT (l.event = 'money.received' OR (l.event = 'money.correction' AND l.method IS NOT NULL))
        ),
        0
      )
    )
  END
$$;

-- Confirms the parcel the goods of a statement go back to the shop in, for an admin or root (the
-- caller checked the actor and locked the order): the one the buyer told of, the one the shop
-- recorded, or a parcel written now (the admin confirms from a letter or from the goods in hand:
-- the carrier, the number and the link when known, recorded by the admin). Once
-- (RETURN_PROOF_ALREADY_CONFIRMED), while goods of the statement are on their way to the shop
-- (RETURN_NOTHING_WAITING: goods that never left it have no parcel). Who paid the carrier is said
-- with it: p_cost, the shop paid it
-- (0 or more, a line of the money journal on the parcel, set_return_shipment_cost), or p_buyer_paid,
-- the buyer did, as the receipt says (0 when the buyer gave none); not both (RETURN_PARCEL_SUM_INVALID,
-- as for a sum below 0 or with more than two decimals). When the shop pays the way back and did not
-- pay the carrier, the sum of the buyer is required (RETURN_PARCEL_SUM_REQUIRED): the money given
-- back for the way back is never more than it. A parcel the shop paid keeps no sum of the buyer.
-- One line of the journal of the statements (return.proof_confirm) says it all: the parcel, what the
-- buyer paid, the line of the money journal of a cost given with it. Returns the id of the parcel.
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.confirm_return_parcel (
  p_return_id integer,
  p_actor integer,
  p_buyer_paid numeric,
  p_cost numeric,
  p_carrier text,
  p_number text,
  p_url text
) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_parcel   integer;
  v_proof    timestamp;
  v_shop     boolean;
  v_buyer    numeric;
  v_cost     jsonb;
  v_now      timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  SELECT r."orderId" INTO v_order_id FROM cartlify.returns AS r WHERE r.id = p_return_id;

  SELECT sh.id, sh."confirmedAt" INTO v_parcel, v_proof
  FROM cartlify.order_shipments AS sh
  WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop'
  FOR UPDATE;

  IF v_proof IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_PROOF_ALREADY_CONFIRMED';
  END IF;

  -- the goods of the statement are on their way to the shop: a statement whose goods never left
  -- it (back on the shelf at once) or are all in has no parcel to the shop to write
  IF NOT EXISTS (
    SELECT 1 FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id AND i.goods = 'expected'
  ) THEN
    RAISE EXCEPTION 'RETURN_NOTHING_WAITING';
  END IF;
  IF NOT (p_buyer_paid IS NULL OR (p_buyer_paid >= 0 AND p_buyer_paid <= 99999999.99 AND p_buyer_paid = round(p_buyer_paid, cartlify.money_digits())))
     OR NOT (p_cost IS NULL OR (p_cost >= 0 AND p_cost <= 99999999.99 AND p_cost = round(p_cost, cartlify.money_digits())))
     OR (p_buyer_paid IS NOT NULL AND p_cost IS NOT NULL) THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_INVALID';
  END IF;

  IF v_parcel IS NULL THEN
    INSERT INTO cartlify.order_shipments (
      "orderId", "returnId", direction, carrier, "trackingNumber", "trackingUrl", "shippedAt",
      "recordedById"
    )
    VALUES (
      v_order_id, p_return_id, 'to_shop', NULLIF(btrim(p_carrier), ''), NULLIF(btrim(p_number), ''),
      NULLIF(btrim(p_url), ''), v_now, p_actor
    )
    RETURNING id INTO v_parcel;
  END IF;

  IF p_cost IS NOT NULL THEN
    v_cost := cartlify.write_return_parcel_cost (v_parcel, p_cost);
  END IF;

  -- the shop paid the carrier when the parcel has a cost
  v_shop := cartlify.return_shipment_cost (v_parcel) > 0;

  IF cartlify.return_shop_pays_way_back (p_return_id) AND NOT v_shop AND p_buyer_paid IS NULL THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_REQUIRED';
  END IF;

  UPDATE cartlify.order_shipments AS sh
  SET
    "confirmedAt" = v_now,
    "confirmedById" = p_actor,
    -- the sum of the receipt replaces what the buyer wrote; without a receipt it is 0
    -- (docs/returns.md): the hint of the buyer is no sum the shop confirmed
    "buyerPaid" = CASE WHEN v_shop THEN NULL ELSE COALESCE(p_buyer_paid, 0) END
  WHERE sh.id = v_parcel
  RETURNING sh."buyerPaid" INTO v_buyer;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.proof_confirm',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('shipmentId', v_parcel),
        jsonb_build_array('buyerPaid', v_buyer),
        jsonb_build_array('moneyLogIds', COALESCE(v_cost -> 'moneyLogIds', '[]'::jsonb))
      )
    )
  );

  RETURN v_parcel;
END;
$$;

-- An admin or root confirms the parcel the goods of a statement go back to the shop in (the one the
-- buyer told of with a carrier and a number, or the one the shop sent for them), once
-- (RETURN_PROOF_ALREADY_CONFIRMED), with who paid the carrier (confirm_return_parcel: the cost the
-- shop paid, or the sum the buyer paid from the receipt, required when the shop pays the way back
-- and did not pay the carrier). The admin may confirm it from a letter with the photos too: a
-- statement with no parcel to the shop yet gets one, without a carrier, recorded and confirmed by
-- the admin. The goods lost on the way and the money paid ahead of the goods need it.
-- RETURN_FORBIDDEN for any other actor, RETURN_NOT_FOUND for a statement that is not there.
CREATE OR REPLACE FUNCTION cartlify.confirm_return_proof (
  p_return_id integer,
  p_buyer_paid numeric DEFAULT NULL,
  p_cost numeric DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor integer := cartlify.current_actor_id();
BEGIN
  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  PERFORM cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  PERFORM cartlify.confirm_return_parcel (p_return_id, v_actor, p_buyer_paid, p_cost, NULL, NULL, NULL);
END;
$$;

-- The buyer of a statement of their own account tells how they sent the goods back: the carrier and
-- the number of the parcel, and a link to follow it when there is one. It is the parcel to the shop
-- of the statement (one a statement): written when there is none, corrected while it is not
-- confirmed; the parcel the shop recorded (record_return_shipment: its label, what it cost) is the
-- shop's to change (RETURN_PARCEL_EXISTS). The statement is then in the state "proof given" for the admin, who checks it and
-- confirms it (confirm_return_proof). Only the buyer who made the statement (a statement of another
-- is not found: RETURN_NOT_FOUND; the system writes it for a statement of an account or of a form
-- with the code, once the server checked the code of the order), only while some row waits for its
-- goods (RETURN_NOTHING_WAITING: nothing to send back for a statement whose goods are in already)
-- and the statement is open (RETURN_ALREADY_CLOSED), and not after the admin confirmed the parcel
-- (RETURN_PROOF_ALREADY_CONFIRMED). The carrier and the number are required, the link is https
-- (RETURN_PROOF_INVALID). The buyer may tell what they paid the carrier (p_buyer_paid, 0 or more to
-- the cent, RETURN_PARCEL_SUM_INVALID): a hint for the admin, who sets the sum from the receipt when
-- confirming the parcel. The buyer may name the units the parcel carries (p_items, a list of
-- { itemId, quantity } of rows of the statement whose goods wait: RETURN_ITEM_NOT_FOUND,
-- RETURN_ITEM_NOT_EXPECTED, RETURN_QUANTITY_EXCEEDED); the units that wait and are not named go into
-- a new statement of the order (split_return_rows), sent in a parcel of their own. None named: the
-- parcel carries them all.
CREATE OR REPLACE FUNCTION cartlify.provide_return_proof (
  p_return_id integer,
  p_carrier text,
  p_number text,
  p_url text,
  p_buyer_paid numeric DEFAULT NULL,
  p_items jsonb DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor     integer := cartlify.current_actor_id();
  v_carrier   text := btrim(p_carrier);
  v_number    text := btrim(p_number);
  v_url       text := NULLIF(btrim(p_url), '');
  v_creator   integer;
  v_source    cartlify."ReturnSource";
  v_parcel    integer;
  v_recorder  integer;
  v_confirmed timestamp;
  v_closed    timestamp;
  v_order_id  integer;
  v_now       timestamp := now() AT TIME ZONE 'UTC';
  v_item      jsonb;
  v_rest      jsonb;
  v_exceeded  boolean;
  v_not_waiting boolean;
BEGIN
  IF cartlify.is_system () THEN
    -- the server checked the code of the order: a statement of an account or of a form with a code
    SELECT r.source INTO v_source FROM cartlify.returns AS r WHERE r.id = p_return_id;

    IF NOT FOUND OR v_source NOT IN ('account', 'form_code') THEN
      RAISE EXCEPTION 'RETURN_NOT_FOUND';
    END IF;
  ELSIF cartlify.current_actor_role () IS DISTINCT FROM 'USER' OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  ELSE
    -- a statement that is not the buyer's own is not found, and no lock is taken on its order
    SELECT r."createdById", r.source INTO v_creator, v_source FROM cartlify.returns AS r WHERE r.id = p_return_id;

    IF NOT FOUND OR v_source <> 'account' OR v_creator IS DISTINCT FROM v_actor THEN
      RAISE EXCEPTION 'RETURN_NOT_FOUND';
    END IF;
  END IF;

  v_order_id := cartlify.lock_return_order (p_return_id);

  SELECT r."closedAt" INTO v_closed FROM cartlify.returns AS r WHERE r.id = p_return_id;

  IF v_closed IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_ALREADY_CLOSED';
  END IF;

  SELECT sh.id, sh."confirmedAt", sh."recordedById" INTO v_parcel, v_confirmed, v_recorder
  FROM cartlify.order_shipments AS sh
  WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop'
  FOR UPDATE;

  IF v_confirmed IS NOT NULL THEN
    RAISE EXCEPTION 'RETURN_PROOF_ALREADY_CONFIRMED';
  END IF;

  -- the parcel the buyer told of names the buyer of the statement, or nobody (the system wrote it
  -- for a form); any other the shop recorded, with what it cost: the buyer does not write over it
  IF v_parcel IS NOT NULL AND v_recorder IS NOT NULL AND v_recorder IS DISTINCT FROM (
    SELECT r."createdById" FROM cartlify.returns AS r WHERE r.id = p_return_id AND r.source = 'account'
  ) THEN
    RAISE EXCEPTION 'RETURN_PARCEL_EXISTS';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id AND i.goods = 'expected'
  ) THEN
    RAISE EXCEPTION 'RETURN_NOTHING_WAITING';
  END IF;

  IF v_carrier IS NULL OR v_carrier = '' OR char_length(v_carrier) > 100
     OR v_number IS NULL OR v_number = '' OR char_length(v_number) > 100
     OR (v_url IS NOT NULL AND (char_length(v_url) > 500 OR v_url !~ '^https://[^[:space:]]+$')) THEN
    RAISE EXCEPTION 'RETURN_PROOF_INVALID';
  END IF;

  IF NOT (p_buyer_paid IS NULL OR (p_buyer_paid >= 0 AND p_buyer_paid <= 99999999.99 AND p_buyer_paid = round(p_buyer_paid, cartlify.money_digits()))) THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_INVALID';
  END IF;

  IF v_parcel IS NULL THEN
    INSERT INTO cartlify.order_shipments (
      "orderId", "returnId", direction, carrier, "trackingNumber", "trackingUrl", "shippedAt",
      "recordedById", "buyerPaid"
    )
    VALUES (
      v_order_id, p_return_id, 'to_shop', v_carrier, v_number, v_url, v_now,
      CASE WHEN cartlify.is_system () THEN NULL ELSE v_actor END, p_buyer_paid
    )
    RETURNING id INTO v_parcel;
  ELSE
    UPDATE cartlify.order_shipments AS sh
    SET carrier = v_carrier, "trackingNumber" = v_number, "trackingUrl" = v_url, "shippedAt" = v_now,
        "buyerPaid" = p_buyer_paid
    WHERE sh.id = v_parcel;
  END IF;

  -- the number and the link stay on the parcel
  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.proof_provide',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('shipmentId', v_parcel),
        jsonb_build_array('carrier', v_carrier)
      )
    )
  );

  -- the units the parcel carries, when the buyer names them: the units of the statement that wait
  -- and are not named go into a new statement of their own (split_return_rows), for a parcel of
  -- their own
  IF p_items IS NOT NULL THEN
    IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
    END IF;

    FOR v_item IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
      IF jsonb_typeof(v_item) <> 'object'
         OR jsonb_typeof(v_item -> 'itemId') IS DISTINCT FROM 'number'
         OR (v_item ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
         OR (v_item ->> 'itemId')::bigint > 2147483647 THEN
        RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
      END IF;

      IF jsonb_typeof(v_item -> 'quantity') IS DISTINCT FROM 'number'
         OR (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,8}$' THEN
        RAISE EXCEPTION 'RETURN_QUANTITY_INVALID';
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM cartlify.return_items AS i
        WHERE i.id = (v_item ->> 'itemId')::integer AND i."returnId" = p_return_id
      ) THEN
        RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
      END IF;
    END LOOP;

    -- what each row that waits keeps outside the parcel
    SELECT
      COALESCE(
        jsonb_agg(jsonb_build_object('itemId', w.id, 'quantity', w.rest) ORDER BY w.id)
          FILTER (WHERE w.rest > 0),
        '[]'::jsonb
      ),
      bool_or(w.rest < 0),
      bool_or(w.named > 0 AND w.goods <> 'expected')
    INTO v_rest, v_exceeded, v_not_waiting
    FROM (
      SELECT
        i.id,
        i.goods,
        COALESCE(n.quantity, 0) AS named,
        CASE WHEN i.goods = 'expected' THEN i.quantity - COALESCE(n.quantity, 0) ELSE 0 END AS rest
      FROM cartlify.return_items AS i
      LEFT JOIN (
        SELECT (e.value ->> 'itemId')::integer AS id, SUM((e.value ->> 'quantity')::integer) AS quantity
        FROM jsonb_array_elements(p_items) AS e
        GROUP BY 1
      ) AS n ON n.id = i.id
      WHERE i."returnId" = p_return_id
    ) AS w;

    IF v_not_waiting THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_EXPECTED';
    END IF;

    IF v_exceeded THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_EXCEEDED';
    END IF;

    IF jsonb_array_length(v_rest) > 0 THEN
      PERFORM cartlify.split_return_rows (p_return_id, v_rest);
    END IF;
  END IF;
END;
$$;

-- Takes units of a statement into a new statement of the same order (R10: the goods go back in more
-- than one parcel): the same moment, source, account, basis, reason, words, person, address and
-- browser of the request, and the check of an admin of a form without the code; the next number of
-- the order and the statement it came from (splitFromId). p_items is a list of { itemId, quantity }:
-- rows of the statement (RETURN_ITEM_NOT_FOUND) whose goods wait (RETURN_ITEM_NOT_EXPECTED) and whose
-- money did not move, none of it (RETURN_ITEM_MONEY_SETTLED), no more units than a row holds
-- (RETURN_QUANTITY_EXCEEDED); fewer units than a row holds split the row, the money of each by its
-- units; a row whose units all leave moves. The statement keeps a row (RETURN_SPLIT_INVALID). The
-- caller checked the actor and locked the order. Each of the two statements gets its line of the
-- journal (return.split, return.split_from). Returns the id of the new statement. Internal step.
CREATE OR REPLACE FUNCTION cartlify.split_return_rows (p_return_id integer, p_items jsonb) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_number   integer;
  v_new      integer;
  v_item     jsonb;
  v_row      record;
  v_quantity integer;
  v_part     numeric;
  v_target   integer;
  -- the rows the units left, and the rows of the new statement that have them
  v_left     jsonb := '[]'::jsonb;
  v_came     jsonb := '[]'::jsonb;
  v_now      timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  SELECT r."orderId" INTO v_order_id FROM cartlify.returns AS r WHERE r.id = p_return_id;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;

  -- the shape of every item, before anything is written
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item -> 'itemId') IS DISTINCT FROM 'number'
       OR (v_item ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
       OR (v_item ->> 'itemId')::bigint > 2147483647 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
    END IF;

    IF jsonb_typeof(v_item -> 'quantity') IS DISTINCT FROM 'number'
       OR (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,8}$' THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_INVALID';
    END IF;
  END LOOP;

  -- the number of the statement in its order, under the lock of the order: 1, 2, 3...
  SELECT COALESCE(MAX(r.number), 0) + 1 INTO v_number FROM cartlify.returns AS r WHERE r."orderId" = v_order_id;

  INSERT INTO cartlify.returns (
    "orderId", number, "statedAt", source, "createdById", basis, reason, description, "contactName",
    "contactEmail", ip, "userAgent", "splitFromId", "acceptedAt", "acceptedById", "createdAt", "updatedAt"
  )
  SELECT
    r."orderId", v_number, r."statedAt", r.source, r."createdById", r.basis, r.reason, r.description,
    r."contactName", r."contactEmail", r.ip, r."userAgent", r.id, r."acceptedAt", r."acceptedById",
    v_now, v_now
  FROM cartlify.returns AS r
  WHERE r.id = p_return_id
  RETURNING id INTO v_new;

  -- the rows in the order they were given; a row named twice gives what is left of it the second
  -- time
  FOR v_item IN
    SELECT e.value FROM jsonb_array_elements(p_items) WITH ORDINALITY AS e (value, n) ORDER BY e.n
  LOOP
    v_quantity := (v_item ->> 'quantity')::integer;

    SELECT i.* INTO v_row
    FROM cartlify.return_items AS i
    WHERE i.id = (v_item ->> 'itemId')::integer AND i."returnId" = p_return_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
    END IF;

    IF v_row.goods <> 'expected' THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_EXPECTED';
    END IF;

    IF v_row.money <> 'not_refunded' OR cartlify.return_row_paid (v_row.id) <> 0 THEN
      RAISE EXCEPTION 'RETURN_ITEM_MONEY_SETTLED';
    END IF;

    IF v_quantity > v_row.quantity THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_EXCEEDED';
    END IF;

    IF v_quantity < v_row.quantity THEN
      v_part := round(v_row.amount * v_quantity / v_row.quantity, cartlify.money_digits());

      UPDATE cartlify.return_items AS i
      SET quantity = i.quantity - v_quantity,
          amount = i.amount - v_part
      WHERE i.id = v_row.id;

      INSERT INTO cartlify.return_items (
        "returnId", "orderItemId", quantity, goods, money, amount, "amountNote", "createdAt", "updatedAt"
      )
      VALUES (
        v_new, v_row."orderItemId", v_quantity, 'expected', 'not_refunded', v_part, v_row."amountNote",
        v_row."createdAt", v_now
      )
      RETURNING id INTO v_target;
    ELSE
      UPDATE cartlify.return_items AS i
      SET "returnId" = v_new
      WHERE i.id = v_row.id;

      v_target := v_row.id;
    END IF;

    v_left := v_left || jsonb_build_array(
      jsonb_build_object('itemId', v_row.id, 'quantity', v_quantity)
    );
    v_came := v_came || jsonb_build_array(
      jsonb_build_object('itemId', v_target, 'quantity', v_quantity)
    );
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id) THEN
    RAISE EXCEPTION 'RETURN_SPLIT_INVALID';
  END IF;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.split',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('items', v_left),
        jsonb_build_array('toReturnId', v_new)
      )
    )
  );

  PERFORM cartlify.log_return_step (
    v_new,
    'return.split_from',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('items', v_came),
        jsonb_build_array('fromReturnId', p_return_id)
      )
    )
  );

  PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);

  RETURN v_new;
END;
$$;

-- An admin or root takes units of a statement into a new statement of the order (split_return_rows:
-- the buyer sends them in a parcel of their own): only an accepted statement of the form without the
-- code (RETURN_NOT_ACCEPTED); RETURN_FORBIDDEN for any other actor, RETURN_NOT_FOUND for a
-- statement that is not there. Returns the id of the new statement.
CREATE OR REPLACE FUNCTION cartlify.split_return (p_return_id integer, p_items jsonb) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_admin () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  PERFORM cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  RETURN cartlify.split_return_rows (p_return_id, p_items);
END;
$$;

-- Stamps updatedAt of a statement and of a row on every update (utc without a zone, as prisma writes
-- it). The contact of a statement that follows the email of its account (returns_follow_email) is no
-- change of it: the statement keeps its time.
CREATE OR REPLACE FUNCTION cartlify.returns_before_update () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- a statement whose email changed forgets the mails that did not arrive at the one before, and a
  -- bounce of that one told late is no news
  IF TG_TABLE_NAME = 'returns'
     AND (to_jsonb(NEW) -> 'contactEmail') IS DISTINCT FROM (to_jsonb(OLD) -> 'contactEmail') THEN
    NEW."bouncedMails" := '[]'::jsonb;
    NEW."mailsReached" := OLD."mailsReached"
      || jsonb_build_object('*', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  END IF;

  -- the email that follows the account and the mails that did not arrive are no step of the
  -- statement: it keeps its time
  IF to_jsonb(NEW) - 'updatedAt' <> to_jsonb(OLD) - 'updatedAt'
     AND to_jsonb(NEW) - 'contactEmail' - 'bouncedMails' - 'mailsReached' - 'updatedAt'
       = to_jsonb(OLD) - 'contactEmail' - 'bouncedMails' - 'mailsReached' - 'updatedAt' THEN
    NEW."updatedAt" := OLD."updatedAt";
    RETURN NEW;
  END IF;

  NEW."updatedAt" := now() AT TIME ZONE 'UTC';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_returns_before_update ON cartlify.returns;

CREATE TRIGGER trg_returns_before_update
BEFORE UPDATE ON cartlify.returns FOR EACH ROW
EXECUTE FUNCTION cartlify.returns_before_update ();

DROP TRIGGER IF EXISTS trg_return_items_before_update ON cartlify.return_items;

CREATE TRIGGER trg_return_items_before_update
BEFORE UPDATE ON cartlify.return_items FOR EACH ROW
EXECUTE FUNCTION cartlify.returns_before_update ();

-- Guard of the statements: only the system functions that run as the owner change the closing, the acceptance of a statement of the form (once), the sum the buyer has had back (the
-- trigger of the money journal) and, as the retention cleanups do, the personal columns, which then
-- only take the made-up values (the name, the email, an empty description, address and browser);
-- the contact email also follows the email of the account of the order when that changes
-- (returns_follow_email); nothing else of a statement changes (the statement is what the buyer said,
-- when and from where).
CREATE OR REPLACE FUNCTION cartlify.returns_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY[
       'closedAt', 'closedById', 'closeCode', 'closeNote',
       'contactName', 'contactEmail', 'description', 'ip', 'userAgent', 'acceptedAt',
       'acceptedById', 'refundedTotal', 'bouncedMails', 'mailsReached', 'updatedAt'
     ]
     -- an admin accepts a statement of the form without the code once
     AND (NOT (v_changed && ARRAY['acceptedAt', 'acceptedById']) OR OLD."acceptedAt" IS NULL)
     AND (NOT ('contactName' = ANY (v_changed)) OR NEW."contactName" = 'Recipient Customer')
     AND (
       NOT ('contactEmail' = ANY (v_changed))
       OR NEW."contactEmail" = 'return+' || NEW.id || '@example.com'
       OR NEW."contactEmail" = (
         SELECT u.email FROM cartlify.orders AS o
         JOIN cartlify.users AS u ON u.id = o."userId"
         WHERE o.id = NEW."orderId"
       )
     )
     AND (NOT ('description' = ANY (v_changed)) OR NEW.description IS NULL)
     AND (NOT ('ip' = ANY (v_changed)) OR NEW.ip IS NULL)
     AND (NOT ('userAgent' = ANY (v_changed)) OR NEW."userAgent" IS NULL) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'RETURN_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_returns_update_columns ON cartlify.returns;

CREATE TRIGGER trg_returns_update_columns
BEFORE UPDATE ON cartlify.returns FOR EACH ROW
EXECUTE FUNCTION cartlify.returns_update_columns ();

-- Guard of the rows: the system functions that run as the owner set the result of the goods, the
-- money (and the units money already with the buyer pays: the marks, paidUnits, paidDelivery), the quantity a split leaves, the
-- parcel a row not accepted went back in and the statement a row moves to when its units leave for
-- a new one (split_return_rows); the item the row names never changes.
CREATE OR REPLACE FUNCTION cartlify.return_items_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND v_changed <@ ARRAY[
       'quantity', 'goods', 'notAcceptedReason', 'money', 'amount', 'amountNote', 'refusedCode',
       'goodsSetAt', 'goodsSetById', 'moneyAwaitsManager', 'paidUnits', 'paidDelivery', 'backShipmentId',
       'returnId', 'updatedAt'
     ] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'RETURN_ITEM_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_return_items_update_columns ON cartlify.return_items;

CREATE TRIGGER trg_return_items_update_columns
BEFORE UPDATE ON cartlify.return_items FOR EACH ROW
EXECUTE FUNCTION cartlify.return_items_update_columns ();

-- Guard of the allocations of an order: only the units that came back change, and only the system
-- functions that run as the owner change them.
CREATE OR REPLACE FUNCTION cartlify.order_batch_allocations_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner' AND v_changed <@ ARRAY['returned'] THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ORDER_BATCH_ALLOCATION_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_order_batch_allocations_update_columns ON cartlify.order_batch_allocations;

CREATE TRIGGER trg_order_batch_allocations_update_columns
BEFORE UPDATE ON cartlify.order_batch_allocations FOR EACH ROW
EXECUTE FUNCTION cartlify.order_batch_allocations_update_columns ();


------------------------------------------------------------
-- MONEY: THE JOURNAL, THE PAYMENT, THE REFUNDS OF A PAYMENT
------------------------------------------------------------

-- Writes the fee the provider of the payments took on a line of the money journal, once it settled
-- it (decision 9 of the check of the logic, followMoneyFees): the fee of a payment, of a late payment
-- (a charge of the card too: the provider keeps its fee when the money goes back), of a refund
-- (Stripe keeps none, nor gives back the one of the payment), of a dispute taken (money.
-- dispute_withdrawn, the fee of the dispute and of its evidence) and given back (money.
-- dispute_reinstated, below 0); above 0 taken, below 0 given back. p_currency null: the money of the
-- shop, rounded to its digits; another currency is kept as it came, with its code, and is no money of
-- the reports (the alert payment_fees_foreign). Once, on a line of those events (MONEY_FEE_LINE_INVALID),
-- with the sign of its event (MONEY_FEE_INVALID); the time it was written is the period of the
-- reports. The fee is of one move on the balance, and one move may be several lines (a payment: the
-- goods and the delivery; a transfer of a statement: its parts, one refund of the provider): the
-- fee is shared among the lines of the move by their sums (the payment, the late payment: of the same
-- payment; a refund: of the same refund of the provider; a move of a dispute: of the same move on the
-- balance), each share rounded, the larger line (the first of the larger ones) taking what rounding
-- leaves, so the lines hold the fee once to the cent (the reports add the fees of every line). A
-- move whose line has its fee already is written once only. System only (MONEY_FEE_FORBIDDEN). The
-- answer is whether it was written now.
CREATE OR REPLACE FUNCTION cartlify.record_money_fee (p_line_id integer, p_fee numeric, p_currency text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_event  text;
  v_line   record;
  v_fee    numeric;
  v_digits integer;
  v_ids    integer[];
  v_weight numeric;
  v_given  numeric := 0;
  v_share  record;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'MONEY_FEE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT l.event, l."paymentId", l."refundId", l."balanceTxId"
  INTO v_line
  FROM cartlify.money_log AS l
  WHERE l.id = p_line_id;
  v_event := v_line.event;
  IF v_event IS NULL
     OR v_event NOT IN (
       'money.payment', 'money.late_payment', 'money.refund', 'money.dispute_withdrawn',
       'money.dispute_reinstated'
     ) THEN
    RAISE EXCEPTION 'MONEY_FEE_LINE_INVALID';
  END IF;

  IF p_fee IS NULL OR abs(p_fee) > 99999999.99
     OR (v_event = 'money.dispute_reinstated' AND p_fee > 0)
     OR (v_event <> 'money.dispute_reinstated' AND p_fee < 0) THEN
    RAISE EXCEPTION 'MONEY_FEE_INVALID';
  END IF;

  v_digits := CASE WHEN p_currency IS NULL THEN cartlify.money_digits() ELSE 2 END;
  v_fee := round(p_fee, v_digits);

  -- the lines of the move, in one order for every caller, locked
  SELECT array_agg(l.id ORDER BY l.id)
  INTO v_ids
  FROM cartlify.money_log AS l
  WHERE l.id = p_line_id
     OR (
       l.event = v_event
       AND CASE
         WHEN v_event IN ('money.payment', 'money.late_payment') THEN l."paymentId" = v_line."paymentId"
         WHEN v_event = 'money.refund' THEN l."refundId" = v_line."refundId"
         ELSE l."balanceTxId" = v_line."balanceTxId"
       END
     );
  PERFORM 1 FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids) ORDER BY l.id FOR UPDATE;

  -- the move has its fee already
  IF EXISTS (SELECT 1 FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids) AND l.fee IS NOT NULL) THEN
    RETURN false;
  END IF;

  SELECT COALESCE(SUM(abs(l.amount)), 0) INTO v_weight FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids);

  -- the smaller lines by their sums, the largest one (the first of the largest) last with the rest
  FOR v_share IN
    SELECT l.id,
           row_number() OVER (ORDER BY abs(l.amount) DESC, l.id) = 1 AS largest,
           CASE WHEN v_weight = 0 THEN 0 ELSE round(v_fee * abs(l.amount) / v_weight, v_digits) END AS part
    FROM cartlify.money_log AS l
    WHERE l.id = ANY (v_ids)
    ORDER BY (row_number() OVER (ORDER BY abs(l.amount) DESC, l.id) = 1), l.id
  LOOP
    UPDATE cartlify.money_log AS l
    SET fee = CASE WHEN v_share.largest THEN v_fee - v_given ELSE v_share.part END,
        "feeCurrency" = CASE WHEN p_currency IS NULL THEN NULL ELSE lower(left(btrim(p_currency), 3)) END,
        "feeAt" = now() AT TIME ZONE 'UTC'
    WHERE l.id = v_share.id;
    IF NOT v_share.largest THEN
      v_given := v_given + v_share.part;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;

-- Writes a line of the money journal and returns its id. p_line is an object of the columns of the
-- line (event, purpose, part, amount, currency, orderId, userId, returnId, orderShipmentId, disputeId, coversId, provider, paymentId, refundId, transferKey, balanceTxId,
-- bankReference, byDashboard, state, failure, failureText, method, note, happenedAt, moneyUse, meta):
-- the function sets the rest, as log_stock_change does: the actor and the role are the ones of the
-- context (the system, the admin context without a user id, has none), the address and the browser
-- come from the request, the time is utc without a zone, a refund starts in_transit with the time
-- it was asked. Internal step: runs with the caller rights, and the policy of the journal
-- (money_log_insert_owner, db/03) lets only the system functions that run as the owner write; the
-- app has no execute right (db/01). Each function that moves money calls it in the same
-- transaction; the lines of one movement for the goods and the delivery of a statement that has no
-- transfer to follow go in one statement (log_money_changes), so its credit note holds them all.
-- MONEY_LOG_LINE_INVALID for a line that is not an object.
CREATE OR REPLACE FUNCTION cartlify.log_money_change (p_line jsonb) RETURNS integer LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row cartlify.money_log := cartlify.money_log_row_of (p_line);
  v_id  integer;
BEGIN
  INSERT INTO cartlify.money_log SELECT (v_row).*
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- The same for the lines of one movement (a list of objects, in their order), written by one
-- statement: the triggers after it see all of them (the credit note of the movement holds them
-- all, make_money_tax_document). Returns their ids in that order. Internal step.
CREATE OR REPLACE FUNCTION cartlify.log_money_changes (p_lines jsonb) RETURNS integer[] LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_rows cartlify.money_log[] := ARRAY[]::cartlify.money_log[];
  v_ids  integer[];
  e      jsonb;
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'MONEY_LOG_LINE_INVALID';
  END IF;

  FOR e IN SELECT x.value FROM jsonb_array_elements(p_lines) WITH ORDINALITY AS x (value, o) ORDER BY x.o LOOP
    v_rows := v_rows || cartlify.money_log_row_of (e);
  END LOOP;

  WITH written AS (
    INSERT INTO cartlify.money_log SELECT * FROM unnest(v_rows)
    RETURNING id
  )
  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::integer[]) INTO v_ids FROM written AS w;

  RETURN v_ids;
END;
$$;

-- The row of the money journal a line given to log_money_change becomes (its id taken from the
-- sequence, in the order the rows are made). Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_log_row_of (p_line jsonb) RETURNS cartlify.money_log LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row      cartlify.money_log;
  v_actor_id integer := cartlify.current_actor_id();
  v_now      timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF p_line IS NULL OR jsonb_typeof(p_line) <> 'object' THEN
    RAISE EXCEPTION 'MONEY_LOG_LINE_INVALID';
  END IF;

  v_row := jsonb_populate_record(NULL::cartlify.money_log, p_line);
  v_row.id := nextval(pg_get_serial_sequence('cartlify.money_log', 'id'));
  v_row."actorId" := v_actor_id;
  v_row."actorRole" := CASE WHEN v_actor_id IS NULL THEN NULL ELSE cartlify.current_actor_role() END;
  v_row.ip := nullif(current_setting('cartlify.request_ip', true), '');
  v_row."userAgent" := nullif(current_setting('cartlify.request_user_agent', true), '');
  v_row."byDashboard" := COALESCE(v_row."byDashboard", false);
  v_row."createdAt" := v_now;

  -- a line of the money of a payment that names no currency (a transfer of a statement, money
  -- outside the app) is in the currency of the payment
  IF v_row.currency IS NULL AND v_row."paymentId" IS NOT NULL THEN
    v_row.currency := (
      SELECT l.currency
      FROM cartlify.money_log AS l
      WHERE l."paymentId" = v_row."paymentId" AND l.currency IS NOT NULL
      ORDER BY l.id
      LIMIT 1
    );
  END IF;

  IF v_row.event = 'money.refund' THEN
    v_row.state := COALESCE(v_row.state, 'in_transit');
    v_row."stateAt" := COALESCE(v_row."stateAt", v_now);
  END IF;

  RETURN v_row;
END;
$$;

-- What is left of the money of a payment: the sum of every line that names it (the payment and
-- what came after it: refunds and their failures, money sent outside the app, what a dispute took
-- and gave back). The refund of a late payment may send this much at most; a transfer of a
-- statement counts it for the cap of what the order was paid. Internal step: the functions of the
-- database call it, the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.money_paid_left (p_payment_id text) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM(l.amount), 0)
  FROM cartlify.money_log AS l
  WHERE l."paymentId" = p_payment_id
$$;

-- The lock of the changes of the refunds of one payment: they go one after another, whoever comes
-- second finds the lines of the first. Held until the transaction ends. Internal step.
CREATE OR REPLACE FUNCTION cartlify.lock_money_payment (p_payment_id text) RETURNS void LANGUAGE sql
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtext('cartlify.money_payment:' || p_payment_id))
$$;

-- Records a payment the order could not take (the payment webhook): the money is the shop's until
-- it is sent back. A line of the money journal, once for a payment (a delivery of the event again
-- answers the line that is there: created is false). The order may be gone, deleted by its owner
-- before the payment came: the line then has no order and names the buyer from the page of the
-- payment (p_user_id, an account that exists), and the number of the order is kept in the meta.
-- The reason is what pay_order said (AMOUNT_MISMATCH, ITEMS_CHANGED, ALREADY_PAID_OTHER_PAYMENT, ...), kept in the
-- meta. System only (MONEY_FORBIDDEN). The answer is { id, created, orderId, userId }.
CREATE OR REPLACE FUNCTION cartlify.record_late_payment (
  p_provider cartlify."PaymentProvider",
  p_payment_id text,
  p_order_id integer,
  p_user_id integer,
  p_amount numeric,
  p_currency text,
  p_reason text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_user_id  integer;
  v_line     record;
  v_id       integer;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF p_provider IS NULL OR COALESCE(btrim(p_payment_id), '') = '' OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'MONEY_LINE_INVALID';
  END IF;

  PERFORM cartlify.lock_money_payment (p_payment_id);

  SELECT l.id, l."orderId", l."userId"
  INTO v_line
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'id', v_line.id, 'created', false, 'orderId', v_line."orderId", 'userId', v_line."userId"
    );
  END IF;

  -- another delivery of the event at the same moment paid the order with it (pay_order takes the
  -- same lock): the payment is the order's, nothing goes back
  IF EXISTS (
    SELECT 1 FROM cartlify.orders AS o
    WHERE o."paymentId" = p_payment_id AND o."paymentProvider" = p_provider
  ) THEN
    RAISE EXCEPTION 'LATE_PAYMENT_ORDER_PAID';
  END IF;

  SELECT o.id, o."userId" INTO v_order_id, v_user_id FROM cartlify.orders AS o WHERE o.id = p_order_id;

  IF v_user_id IS NULL THEN
    SELECT u.id INTO v_user_id FROM cartlify.users AS u WHERE u.id = p_user_id;
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.late_payment',
      'purpose', 'late_payment',
      'part', 'whole',
      'amount', p_amount,
      'currency', p_currency,
      'orderId', v_order_id,
      'userId', v_user_id,
      'provider', p_provider,
      'paymentId', p_payment_id,
      'meta', jsonb_build_array(
        jsonb_build_object('field', 'reason', 'new', p_reason),
        jsonb_build_object('field', 'orderRef', 'new', p_order_id)
      )
    )
  );

  RETURN jsonb_build_object('id', v_id, 'created', true, 'orderId', v_order_id, 'userId', v_user_id);
END;
$$;

-- Starts the refund of a payment the order could not take, the first of the steps (this function,
-- the provider asked outside any transaction, settle_money_refund when it answers or its event
-- comes): the line "money goes out, in transit" is written BEFORE the provider is asked, with our key of
-- the request. The same key answers the line that is there (created is false), so a repeated
-- event or the worker asking again writes one line. The refund is at most what is left of the
-- payment (MONEY_REFUND_EXCEEDS_LEFT: a refund made by hand or the money of a dispute took part
-- of it). A payment that was not recorded as late is MONEY_PAYMENT_NOT_FOUND. System only
-- (MONEY_FORBIDDEN). The answer is { id, created, state, refundId, orderId, userId, amount }.
CREATE OR REPLACE FUNCTION cartlify.begin_payment_refund (
  p_payment_id text,
  p_key text,
  p_amount numeric,
  p_currency text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_late record;
  v_line record;
  v_id    integer;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF COALESCE(btrim(p_payment_id), '') = '' OR COALESCE(btrim(p_key), '') = '' OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'MONEY_LINE_INVALID';
  END IF;

  PERFORM cartlify.lock_money_payment (p_payment_id);

  SELECT l.id, l.provider, l."orderId", l."userId"
  INTO v_late
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MONEY_PAYMENT_NOT_FOUND';
  END IF;

  SELECT l.id, l.state, l."refundId", l.amount
  INTO v_line
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.refund' AND l."transferKey" = p_key;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'id', v_line.id,
      'created', false,
      'state', v_line.state::text,
      'refundId', v_line."refundId",
      'orderId', v_late."orderId",
      'userId', v_late."userId",
      'amount', to_char(-v_line.amount, 'FM99999999990.00')
    );
  END IF;

  IF p_amount > cartlify.money_paid_left (p_payment_id) THEN
    RAISE EXCEPTION 'MONEY_REFUND_EXCEEDS_LEFT';
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.refund',
      'purpose', 'late_payment',
      'part', 'whole',
      'amount', -p_amount,
      'currency', p_currency,
      'orderId', v_late."orderId",
      'userId', v_late."userId",
      'provider', v_late.provider,
      'paymentId', p_payment_id,
      'transferKey', p_key,
      'state', 'in_transit'
    )
  );

  RETURN jsonb_build_object(
    'id', v_id,
    'created', true,
    'state', 'in_transit',
    'refundId', NULL,
    'orderId', v_late."orderId",
    'userId', v_late."userId",
    'amount', to_char(p_amount, 'FM99999999990.00')
  );
END;
$$;


-- Settles a refund by the key of our request, or by the id the provider gave it (the last of the
-- steps; also what the webhook and the worker call when the provider tells the end of a refund in
-- transit). The system settles any refund; an admin or root the transfer of a statement, root or a
-- money admin a compensation, and nobody else anything (MONEY_FORBIDDEN: the refund of a late
-- payment and one made by hand are the system's). p_status is succeeded (the lines go from
-- in_transit to sent, with the id the provider gave and the time), pending (the id is kept, the
-- lines wait on) or failed (a new line goes in for every line of the refund, with the opposite sum,
-- the reason in our code and the words of the provider, and the id: the money did not leave the
-- shop). Nothing is changed and nothing is deleted: a failure after the refund was sent (the bank
-- of a card that is gone sends the money back) is the same new lines, sentBack in the answer.
-- Repeating it changes nothing: a line that has its failure is settled, a refund that failed does
-- not succeed again, a line that is sent is not sent again, so a webhook, the worker and a request
-- that meet are all right. The key finds the lines first, the id when there is no key or it finds
-- none; an answer that names another refund than the lines know, or a failure without an id for
-- lines that know their refund (a request asked again), changes nothing. p_by_dashboard marks a
-- refund the provider made without this server (the id comes from empty). The answer is { changed,
-- status, purpose, orderId, returnId, userId, paymentId, transferKey, amount, sentBack, itemIds,
-- lineIds, moneyLogIds }; changed is false when nothing was settled, itemIds the rows of a statement
-- that became refunded (or owe the rest, paid in part) or failed, lineIds the lines of the refund,
-- moneyLogIds the lines that tell this end of it (the ones now sent, or the new ones of its failure;
-- none when nothing changed). A refund of a statement settled gets its line of the journal of the
-- statements with them (return.refund_settled, return.refund_failed), and a statement it opens again
-- its own (return.reopen).
-- MONEY_REFUND_STATUS_INVALID for a status that is none of the three or a failure without its
-- reason.
CREATE OR REPLACE FUNCTION cartlify.settle_money_refund (
  p_key text,
  p_refund_id text,
  p_status text,
  p_failure cartlify."RefundFailure",
  p_failure_text text,
  p_by_dashboard boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_first     record;
  v_ids       integer[];
  v_line      record;
  v_amount    numeric;
  v_changed   boolean := false;
  v_sent_back boolean := false;
  v_fail_id   integer;
  -- the lines that tell this end of the refund
  v_told      integer[] := ARRAY[]::integer[];
  v_row_ids   integer[] := ARRAY[]::integer[];
  v_reopen    boolean := false;
  v_taken     integer[];
  v_sent_back_rows boolean;
  v_found     boolean := false;
  v_foreign   boolean;
  v_now       timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
BEGIN
  IF NOT cartlify.is_admin () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('succeeded', 'pending', 'failed')
     OR (p_status = 'failed' AND p_failure IS NULL)
     OR (p_key IS NULL AND p_refund_id IS NULL) THEN
    RAISE EXCEPTION 'MONEY_REFUND_STATUS_INVALID';
  END IF;

  -- the key names our request; the id of the provider only when there is no key or it finds nothing
  IF p_key IS NOT NULL THEN
    SELECT l.id, l.purpose, l."returnId", l."orderId", l."userId", l."paymentId", l."transferKey"
    INTO v_first
    FROM cartlify.money_log AS l
    WHERE l.event = 'money.refund' AND l."transferKey" = p_key
    ORDER BY l.id
    LIMIT 1;

    v_found := FOUND;
  END IF;

  IF NOT v_found AND p_refund_id IS NOT NULL THEN
    SELECT l.id, l.purpose, l."returnId", l."orderId", l."userId", l."paymentId", l."transferKey"
    INTO v_first
    FROM cartlify.money_log AS l
    WHERE l.event = 'money.refund' AND l."refundId" = p_refund_id
    ORDER BY l.id
    LIMIT 1;

    v_found := FOUND;
  END IF;

  IF NOT v_found THEN
    RETURN jsonb_build_object('changed', false, 'status', p_status);
  END IF;

  -- an admin settles the transfer of a statement it sent, root or a money admin the compensation
  -- they gave; the other refunds are settled by the system alone
  IF NOT cartlify.is_system ()
     AND v_first.purpose <> 'return'
     AND NOT (v_first.purpose = 'compensation' AND cartlify.money_manager ()) THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  -- the same order of locks as every change of a statement: the order and its statements; the
  -- other refunds of a payment wait for each other
  IF v_first.purpose = 'return' AND v_first."returnId" IS NOT NULL THEN
    PERFORM cartlify.lock_return_order (v_first."returnId");
  ELSE
    PERFORM cartlify.lock_money_payment (v_first."paymentId");
  END IF;

  SELECT array_agg(l.id ORDER BY l.id)
  INTO v_ids
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.refund'
    AND (
      (v_first."transferKey" IS NOT NULL AND l."transferKey" = v_first."transferKey")
      OR (v_first."transferKey" IS NULL AND l.id = v_first.id)
    );

  PERFORM 1 FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids) ORDER BY l.id FOR UPDATE;

  SELECT -SUM(l.amount) INTO v_amount FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids);

  -- the lines know the refund of the provider already: an answer of another refund is not theirs,
  -- and a failure without an id (a request asked again with the key) does not undo a refund the
  -- provider made
  SELECT bool_or(
    l."refundId" IS NOT NULL
    AND (p_refund_id IS DISTINCT FROM l."refundId")
    AND (p_refund_id IS NOT NULL OR p_status = 'failed')
  )
  INTO v_foreign
  FROM cartlify.money_log AS l
  WHERE l.id = ANY (v_ids);

  IF v_foreign THEN
    NULL;
  ELSIF p_status = 'pending' THEN
    UPDATE cartlify.money_log AS l
    SET "refundId" = p_refund_id
    WHERE l.id = ANY (v_ids) AND l."refundId" IS NULL AND p_refund_id IS NOT NULL;
  ELSIF p_status = 'succeeded' THEN
    -- a refund that failed does not succeed again: its lines have their reversal
    IF NOT EXISTS (
      SELECT 1
      FROM cartlify.money_log AS f
      WHERE f.event = 'money.refund_failed' AND f."coversId" = ANY (v_ids)
    ) THEN
      UPDATE cartlify.money_log AS l
      SET state = 'sent',
          "stateAt" = v_now,
          "refundId" = COALESCE(l."refundId", p_refund_id),
          "byDashboard" = CASE
            WHEN p_by_dashboard AND l."refundId" IS NULL THEN true
            ELSE l."byDashboard"
          END
      WHERE l.id = ANY (v_ids) AND l.state = 'in_transit';

      v_changed := FOUND;

      IF v_changed THEN
        v_told := v_ids;
      END IF;

      -- the rows of a statement that these lines pay: sent, so refunded. A row the goods line names
      -- with a part of what it owed owes the rest (outside the app): it waits again, naming no line;
      -- a row that came of a row the line paid (its units with a result of their own) is paid with it
      IF v_changed AND v_first.purpose = 'return' THEN
        WITH lines AS (
          SELECT l.id FROM cartlify.money_log AS l WHERE l.id = ANY (v_ids) AND l.part = 'goods'
        ),
        paid AS (
          SELECT
            i.id,
            EXISTS (
              SELECT 1
              FROM lines AS g
              JOIN cartlify.money_log AS m ON m.id = g.id
              CROSS JOIN LATERAL jsonb_array_elements(m.meta) AS e (value)
              WHERE (e.value ->> 'returnItemId')::integer = i.id
            ) AND cartlify.return_row_owed (i.id) > 0 AS owes
          FROM cartlify.return_items AS i
          WHERE i.money = 'pending'
            AND i.id IN (
              SELECT n.return_item_id FROM lines AS g CROSS JOIN LATERAL cartlify.money_line_return_rows (g.id) AS n
            )
        ),
        refunded AS (
          UPDATE cartlify.return_items AS i
          SET money = CASE WHEN p.owes THEN 'not_refunded'::cartlify."ReturnMoney" ELSE 'refunded'::cartlify."ReturnMoney" END
          FROM paid AS p
          WHERE p.id = i.id
          RETURNING i.id
        )
        SELECT COALESCE(array_agg(r.id ORDER BY r.id), ARRAY[]::integer[]) INTO v_row_ids FROM refunded AS r;
      END IF;
    END IF;
  ELSE
    -- a refund the provider made and that failed at once: its id goes on the lines of the refund
    -- too (once, from empty), so they name the refund of the provider like any other
    IF p_refund_id IS NOT NULL THEN
      UPDATE cartlify.money_log AS l
      SET "refundId" = p_refund_id
      WHERE l.id = ANY (v_ids) AND l."refundId" IS NULL;
    END IF;

    -- every line of the refund that has no reversal yet gets one, with the opposite sum
    FOR v_line IN
      SELECT l.*
      FROM cartlify.money_log AS l
      WHERE l.id = ANY (v_ids)
        AND NOT EXISTS (
          SELECT 1
          FROM cartlify.money_log AS f
          WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
        )
      ORDER BY l.id
    LOOP
      v_fail_id := cartlify.log_money_change (
        jsonb_build_object(
          'event', 'money.refund_failed',
          'purpose', v_line.purpose,
          'part', v_line.part,
          'amount', -v_line.amount,
          'currency', v_line.currency,
          'orderId', v_line."orderId",
          'userId', v_line."userId",
          'returnId', v_line."returnId",
          'coversId', v_line.id,
          'provider', v_line.provider,
          'paymentId', v_line."paymentId",
          'refundId', COALESCE(p_refund_id, v_line."refundId"),
          'transferKey', v_line."transferKey",
          'meta', v_line.meta,
          'failure', p_failure,
          'failureText', left(p_failure_text, 500)
        )
      );

      v_changed := true;
      v_told := v_told || v_fail_id;
      v_sent_back := v_sent_back OR v_line.state = 'sent';

      -- no money went: what a refund made by hand held of its order goes, root has nothing to decide
      IF v_line.purpose = 'hand' AND v_line."orderId" IS NOT NULL THEN
        PERFORM cartlify.remove_order_hold (v_line."orderId", 'hand_refund', to_jsonb(v_line.id));
      END IF;

      -- the rows of a statement that the goods line paid (the rows it names and the rows split off
      -- them) go back to waiting for their money, the line of the failure names them; a row that was
      -- refunded opens its statement again. Goods paid ahead that never arrived owe nothing: their
      -- money is refused with them (docs/returns.md) and the statement stays over
      IF v_first.purpose = 'return' AND v_line.part = 'goods' THEN
        SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[]),
               COALESCE(bool_or(i.money = 'refunded' AND i.goods <> 'not_arrived'), false)
        INTO v_taken, v_sent_back_rows
        FROM cartlify.return_items AS i
        WHERE i.id IN (SELECT n.return_item_id FROM cartlify.money_line_return_rows (v_line.id) AS n)
          AND i.money IN ('pending', 'refunded')
          AND cartlify.return_row_line_before (i.id, v_fail_id) = v_line.id;
        UPDATE cartlify.return_items AS i
        SET money = CASE WHEN i.goods = 'not_arrived' THEN 'refused'::cartlify."ReturnMoney" ELSE 'failed'::cartlify."ReturnMoney" END
        WHERE i.id = ANY (v_taken);

        v_row_ids := v_row_ids || v_taken;
        v_reopen := v_reopen OR v_sent_back_rows;

        -- the rows the goods line paid a part of and that another part paid since (they name its
        -- line, or wait for the rest naming none): the money of this part is back with the shop, so
        -- they owe it again; goods paid ahead that never arrived owe nothing, as above
        SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[]),
               COALESCE(bool_or(i.money = 'refunded' AND i.goods <> 'not_arrived'), false)
        INTO v_taken, v_sent_back_rows
        FROM cartlify.return_items AS i
        WHERE i.id IN (
            SELECT (e.value ->> 'returnItemId')::integer
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(v_line.meta) = 'array' THEN v_line.meta ELSE '[]'::jsonb END
            ) AS e (value)
          )
          AND NOT (i.id = ANY (v_row_ids))
          AND i.money IN ('refunded', 'not_refunded')
          AND cartlify.return_row_owed (i.id) > 0;
        UPDATE cartlify.return_items AS i
        SET money = CASE WHEN i.goods = 'not_arrived' THEN 'refused'::cartlify."ReturnMoney" ELSE 'failed'::cartlify."ReturnMoney" END
        WHERE i.id = ANY (v_taken);

        v_row_ids := v_row_ids || v_taken;
        v_reopen := v_reopen OR v_sent_back_rows;
      END IF;

      -- a way back sent by a transfer of its own (no rows) that the bank sent back: the statement
      -- owes it again
      IF v_first.purpose = 'return' AND v_line.part = 'way_back' AND v_line.state = 'sent' THEN
        v_reopen := true;
      END IF;
    END LOOP;
  END IF;

  IF v_first.purpose = 'return' AND v_changed THEN
    PERFORM cartlify.log_return_step (
      v_first."returnId",
      CASE WHEN p_status = 'succeeded' THEN 'return.refund_settled' ELSE 'return.refund_failed' END,
      cartlify.return_step_meta (jsonb_build_array(jsonb_build_array('moneyLogIds', to_jsonb(v_told))))
    );

    IF v_reopen THEN
      UPDATE cartlify.returns AS r
      SET "closedAt" = NULL, "closedById" = NULL
      WHERE r.id = v_first."returnId" AND r."closedAt" IS NOT NULL;

      IF FOUND THEN
        PERFORM cartlify.log_return_step (v_first."returnId", 'return.reopen', '[]'::jsonb);
      END IF;
    END IF;

    PERFORM cartlify.refresh_return_state (v_first."orderId", ARRAY[v_first."returnId"]);
  END IF;

  RETURN jsonb_build_object(
    'changed', v_changed,
    'status', p_status,
    'purpose', v_first.purpose::text,
    'orderId', v_first."orderId",
    'returnId', v_first."returnId",
    'userId', v_first."userId",
    'paymentId', v_first."paymentId",
    'transferKey', v_first."transferKey",
    'amount', to_char(v_amount, 'FM99999999990.00'),
    'sentBack', v_sent_back,
    'itemIds', to_jsonb(v_row_ids),
    'lineIds', to_jsonb(v_ids),
    'moneyLogIds', to_jsonb(v_told)
  );
END;
$$;

-- Writes a refund the provider made without this server (made by hand in its dashboard): one
-- refund of the provider is one line, the lines of the shop's own requests are never doubled. The
-- refund id answers the line that has it (created is false); a line of ours that is in transit for
-- this payment and the same sum, with no id yet, gets the id and the mark byDashboard (the shop
-- asked, the dashboard did it first: attached is true); any other is a new line "money goes out"
-- with the purpose hand, in transit or sent as the provider says (p_status succeeded or pending; a
-- refund that failed at once took no money and writes nothing, ignored is true). A new line of the
-- payment of an order that waits to be sent (paid) holds the order (the hold hand_refund with the id
-- of the line): it is not sent until root says what the refund was (decide_order_hold,
-- decide_money_use), or until the refund fails (settle_money_refund: no money went). System only
-- (MONEY_FORBIDDEN). The answer carries what
-- the server needs to decide what the refund means for
-- the order: { id, created, attached, ignored, state, purpose, late, orderId, orderStatus,
-- orderTotal, userId, left, openReturns, whole }: late is whether the payment is one the order could
-- not take, left what is left of the payment after this refund, openReturns how many statements of
-- the order are open, whole whether the line is all of the payment with no other money before it
-- (money_line_is_whole: the server shares it by itself).
CREATE OR REPLACE FUNCTION cartlify.record_hand_refund (
  p_provider cartlify."PaymentProvider",
  p_payment_id text,
  p_refund_id text,
  p_amount numeric,
  p_status text,
  p_currency text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_known    record;
  v_late     record;
  v_order    record;
  v_id       integer;
  v_created  boolean := false;
  v_attached boolean := false;
  v_state    text;
  v_purpose  text;
  v_sent     text := CASE WHEN p_status = 'succeeded' THEN 'sent' ELSE 'in_transit' END;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF p_provider IS NULL OR COALESCE(btrim(p_payment_id), '') = ''
     OR COALESCE(btrim(p_refund_id), '') = ''
     OR p_amount IS NULL OR p_amount <= 0 OR p_status IS NULL
     OR p_status NOT IN ('succeeded', 'pending', 'failed') THEN
    RAISE EXCEPTION 'MONEY_LINE_INVALID';
  END IF;

  PERFORM cartlify.lock_money_payment (p_payment_id);

  SELECT l.id, l.state::text AS state, l.purpose::text AS purpose
  INTO v_known
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.refund' AND l."refundId" = p_refund_id
  ORDER BY l.id
  LIMIT 1;

  IF FOUND THEN
    v_id := v_known.id;
    v_state := v_known.state;
    v_purpose := v_known.purpose;
  ELSE
    SELECT l.id
    INTO v_known
    FROM cartlify.money_log AS l
    WHERE l.event = 'money.refund'
      AND l.purpose = 'late_payment'
      AND l."paymentId" = p_payment_id
      AND l."refundId" IS NULL
      AND l.state = 'in_transit'
      AND l.amount = -p_amount
      AND NOT EXISTS (
        SELECT 1
        FROM cartlify.money_log AS f
        WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      )
    ORDER BY l.id
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
      UPDATE cartlify.money_log AS l
      SET "refundId" = p_refund_id,
          "byDashboard" = true,
          state = CASE WHEN p_status = 'succeeded' THEN 'sent'::cartlify."MoneyState" ELSE l.state END,
          "stateAt" = CASE
            WHEN p_status = 'succeeded' THEN (now() AT TIME ZONE 'UTC')::timestamp(3)
            ELSE l."stateAt"
          END
      WHERE l.id = v_known.id;

      v_id := v_known.id;
      v_attached := true;
      v_purpose := 'late_payment';
      v_state := v_sent;
    ELSIF p_status = 'failed' THEN
      RETURN jsonb_build_object('created', false, 'attached', false, 'ignored', true);
    ELSE
      SELECT o.id, o."userId" INTO v_order FROM cartlify.orders AS o WHERE o."paymentId" = p_payment_id;

      SELECT l."orderId", l."userId"
      INTO v_late
      FROM cartlify.money_log AS l
      WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id;

      v_id := cartlify.log_money_change (
        jsonb_build_object(
          'event', 'money.refund',
          'purpose', 'hand',
          'part', 'whole',
          'amount', -p_amount,
          'currency', p_currency,
          'orderId', COALESCE(v_order.id, v_late."orderId"),
          'userId', COALESCE(v_order."userId", v_late."userId"),
          'provider', p_provider,
          'paymentId', p_payment_id,
          'refundId', p_refund_id,
          'byDashboard', true,
          'state', v_sent
        )
      );

      v_created := true;
      v_purpose := 'hand';
      v_state := v_sent;

      -- an order not sent is not sent until root knows what the refund was
      IF v_order.id IS NOT NULL THEN
        PERFORM cartlify.add_order_hold (v_order.id, 'hand_refund', to_jsonb(v_id));
      END IF;
    END IF;
  END IF;

  SELECT l."orderId", l."userId"
  INTO v_late
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id;

  SELECT o.id, o."userId", o.status::text AS status, o.total
  INTO v_order
  FROM cartlify.orders AS o
  WHERE o."paymentId" = p_payment_id;

  RETURN jsonb_build_object(
    'id', v_id,
    'created', v_created,
    'attached', v_attached,
    'ignored', false,
    'state', v_state,
    'purpose', v_purpose,
    'late', EXISTS (
      SELECT 1
      FROM cartlify.money_log AS l
      WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id
    ),
    'orderId', COALESCE(v_order.id, v_late."orderId"),
    'orderStatus', v_order.status,
    'orderTotal', CASE WHEN v_order.total IS NULL THEN NULL ELSE to_char(v_order.total, 'FM99999999990.00') END,
    'userId', COALESCE(v_order."userId", v_late."userId"),
    'left', to_char(cartlify.money_paid_left (p_payment_id), 'FM99999999990.00'),
    'openReturns', (
      SELECT count(*) FROM cartlify.returns AS r WHERE r."orderId" = v_order.id AND r."closedAt" IS NULL
    ),
    'whole', v_id IS NOT NULL AND cartlify.money_line_is_whole (v_id)
  );
END;
$$;

------------------------------------------------------------
-- MONEY: THE HOLDS OF AN ORDER, THE DISPUTES, WHAT ROOT DECIDES, THE COST OF A SEND
------------------------------------------------------------

-- Puts a reason that holds an order back from its sending (orders.holds; the guard of orders refuses
-- paid to shipped while the list is not empty): an element { reason, since, ref }, since the time of
-- the database as iso 8601 text in utc, ref what put it (the id of the review or of the warning at
-- the provider, the id of the line of a refund made by hand, the id of the row of a dispute). Only an
-- order that waits to be sent (paid) is held (orders_holds_chk, db/06); the same reason and ref is
-- never twice in the list. True when this call put it. Internal step: runs with the rights of the
-- caller, the system functions below call it as the owner (the guard of orders lets the owner change
-- the holds); the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.add_order_hold (p_order_id integer, p_reason text, p_ref jsonb) RETURNS boolean LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.orders AS o
  SET holds = o.holds || jsonb_build_array(
    jsonb_build_object(
      'reason', p_reason,
      'since', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'ref', p_ref
    )
  )
  WHERE o.id = p_order_id
    AND o.status = 'paid'
    AND NOT o.holds @> jsonb_build_array(jsonb_build_object('reason', p_reason, 'ref', p_ref));

  RETURN FOUND;
END;
$$;

-- Takes away what held an order back: the holds of the reason that name p_ref, or every hold of the
-- reason when p_ref is null (root decides on the reason as a whole); the other holds stay, in their
-- order. True when something went. Internal step, as add_order_hold.
CREATE OR REPLACE FUNCTION cartlify.remove_order_hold (p_order_id integer, p_reason text, p_ref jsonb) RETURNS boolean LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.orders AS o
  SET holds = COALESCE(
    (
      SELECT jsonb_agg(h.value ORDER BY h.n)
      FROM jsonb_array_elements(o.holds) WITH ORDINALITY AS h (value, n)
      WHERE NOT (h.value ->> 'reason' = p_reason AND (p_ref IS NULL OR h.value -> 'ref' = p_ref))
    ),
    '[]'::jsonb
  )
  WHERE o.id = p_order_id
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(o.holds) AS h (value)
      WHERE h.value ->> 'reason' = p_reason AND (p_ref IS NULL OR h.value -> 'ref' = p_ref)
    );

  RETURN FOUND;
END;
$$;

-- Follows a dispute of a payment at the bank, an inquiry of the bank included (the webhook and the
-- worker, with the dispute as the provider gives it at the moment it is read: a snapshot, so the
-- order the events come in does not matter). The system only (MONEY_FORBIDDEN). DISPUTE_INVALID for
-- a blank id of the dispute or of the payment, no status, no time it opened, a count of the
-- submissions below 0, a reason longer than 60, or transactions that are not a list of objects each
-- with an id that is not blank, an amount that is a json number of at most two decimals and, when
-- it is given, a currency of three letters (null is no transaction). The times are utc without a
-- zone, as the columns hold them.
-- The payment is the payment of an order (orders.paymentId) or a payment the order could not take
-- (its line money.late_payment names the order, or none, and the buyer); found neither way it is not
-- the shop's: { foreign: true }, nothing is written.
-- The row of the dispute (one for its id at the provider) is made by the first call and takes the
-- state of each snapshot: the reason, the status, when the evidence is due, the evidence and the
-- count of its submissions, whether the payment can still be refunded; closedAt is set once, when the
-- status ends the dispute (warning_closed, won, lost, prevented), to the time the provider gives or
-- to the time of the database. A snapshot older than the state kept is stale and changes nothing of
-- the row nor of the hold: its step is earlier (warning_needs_response, warning_under_review,
-- needs_response, under_review, then the ends), or it is the same step with fewer submissions, or
-- the dispute kept has ended and the snapshot names another status (an end is final).
-- Every balance transaction of the dispute is a line of the money journal, once for its id
-- (balanceTxId), from any snapshot, stale or not: below 0 money.dispute_withdrawn, above 0
-- money.dispute_reinstated, nothing for 0; the amount without the fee of the provider (the fee is
-- not money of the order), with the dispute, the order, the buyer and the payment, no actor.
-- An open dispute of the payment of an order that waits to be sent (paid) holds the order (the hold
-- dispute with the id of the row), made sure of at every call that is not stale; its end lets the
-- order go. A dispute of a late payment, or of an order already sent, holds nothing. A lost dispute
-- of the payment of an order not sent shares what the bank took among its items and its delivery
-- (share_money_line_in): the statement the system makes to cancel it is paid by that money; so
-- does one of an order the shop cancelled before it was sent (no current send) while a statement of
-- it waits (not closed). A line that is all of the payment with no other money before it is shared
-- so whatever the order is (money_line_is_whole). Of an order sent, or cancelled with its statements
-- over (the buyer had the money back), the other lines wait for root to say what they were for
-- (decide_money_use). A dispute of a late payment shares nothing.
-- The answer is { foreign, id, created, stale, status, open, drafted, late, orderId, userId,
-- orderStatus, held, lineIds, withdrawn, returnId }: the state kept after the call; held, the order
-- is held by this dispute; lineIds, the lines this call wrote, ascending; withdrawn, what the dispute
-- took less what it gave back (text, two decimals); shared, every line of what the bank took is
-- decided; covered, the rows of open statements this call paid at once with the shares
-- ([{ returnId, itemIds }], write_money_use), for the mails of the app.
CREATE OR REPLACE FUNCTION cartlify.sync_payment_dispute (
  p_provider cartlify."PaymentProvider",
  p_provider_dispute_id text,
  p_payment_id text,
  p_status cartlify."DisputeStatus",
  p_reason text,
  p_due_by timestamp,
  p_has_evidence boolean,
  p_submission_count integer,
  p_is_refundable boolean,
  p_opened_at timestamp,
  p_closed_at timestamp,
  p_transactions jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now      timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_txs      jsonb := CASE
    WHEN p_transactions IS NULL OR jsonb_typeof(p_transactions) = 'null' THEN '[]'::jsonb
    ELSE p_transactions
  END;
  v_count    integer := COALESCE(p_submission_count, 0);
  v_ended    boolean := p_status IN ('warning_closed', 'won', 'lost', 'prevented');
  v_step     integer := CASE p_status
    WHEN 'warning_needs_response' THEN 1
    WHEN 'warning_under_review' THEN 2
    WHEN 'needs_response' THEN 3
    WHEN 'under_review' THEN 4
    ELSE 5
  END;
  v_late     boolean := false;
  v_order_id integer;
  v_user_id  integer;
  v_currency text;
  v_kept     record;
  v_id       integer;
  v_created  boolean := false;
  v_stale    boolean := false;
  v_state    record;
  v_open     boolean;
  v_tx       jsonb;
  v_amount   numeric;
  v_line_ids integer[] := ARRAY[]::integer[];
  v_target   integer;
  v_shared   jsonb;
  v_covered  jsonb := '[]'::jsonb;
  v_unsent   boolean;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF p_provider IS NULL OR COALESCE(btrim(p_provider_dispute_id), '') = '' OR COALESCE(btrim(p_payment_id), '') = ''
     OR p_status IS NULL OR p_opened_at IS NULL OR v_count < 0 OR char_length(p_reason) > 60
     OR jsonb_typeof(v_txs) <> 'array' THEN
    RAISE EXCEPTION 'DISPUTE_INVALID';
  END IF;

  -- each step of the check is a case of its own: an amount is read as a number only once it is one
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_txs) AS e (value)
    WHERE CASE
      WHEN jsonb_typeof(e.value) <> 'object' THEN true
      WHEN jsonb_typeof(e.value -> 'id') IS DISTINCT FROM 'string' OR btrim(e.value ->> 'id') = '' THEN true
      WHEN jsonb_typeof(e.value -> 'amount') IS DISTINCT FROM 'number' THEN true
      WHEN abs((e.value ->> 'amount')::numeric) > 99999999.99
        OR (e.value ->> 'amount')::numeric <> round((e.value ->> 'amount')::numeric, cartlify.money_digits()) THEN true
      WHEN jsonb_typeof(e.value -> 'currency') IS NULL OR jsonb_typeof(e.value -> 'currency') = 'null' THEN false
      ELSE jsonb_typeof(e.value -> 'currency') <> 'string' OR (e.value ->> 'currency') !~ '^[A-Za-z]{3}$'
    END
  ) THEN
    RAISE EXCEPTION 'DISPUTE_INVALID';
  END IF;

  -- the changes of the money of one payment go one after another
  PERFORM cartlify.lock_money_payment (p_payment_id);

  SELECT o.id, o."userId" INTO v_order_id, v_user_id FROM cartlify.orders AS o WHERE o."paymentId" = p_payment_id;

  IF v_order_id IS NULL THEN
    SELECT l."orderId", l."userId", l.currency
    INTO v_order_id, v_user_id, v_currency
    FROM cartlify.money_log AS l
    WHERE l.event = 'money.late_payment' AND l."paymentId" = p_payment_id;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('foreign', true);
    END IF;

    v_late := true;
  ELSE
    -- the order and its statements, in the order every change of a statement locks them: the hold
    -- and the lines tied to a statement change below
    PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;
    PERFORM 1 FROM cartlify.returns AS r WHERE r."orderId" = v_order_id ORDER BY r.id FOR UPDATE;
  END IF;

  SELECT d.id, d."paymentId", d.status::text AS status, d."submissionCount",
         CASE d.status
           WHEN 'warning_needs_response' THEN 1
           WHEN 'warning_under_review' THEN 2
           WHEN 'needs_response' THEN 3
           WHEN 'under_review' THEN 4
           ELSE 5
         END AS step
  INTO v_kept
  FROM cartlify.payment_disputes AS d
  WHERE d."providerDisputeId" = p_provider_dispute_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO cartlify.payment_disputes (
      provider, "providerDisputeId", "paymentId", "orderId", "userId", reason, status, "evidenceDueBy",
      "hasEvidence", "submissionCount", "isChargeRefundable", "openedAt", "closedAt",
      "createdAt", "updatedAt"
    )
    VALUES (
      p_provider, p_provider_dispute_id, p_payment_id, v_order_id, v_user_id, p_reason, p_status, p_due_by,
      COALESCE(p_has_evidence, false), v_count, COALESCE(p_is_refundable, false), p_opened_at,
      CASE WHEN v_ended THEN COALESCE(p_closed_at, v_now) END, v_now, v_now
    )
    RETURNING id INTO v_id;

    v_created := true;
  ELSE
    -- a dispute belongs to one payment at the provider
    IF v_kept."paymentId" <> p_payment_id THEN
      RAISE EXCEPTION 'DISPUTE_INVALID';
    END IF;

    v_id := v_kept.id;
    v_stale := (v_kept.step = 5 AND p_status::text <> v_kept.status)
      OR v_step < v_kept.step
      OR (v_step = v_kept.step AND v_count < v_kept."submissionCount");

    IF NOT v_stale THEN
      UPDATE cartlify.payment_disputes AS d
      SET "orderId" = v_order_id,
          "userId" = v_user_id,
          reason = p_reason,
          status = p_status,
          "evidenceDueBy" = p_due_by,
          "hasEvidence" = COALESCE(p_has_evidence, false),
          "submissionCount" = v_count,
          "isChargeRefundable" = COALESCE(p_is_refundable, false),
          "closedAt" = CASE WHEN v_ended THEN COALESCE(d."closedAt", p_closed_at, v_now) END,
          "updatedAt" = v_now
      WHERE d.id = v_id;
    END IF;
  END IF;

  -- the money the bank moved, a line for each balance transaction, once
  FOR v_tx IN SELECT e.value FROM jsonb_array_elements(v_txs) AS e (value) LOOP
    v_amount := (v_tx ->> 'amount')::numeric;

    CONTINUE WHEN v_amount = 0 OR EXISTS (
      SELECT 1 FROM cartlify.money_log AS l WHERE l."balanceTxId" = v_tx ->> 'id'
    );

    v_line_ids := v_line_ids || cartlify.log_money_change (
      jsonb_build_object(
        'event', CASE WHEN v_amount < 0 THEN 'money.dispute_withdrawn' ELSE 'money.dispute_reinstated' END,
        'purpose', 'dispute',
        'part', 'whole',
        'amount', v_amount,
        'currency', COALESCE(v_tx ->> 'currency', v_currency),
        'orderId', v_order_id,
        'userId', v_user_id,
        'disputeId', v_id,
        'provider', p_provider,
        'paymentId', p_payment_id,
        'balanceTxId', v_tx ->> 'id'
      )
    );
  END LOOP;

  SELECT d.status::text AS status, d."draftedAt" IS NOT NULL AS drafted
  INTO v_state
  FROM cartlify.payment_disputes AS d
  WHERE d.id = v_id;

  v_open := v_state.status NOT IN ('warning_closed', 'won', 'lost', 'prevented');

  -- the hold of an order that waits to be sent: while the dispute is open, and once it is lost
  -- until the order is cancelled (the system cancels it next, and the cancel takes the holds away:
  -- the buyer has the money of the bank, the goods are not to go)
  IF NOT v_late AND NOT v_stale THEN
    IF v_open THEN
      PERFORM cartlify.add_order_hold (v_order_id, 'dispute', to_jsonb(v_id));
    ELSIF v_state.status = 'lost' AND EXISTS (
      SELECT 1 FROM cartlify.orders AS o
      WHERE o.id = v_order_id AND o.status = 'paid'
        -- a paid order the carrier took a parcel of is a sent one: the system does not cancel it
        AND cartlify.order_goods_on_shelf (o.id, o.status)
    ) THEN
      PERFORM cartlify.add_order_hold (v_order_id, 'dispute', to_jsonb(v_id));
    ELSE
      PERFORM cartlify.remove_order_hold (v_order_id, 'dispute', to_jsonb(v_id));
    END IF;
  END IF;

  -- what the bank gave the buyer of a lost dispute of an order not sent is shared among its items and
  -- its delivery (the system cancels the order, or the shop did and its statement waits for money),
  -- and so is a line that is all of the payment with no other money before it, whatever the order is
  -- (money_line_is_whole); any other line of an order sent waits for root to say what it was for
  -- (decide_money_use), and the transfers of the order wait with it
  IF NOT v_late AND v_state.status = 'lost' THEN
    -- not sent: a paid order no carrier took a parcel of, or a cancelled one that never left (a
    -- parcel only made, or voided, is no send)
    v_unsent := (
        (SELECT o.status FROM cartlify.orders AS o WHERE o.id = v_order_id) = 'paid'
        AND cartlify.order_goods_on_shelf (v_order_id, 'paid')
      )
      OR (
        (SELECT o.status FROM cartlify.orders AS o WHERE o.id = v_order_id) = 'cancelled'
        AND NOT EXISTS (
          SELECT 1 FROM cartlify.order_shipments AS sh
          WHERE sh."orderId" = v_order_id AND sh."returnId" IS NULL
            AND sh.state NOT IN ('created', 'void_pending', 'voided')
        )
        AND EXISTS (SELECT 1 FROM cartlify.returns AS r WHERE r."orderId" = v_order_id AND r."closedAt" IS NULL)
      );

    FOR v_target IN
      SELECT l.id FROM cartlify.money_log AS l
      WHERE l."disputeId" = v_id AND l.event = 'money.dispute_withdrawn' AND l."moneyUse" IS NULL
      ORDER BY l.id
    LOOP
      CONTINUE WHEN NOT (v_unsent OR cartlify.money_line_is_whole (v_target));
      v_shared := cartlify.share_money_line_in (v_target);
      v_covered := v_covered || COALESCE(v_shared -> 'covered', '[]'::jsonb);
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'foreign', false,
    'id', v_id,
    'created', v_created,
    'stale', v_stale,
    'status', v_state.status,
    'open', v_open,
    'drafted', v_state.drafted,
    'late', v_late,
    'orderId', v_order_id,
    'userId', v_user_id,
    'orderStatus', (SELECT o.status::text FROM cartlify.orders AS o WHERE o.id = v_order_id),
    'held', NOT v_late AND COALESCE(
      (
        SELECT o.holds @> jsonb_build_array(jsonb_build_object('reason', 'dispute', 'ref', v_id))
        FROM cartlify.orders AS o
        WHERE o.id = v_order_id
      ),
      false
    ),
    'lineIds', to_jsonb(v_line_ids),
    'withdrawn', to_char(
      COALESCE((SELECT -SUM(l.amount) FROM cartlify.money_log AS l WHERE l."disputeId" = v_id), 0),
      'FM99999999990.00'
    ),
    'shared', COALESCE(
      (SELECT bool_and(l."moneyUse" IS NOT NULL) FROM cartlify.money_log AS l
       WHERE l."disputeId" = v_id AND l.event = 'money.dispute_withdrawn'),
      false
    ),
    'covered', v_covered
  );
END;
$$;

-- The app put its draft of the evidence of a dispute at the provider (a person submits it in the
-- dashboard): draftedAt takes the time of the database, once. The system only (MONEY_FORBIDDEN);
-- DISPUTE_NOT_FOUND for a dispute there is not. The answer is { id, changed }: changed is false when
-- the draft was marked before.
CREATE OR REPLACE FUNCTION cartlify.mark_dispute_drafted (p_dispute_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now     timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_changed boolean;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  PERFORM 1 FROM cartlify.payment_disputes AS d WHERE d.id = p_dispute_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DISPUTE_NOT_FOUND';
  END IF;

  UPDATE cartlify.payment_disputes AS d
  SET "draftedAt" = v_now, "updatedAt" = v_now
  WHERE d.id = p_dispute_id AND d."draftedAt" IS NULL;

  v_changed := FOUND;

  RETURN jsonb_build_object('id', p_dispute_id, 'changed', v_changed);
END;
$$;

-- The provider reviews a payment (a rule of its checks of fraud, the event review.opened): the order
-- of the payment, while it waits to be sent (paid), is held until the review is over (the hold
-- payment_review with the id of the review, once for a review however often its event comes). An
-- order already sent or cancelled is not held. The system only (ORDER_HOLD_FORBIDDEN);
-- ORDER_HOLD_INVALID for a blank payment or review. The answer is { found, orderId, userId, status,
-- added, firstCheck }: found is false (and nothing else is said) for a payment of no order; added,
-- the hold was put by this call; firstCheck, it is the first hold of the order for a warning or a
-- review (the buyer is mailed once that the payment is checked, not for every warning or review).
CREATE OR REPLACE FUNCTION cartlify.hold_payment_review (p_payment_id text, p_review_id text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order   record;
  v_checked boolean;
  v_added   boolean;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'ORDER_HOLD_FORBIDDEN';
  END IF;

  IF COALESCE(btrim(p_payment_id), '') = '' OR COALESCE(btrim(p_review_id), '') = '' THEN
    RAISE EXCEPTION 'ORDER_HOLD_INVALID';
  END IF;

  SELECT o.id, o."userId", o.status::text AS status, o.holds
  INTO v_order
  FROM cartlify.orders AS o
  WHERE o."paymentId" = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  v_checked := jsonb_path_exists(
    v_order.holds, '$[*] ? (@.reason == "fraud_warning" || @.reason == "payment_review")'
  );
  v_added := cartlify.add_order_hold (v_order.id, 'payment_review', to_jsonb(p_review_id));

  RETURN jsonb_build_object(
    'found', true,
    'orderId', v_order.id,
    'userId', v_order."userId",
    'status', v_order.status,
    'added', v_added,
    'firstCheck', v_added AND NOT v_checked
  );
END;
$$;

-- The review of a payment by the provider is over (review.closed): its hold goes, the other holds of
-- the order stay. The system only (ORDER_HOLD_FORBIDDEN); ORDER_HOLD_INVALID for a blank payment or
-- review. The answer is { found, orderId, removed, held }: found is false for a payment of no order;
-- removed, the hold went with this call; held, something still holds the order.
CREATE OR REPLACE FUNCTION cartlify.release_payment_review (p_payment_id text, p_review_id text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_removed  boolean;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'ORDER_HOLD_FORBIDDEN';
  END IF;

  IF COALESCE(btrim(p_payment_id), '') = '' OR COALESCE(btrim(p_review_id), '') = '' THEN
    RAISE EXCEPTION 'ORDER_HOLD_INVALID';
  END IF;

  SELECT o.id INTO v_order_id FROM cartlify.orders AS o WHERE o."paymentId" = p_payment_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  v_removed := cartlify.remove_order_hold (v_order_id, 'payment_review', to_jsonb(p_review_id));

  RETURN jsonb_build_object(
    'found', true,
    'orderId', v_order_id,
    'removed', v_removed,
    'held', (SELECT jsonb_array_length(o.holds) > 0 FROM cartlify.orders AS o WHERE o.id = v_order_id)
  );
END;
$$;

-- The provider warns early that a payment may be fraud (radar.early_fraud_warning): an order that
-- waits to be sent (paid) is held until root decides (the hold fraud_warning with the id of the
-- warning, once for a warning); an order already shipped or delivered is not held (a hold would keep
-- it from being delivered): fraudWarnedAt takes the time of the database once, for the alert (a later
-- warning keeps the first time); an order of any other status is left as it is. The system only
-- (ORDER_HOLD_FORBIDDEN); ORDER_HOLD_INVALID for a blank payment or warning. The answer is { found,
-- orderId, userId, status, added, warned, firstCheck }: warned, this call set fraudWarnedAt; the
-- rest as hold_payment_review. A warning root decided on (orders.fraudDecided) holds and marks
-- nothing again.
CREATE OR REPLACE FUNCTION cartlify.hold_fraud_warning (p_payment_id text, p_warning_id text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order   record;
  v_checked boolean;
  v_added   boolean := false;
  v_warned  boolean := false;
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'ORDER_HOLD_FORBIDDEN';
  END IF;

  IF COALESCE(btrim(p_payment_id), '') = '' OR COALESCE(btrim(p_warning_id), '') = '' THEN
    RAISE EXCEPTION 'ORDER_HOLD_INVALID';
  END IF;

  SELECT o.id, o."userId", o.status::text AS status, o.holds
  INTO v_order
  FROM cartlify.orders AS o
  WHERE o."paymentId" = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false);
  END IF;

  v_checked := jsonb_path_exists(
    v_order.holds, '$[*] ? (@.reason == "fraud_warning" || @.reason == "payment_review")'
  );

  -- root decided on this warning already (decide_order_hold): told again or updated, it holds and
  -- marks nothing. A warning that came while the order was sent left only its mark (fraudWarnedAt),
  -- and root decided on the mark after the step back: the provider gives a payment one early
  -- warning, so the mark decided on is that warning
  IF EXISTS (
    SELECT 1 FROM cartlify.orders AS o
    WHERE o.id = v_order.id
      AND (
        o."fraudDecided" @> jsonb_build_array(to_jsonb(p_warning_id))
        OR (o."fraudWarnedAt" IS NOT NULL
            AND o."fraudDecided" @> jsonb_build_array(to_jsonb(o."fraudWarnedAt")))
      )
  ) THEN
    NULL;
  ELSIF v_order.status = 'paid' THEN
    v_added := cartlify.add_order_hold (v_order.id, 'fraud_warning', to_jsonb(p_warning_id));
  ELSIF v_order.status IN ('shipped', 'delivered') THEN
    UPDATE cartlify.orders AS o
    SET "fraudWarnedAt" = (now() AT TIME ZONE 'UTC')::timestamp(3)
    WHERE o.id = v_order.id AND o."fraudWarnedAt" IS NULL;

    v_warned := FOUND;
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'orderId', v_order.id,
    'userId', v_order."userId",
    'status', v_order.status,
    'added', v_added,
    'warned', v_warned,
    'firstCheck', v_added AND NOT v_checked
  );
END;
$$;

-- Root decides on what holds an order back that is root's to decide: hand_refund (refunds made by
-- hand in the dashboard of the provider of its payment) or fraud_warning (an early warning of fraud
-- of the provider); a dispute and a review are let go by the system as the provider ends them. ship
-- lets the order be sent: the refunds by hand of the order that wait for root (not decided, not
-- failed) become compensation (the shop gave the money for something the app does not follow;
-- money for goods is decided before, decide_money_use). cancel: they are shared among the items and
-- the delivery by their sums (share_money_line_in), money the buyer has back of the goods: the
-- statement of the cancel the app makes in the same transaction is paid by it. A warning is
-- let go and kept in orders.fraudDecided: the statement and the transfer of a cancel are the app's. A refund by hand decided
-- before, or one that failed, is left as it is. Every hold of the reason goes, the other reasons
-- stay. Root or an admin root allowed to handle the money (money_manager), with an account, only (ORDER_HOLD_FORBIDDEN, the system too). ORDER_HOLD_DECISION_INVALID
-- for a reason or a decision that is none of these; ORDER_HOLD_NOTE_REQUIRED for a note that is
-- blank or longer than 500 (it goes with the decision into the journal of the admins);
-- ORDER_HOLD_NOT_FOUND for an order there is not or that the reason does not hold. The answer is
-- { orderId, reason, decision, moneyLogIds, held, note }: moneyLogIds, the refunds by hand this call
-- decided, ascending; held, something still holds the order; note, trimmed.
CREATE OR REPLACE FUNCTION cartlify.decide_order_hold (
  p_order_id integer,
  p_reason text,
  p_decision text,
  p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_note       text := btrim(p_note);
  v_payment_id text;
  v_holds      jsonb;
  v_ids        integer[] := ARRAY[]::integer[];
  v_line       integer;
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'ORDER_HOLD_FORBIDDEN';
  END IF;

  IF p_reason IS NULL OR p_reason NOT IN ('hand_refund', 'fraud_warning')
     OR p_decision IS NULL OR p_decision NOT IN ('ship', 'cancel') THEN
    RAISE EXCEPTION 'ORDER_HOLD_DECISION_INVALID';
  END IF;

  IF v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'ORDER_HOLD_NOTE_REQUIRED';
  END IF;

  SELECT o."paymentId" INTO v_payment_id FROM cartlify.orders AS o WHERE o.id = p_order_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_HOLD_NOT_FOUND';
  END IF;

  -- the refunds of the payment first, then the order, as every change of the money of a payment
  IF v_payment_id IS NOT NULL THEN
    PERFORM cartlify.lock_money_payment (v_payment_id);
  END IF;

  SELECT o.holds INTO v_holds FROM cartlify.orders AS o WHERE o.id = p_order_id FOR UPDATE;

  IF NOT jsonb_path_exists(v_holds, '$[*] ? (@.reason == $r)', jsonb_build_object('r', p_reason)) THEN
    RAISE EXCEPTION 'ORDER_HOLD_NOT_FOUND';
  END IF;

  IF p_reason = 'hand_refund' THEN
    SELECT COALESCE(array_agg(l.id ORDER BY l.id), ARRAY[]::integer[])
    INTO v_ids
    FROM cartlify.money_log AS l
    WHERE l."paymentId" = v_payment_id
      AND l.purpose = 'hand'
      AND cartlify.money_line_decided_later (l)
      AND l."moneyUse" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      );

    IF p_decision = 'ship' THEN
      UPDATE cartlify.money_log AS l SET "moneyUse" = 'compensation', meta = '[]'::jsonb WHERE l.id = ANY (v_ids);
    ELSE
      FOR v_line IN SELECT unnest(v_ids) LOOP
        PERFORM cartlify.share_money_line_in (v_line);
      END LOOP;
    END IF;
  END IF;

  -- the warnings root decided on stay with the order: told again they hold it no more
  -- (hold_fraud_warning, orders_hold_again)
  IF p_reason = 'fraud_warning' THEN
    UPDATE cartlify.orders AS o
    SET "fraudDecided" = o."fraudDecided" || (
      SELECT COALESCE(jsonb_agg(h.value -> 'ref' ORDER BY h.n), '[]'::jsonb)
      FROM jsonb_array_elements(o.holds) WITH ORDINALITY AS h (value, n)
      WHERE h.value ->> 'reason' = 'fraud_warning'
    )
    WHERE o.id = p_order_id;
  END IF;

  PERFORM cartlify.remove_order_hold (p_order_id, p_reason, NULL);

  RETURN jsonb_build_object(
    'orderId', p_order_id,
    'reason', p_reason,
    'decision', p_decision,
    'moneyLogIds', to_jsonb(v_ids),
    'held', (SELECT jsonb_array_length(o.holds) > 0 FROM cartlify.orders AS o WHERE o.id = p_order_id),
    'note', v_note
  );
END;
$$;

-- What a decision of root gives the rows of statements that wait for their money: the units of the
-- rows of its items whose goods are in (on the shelf, written off, lost) and whose money is owed are
-- marked as paid by money already with the buyer ("paidUnits"; the rows that came first first, as many
-- as the shares of the item have units left, money_item_units_left), and a row it pays all of is
-- refunded at once with the delivery that goes with them when its shares cover it
-- (return_settle_paid_rows). A row whose goods are still on
-- their way is marked at the reception. Nothing is asked of the provider. Each statement marked or
-- paid gets one line of the journal (return.money_covered). The answer is a list of
-- { returnId, itemIds }: the rows refunded. Internal step.
CREATE OR REPLACE FUNCTION cartlify.cover_open_statements (p_order_id integer) RETURNS jsonb LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row       record;
  v_units     integer;
  v_settled   integer[];
  v_statement record;
  v_covered   jsonb := '[]'::jsonb;
  v_marked    jsonb := '{}'::jsonb;
BEGIN
  FOR v_row IN
    SELECT i.id, i."orderItemId", i.quantity, i."paidUnits"
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id
      AND r."closedAt" IS NULL
      AND (r.source <> 'form_manual' OR r."acceptedAt" IS NOT NULL)
      AND i.money IN ('not_refunded', 'failed')
      AND i.goods IN ('to_stock', 'written_off', 'lost')
      AND i."paidUnits" < i.quantity
    ORDER BY COALESCE(i."goodsSetAt", i."createdAt"), r."createdAt", r.id, i.id
  LOOP
    v_units := LEAST(v_row.quantity - v_row."paidUnits", cartlify.money_item_units_left (p_order_id, v_row."orderItemId"));
    CONTINUE WHEN v_units <= 0;
    UPDATE cartlify.return_items AS i
    SET "paidUnits" = i."paidUnits" + v_units
    WHERE i.id = v_row.id;
    v_marked := v_marked || jsonb_build_object(v_row.id::text, v_units);
  END LOOP;
  v_settled := cartlify.return_settle_paid_rows (p_order_id, v_marked);
  FOR v_statement IN
    SELECT i."returnId" AS id, array_agg(i.id ORDER BY i.id) AS ids
    FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_settled)
    GROUP BY i."returnId"
    ORDER BY i."returnId"
  LOOP
    v_covered := v_covered || jsonb_build_array(jsonb_build_object('returnId', v_statement.id, 'itemIds', to_jsonb(v_statement.ids)));
  END LOOP;
  RETURN v_covered;
END;
$$;

-- Writes what a line of money given back by hand (money.refund, purpose hand) or taken by a bank
-- (money.dispute_withdrawn) of an order was for (the callers checked who), and writes it again
-- while nothing took its shares (a row of a statement its marks paid, return_row_shares; money the
-- buyer gave back, a share root gave up: a line that names it), MONEY_DECISION_DONE
-- once one did and for a line that failed; the new split takes the place of the old one: p_items,
-- a list of { orderItemId, quantity, amount } (items of the order, units of it, a sum to the cent
-- above 0: MONEY_DECISION_INVALID; never more than the units cost, the decisions of the order
-- together, the old shares of this line not counted: MONEY_DECISION_EXCEEDS), and p_delivery (0 or
-- more, not more than the delivery the order paid with the other decisions). The items and the delivery together are at most the line
-- (MONEY_DECISION_EXCEEDS). Only a line of the payment of its order (MONEY_DECISION_NOT_FOUND
-- otherwise): a refund made by hand of a payment the order could not take is no money of its goods.
-- What a bank took is decided once its dispute is lost (MONEY_DECISION_DISPUTE_NOT_LOST): until
-- then the bank holds the money and gives it back when the shop wins. The meta of the line keeps each item with the copy of its price
-- ({ orderItemId, productId, variantId, quantity, unitPrice, amount }) and the delivery
-- ({ delivery }); moneyUse: goods when all of the line went so, else what the rest was:
-- compensation for money given back by hand, loss for what a bank took. A hold of the refund goes.
-- Then the rows of the open statements of the order that the shares cover all of get their money at
-- once (cover_open_statements). With p_cut_paid (a decision of root, decide_money_use) the split is
-- bounded the way the rule of the system is (share_money_line_in): what the statements of the order
-- paid of an item or of the delivery with money of their own (money_item_statements_paid: a transfer
-- on its way or sent, money sent outside the app) is the buyer's already, so the part of a sum over
-- what is left of it goes to the rest (a compensation, a loss) and an item left with nothing is not
-- written; MONEY_DECISION_EXCEEDS still refuses a sum over the price with the other decisions.
-- Returns { moneyLogId, orderId, use, distributed, rest, covered: [{ returnId, itemIds }], previous },
-- previous the split it took the place of ({ use, items: [{ orderItemId, quantity, amount }],
-- delivery }), null the first time. Internal step.
-- the signature before 02.12.2026 (without p_cut_paid): a temporary removal, gone once dev and prod
-- check green
DROP FUNCTION IF EXISTS cartlify.write_money_use (integer, jsonb, numeric);

CREATE OR REPLACE FUNCTION cartlify.write_money_use (
  p_money_log_id integer,
  p_items jsonb,
  p_delivery numeric,
  p_cut_paid boolean DEFAULT false
) RETURNS jsonb LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_line      record;
  v_item      jsonb;
  v_of        record;
  v_meta      jsonb := '[]'::jsonb;
  v_sum       numeric := 0;
  v_delivery  numeric := COALESCE(p_delivery, 0);
  v_price     numeric;
  v_given     numeric;
  v_amount    numeric;
  v_quantity  integer;
  v_use       cartlify."MoneyUse";
  v_covered   jsonb;
  v_previous  jsonb;
BEGIN
  SELECT l.id, l."orderId", l."userId", l.purpose, l.event, -l.amount AS amount, l."moneyUse", l.meta,
         l.provider, l."paymentId", l."disputeId", l."coversId"
  INTO v_line
  FROM cartlify.money_log AS l
  WHERE l.id = p_money_log_id
  FOR UPDATE;

  IF NOT FOUND OR v_line."orderId" IS NULL
     OR NOT (
       (v_line.event = 'money.refund' AND v_line.purpose = 'hand')
       OR v_line.event = 'money.dispute_withdrawn'
       -- the money root sent another way for a refund made by hand that failed undecided
       OR (
         v_line.event = 'money.outside' AND v_line.purpose = 'hand'
         AND EXISTS (
           SELECT 1 FROM cartlify.money_log AS r WHERE r.id = v_line."coversId" AND r."moneyUse" IS NULL
         )
       )
     )
     OR v_line."paymentId" IS DISTINCT FROM (
       SELECT o."paymentId" FROM cartlify.orders AS o WHERE o.id = v_line."orderId"
     ) THEN
    RAISE EXCEPTION 'MONEY_DECISION_NOT_FOUND';
  END IF;

  -- the bank holds what it took while the dispute goes on, and gives it back when the shop wins
  IF v_line.event = 'money.dispute_withdrawn' AND NOT EXISTS (
    SELECT 1 FROM cartlify.payment_disputes AS d WHERE d.id = v_line."disputeId" AND d.status = 'lost'
  ) THEN
    RAISE EXCEPTION 'MONEY_DECISION_DISPUTE_NOT_LOST';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = v_line.id
  ) OR (
    (v_line."moneyUse" IS NOT NULL OR v_line.meta IS NOT NULL)
    AND EXISTS (
      SELECT 1 FROM cartlify.money_log AS u WHERE u."coversId" = v_line.id AND u.event <> 'money.refund_failed'
    )
  ) OR EXISTS (
    SELECT 1 FROM cartlify.return_row_shares (v_line."orderId") AS sh WHERE sh.source_id = v_line.id
  ) THEN
    RAISE EXCEPTION 'MONEY_DECISION_DONE';
  END IF;

  -- the split this one takes the place of
  IF v_line."moneyUse" IS NOT NULL THEN
    v_previous := jsonb_build_object(
      'use', v_line."moneyUse"::text,
      'items', COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object(
              'orderItemId', m.value -> 'orderItemId',
              'quantity', m.value -> 'quantity',
              'amount', m.value -> 'amount'
            )
            ORDER BY m.ordinality
          )
          FROM jsonb_array_elements(COALESCE(v_line.meta, '[]'::jsonb)) WITH ORDINALITY AS m (value, ordinality)
          WHERE m.value ? 'orderItemId'
        ),
        '[]'::jsonb
      ),
      'delivery', COALESCE(
        (
          SELECT (m.value ->> 'delivery')::numeric
          FROM jsonb_array_elements(COALESCE(v_line.meta, '[]'::jsonb)) AS m (value)
          WHERE m.value ? 'delivery'
        ),
        0
      )
    );
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
     OR v_delivery < 0 OR v_delivery <> round(v_delivery, cartlify.money_digits()) THEN
    RAISE EXCEPTION 'MONEY_DECISION_INVALID';
  END IF;

  FOR v_item IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item -> 'orderItemId') IS DISTINCT FROM 'number'
       OR (v_item ->> 'orderItemId') !~ '^[1-9][0-9]{0,9}$'
       OR jsonb_typeof(v_item -> 'quantity') IS DISTINCT FROM 'number'
       OR (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,8}$'
       OR jsonb_typeof(v_item -> 'amount') IS DISTINCT FROM 'number'
       OR (v_item ->> 'amount')::numeric <= 0
       OR (v_item ->> 'amount')::numeric <> round((v_item ->> 'amount')::numeric, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'MONEY_DECISION_INVALID';
    END IF;

    SELECT oi.id, oi."productId", oi."variantId", oi."unitPrice", oi.quantity
    INTO v_of
    FROM cartlify.order_items AS oi
    WHERE oi.id = (v_item ->> 'orderItemId')::bigint AND oi."orderId" = v_line."orderId";

    v_quantity := (v_item ->> 'quantity')::integer;
    v_amount := (v_item ->> 'amount')::numeric;

    IF NOT FOUND OR v_quantity > v_of.quantity THEN
      RAISE EXCEPTION 'MONEY_DECISION_INVALID';
    END IF;

    -- never more than the units cost, and with the other decisions never more than the item cost
    -- (the old shares of this line are the ones it replaces)
    SELECT COALESCE(SUM(s.amount), 0) INTO v_given
    FROM cartlify.money_shares_of_order (v_line."orderId") AS s
    WHERE s.order_item_id = v_of.id AND s.source_id <> v_line.id;

    v_given := v_given + COALESCE(
      (
        SELECT SUM((m.value ->> 'amount')::numeric)
        FROM jsonb_array_elements(v_meta) AS m (value)
        WHERE (m.value ->> 'orderItemId')::integer = v_of.id
      ),
      0
    );

    IF v_amount > v_of."unitPrice" * v_quantity OR v_given + v_amount > v_of."unitPrice" * v_of.quantity THEN
      RAISE EXCEPTION 'MONEY_DECISION_EXCEEDS';
    END IF;

    -- a decision of root: what the statements paid of the item is the buyer's already, the part of
    -- the sum over what is left goes to the rest
    IF p_cut_paid THEN
      v_amount := LEAST(
        v_amount,
        GREATEST(
          v_of."unitPrice" * v_of.quantity - v_given
            - cartlify.money_item_statements_paid (v_line."orderId", v_of.id),
          0
        )
      );
    END IF;

    IF v_amount > 0 THEN
      v_meta := v_meta || jsonb_build_array(
        jsonb_build_object(
          'orderItemId', v_of.id, 'productId', v_of."productId", 'variantId', v_of."variantId",
          'quantity', v_quantity, 'unitPrice', v_of."unitPrice", 'amount', v_amount,
          'at', (now() AT TIME ZONE 'UTC')::timestamp(3)
        )
      );
      v_sum := v_sum + v_amount;
    END IF;
  END LOOP;

  IF v_delivery > 0 THEN
    SELECT COALESCE(d.price, 0) INTO v_price FROM cartlify.order_deliveries AS d WHERE d."orderId" = v_line."orderId";

    SELECT COALESCE(SUM(s.amount), 0) INTO v_given
    FROM cartlify.money_shares_of_order (v_line."orderId") AS s
    WHERE s.order_item_id IS NULL AND s.source_id <> v_line.id;

    IF v_delivery + v_given > COALESCE(v_price, 0) THEN
      RAISE EXCEPTION 'MONEY_DECISION_EXCEEDS';
    END IF;

    -- the same bound for the delivery
    IF p_cut_paid THEN
      v_delivery := LEAST(
        v_delivery,
        GREATEST(
          COALESCE(v_price, 0) - v_given
            - cartlify.money_item_statements_paid (v_line."orderId", NULL),
          0
        )
      );
    END IF;
  END IF;

  IF v_delivery > 0 THEN
    v_meta := v_meta || jsonb_build_array(jsonb_build_object(
      'delivery', v_delivery, 'at', (now() AT TIME ZONE 'UTC')::timestamp(3)
    ));
    v_sum := v_sum + v_delivery;
  END IF;

  IF v_sum > v_line.amount THEN
    RAISE EXCEPTION 'MONEY_DECISION_EXCEEDS';
  END IF;

  v_use := CASE
    WHEN v_sum = v_line.amount THEN 'goods'
    WHEN v_line.purpose = 'hand' THEN 'compensation'
    ELSE 'loss'
  END;

  UPDATE cartlify.money_log AS l SET meta = v_meta, "moneyUse" = v_use WHERE l.id = v_line.id;

  IF v_line.purpose = 'hand' THEN
    PERFORM cartlify.remove_order_hold (v_line."orderId", 'hand_refund', to_jsonb(v_line.id));
  END IF;

  v_covered := cartlify.cover_open_statements (v_line."orderId");

  PERFORM cartlify.refresh_return_state (
    v_line."orderId",
    ARRAY(SELECT (c.value ->> 'returnId')::integer FROM jsonb_array_elements(v_covered) AS c ORDER BY 1)
  );

  RETURN jsonb_build_object(
    'moneyLogId', v_line.id,
    'orderId', v_line."orderId",
    'use', v_use::text,
    'distributed', to_char(v_sum, 'FM99999999990.00'),
    'rest', to_char(v_line.amount - v_sum, 'FM99999999990.00'),
    'covered', v_covered,
    'previous', v_previous
  );
END;
$$;

-- Root or an admin root allowed to handle the money (money_manager), with an account, says what a
-- line of money given back by hand in the dashboard of the provider or taken by a bank for a lost
-- dispute of an order was for (MONEY_DECISION_FORBIDDEN for anyone else, the system too): the items
-- of the order and the delivery it gave back, the rest a compensation or a loss of the shop
-- (write_money_use; again while no statement took its shares; what the statements of the order paid
-- of an item or of the delivery is not given to it again, the part over it goes to the rest). The
-- note (1 to 500,
-- MONEY_DECISION_NOTE_REQUIRED) goes with the decision into the journal of the admins. The order is
-- locked first, as every change of its money.
CREATE OR REPLACE FUNCTION cartlify.decide_money_use (
  p_money_log_id integer,
  p_items jsonb,
  p_delivery numeric,
  p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_note     text := btrim(p_note);
  v_order_id integer;
  v_payment  text;
  v_id       integer;
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'MONEY_DECISION_FORBIDDEN';
  END IF;

  -- a refund made by hand that failed and that root sent another way: what it was for is decided
  -- on the line of the money that went (money.outside names it)
  v_id := COALESCE(
    (
      SELECT x.id FROM cartlify.money_log AS x
      WHERE x.event = 'money.outside' AND x.purpose = 'hand' AND x."coversId" = p_money_log_id
    ),
    p_money_log_id
  );

  SELECT l."orderId", l."paymentId" INTO v_order_id, v_payment FROM cartlify.money_log AS l WHERE l.id = v_id;

  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'MONEY_DECISION_NOT_FOUND';
  END IF;

  IF v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'MONEY_DECISION_NOTE_REQUIRED';
  END IF;

  IF v_payment IS NOT NULL THEN
    PERFORM cartlify.lock_money_payment (v_payment);
  END IF;

  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  RETURN cartlify.write_money_use (v_id, p_items, p_delivery, true) || jsonb_build_object('note', v_note);
END;
$$;

-- Whether a line of money given back by hand or taken by a bank is all of the payment of its order
-- with no other money between the shop and the buyer on the order: its sum is what the order was paid, and the order has no line but the payment,
-- the money of its parcels (what the shop paid the carriers, what a carrier paid the shop) and this
-- one. Such a line is shared among the items and the delivery by itself (share_money_line_in),
-- whatever the state of the order; any other waits for the decision of root. Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_line_is_whole (p_money_log_id integer) RETURNS boolean LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    WHERE l.id = p_money_log_id
      AND l."orderId" IS NOT NULL
      AND cartlify.money_line_decided_later (l)
      AND -l.amount = (
        SELECT COALESCE(SUM(p.amount), 0)
        FROM cartlify.money_log AS p
        WHERE p."orderId" = l."orderId" AND p.event = 'money.payment'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM cartlify.money_log AS o
        WHERE o."orderId" = l."orderId"
          AND o.id <> l.id
          AND o.event <> 'money.payment'
          AND o.purpose <> 'shipping'
      )
  )
$$;

-- What the statements of an order paid for an item of it (the delivery with p_order_item_id NULL)
-- with money of their own: the goods of their transfers, on their way or sent, and of the money
-- sent outside the app for the rows of the item (the parts delivery for the delivery); a failure
-- gives its part back. What money already with the buyer paid of the rows is a share of a decision
-- and is counted there. Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_item_statements_paid (p_order_id integer, p_order_item_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(
    SUM(
      CASE WHEN l.event = 'money.refund_failed' THEN -1 ELSE 1 END
      * COALESCE((e.value ->> 'amount')::numeric, 0)
    ),
    0
  )
  FROM cartlify.money_log AS l
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
  ) AS e (value)
  WHERE l."orderId" = p_order_id
    AND l.purpose = 'return'
    AND l.event IN ('money.refund', 'money.refund_failed', 'money.outside')
    AND (
      (
        l.part = 'goods'
        AND p_order_item_id IS NOT NULL
        AND (e.value ->> 'returnItemId')::integer IN (
          SELECT i.id FROM cartlify.return_items AS i WHERE i."orderItemId" = p_order_item_id
        )
      )
      OR (l.part = 'delivery' AND p_order_item_id IS NULL)
    )
$$;

-- Shares a line of money given back by hand or taken by a bank among the items of its order and the
-- delivery by their sums (write_money_use): what each item and the delivery have not had from
-- other decisions nor from the statements of the order (money_item_statements_paid: that money is
-- the buyer's already, a share on top of it would pay the item twice), the line at most; the cents
-- of the rounding go to the delivery, or with no delivery to the dearest item. For the cases the decision is the shop's rule: an order cancelled
-- while the money was back (root cancels an order a refund by hand holds, a payment refunded whole
-- by hand, a lost dispute of an order not sent), and a line that is all of the payment with no other
-- money before it (money_line_is_whole). Nothing for a line decided already. Internal step.
CREATE OR REPLACE FUNCTION cartlify.share_money_line_in (p_money_log_id integer) RETURNS jsonb LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_line    record;
  v_total   numeric;
  v_base    numeric;
  v_items   jsonb := '[]'::jsonb;
  v_sum     numeric := 0;
  v_room    numeric;
  v_delivery numeric := 0;
  v_cents   numeric;
  v_dear    integer;
  v_row     record;
  v_rooms   jsonb := '[]'::jsonb;
BEGIN
  SELECT l.id, l."orderId", -l.amount AS amount, l."moneyUse" INTO v_line
  FROM cartlify.money_log AS l WHERE l.id = p_money_log_id;

  IF NOT FOUND OR v_line."moneyUse" IS NOT NULL OR v_line."orderId" IS NULL THEN
    RETURN NULL;
  END IF;

  -- what each item and the delivery still have room for: { item, price, quantity, room }
  SELECT COALESCE(jsonb_agg(x.room ORDER BY x.item NULLS LAST), '[]'::jsonb) INTO v_rooms
  FROM (
    SELECT oi.id AS item, jsonb_build_object(
      'item', oi.id, 'price', oi."unitPrice", 'quantity', oi.quantity,
      'room', oi."unitPrice" * oi.quantity - COALESCE(
        (SELECT SUM(s.amount) FROM cartlify.money_shares_of_order (v_line."orderId") AS s WHERE s.order_item_id = oi.id),
        0
      ) - cartlify.money_item_statements_paid (v_line."orderId", oi.id)
    ) AS room
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = v_line."orderId"
    UNION ALL
    SELECT NULL, jsonb_build_object(
      'item', NULL, 'price', NULL, 'quantity', NULL,
      'room', COALESCE(d.price, 0) - COALESCE(
        (SELECT SUM(s.amount) FROM cartlify.money_shares_of_order (v_line."orderId") AS s WHERE s.order_item_id IS NULL),
        0
      ) - cartlify.money_item_statements_paid (v_line."orderId", NULL)
    )
    FROM cartlify.order_deliveries AS d
    WHERE d."orderId" = v_line."orderId"
  ) AS x;

  SELECT COALESCE(SUM(GREATEST((r.value ->> 'room')::numeric, 0)), 0) INTO v_total
  FROM jsonb_array_elements(v_rooms) AS r (value);
  v_base := LEAST(v_line.amount, v_total);

  IF v_base > 0 THEN
    FOR v_row IN
      SELECT (r.value ->> 'item')::integer AS item, (r.value ->> 'quantity')::integer AS quantity,
             (r.value ->> 'room')::numeric AS room
      FROM jsonb_array_elements(v_rooms) AS r (value)
      WHERE r.value ->> 'item' IS NOT NULL AND (r.value ->> 'room')::numeric > 0
      ORDER BY 1
    LOOP
      v_room := round(v_base * v_row.room / v_total, cartlify.money_digits());
      v_items := v_items || jsonb_build_array(jsonb_build_object('orderItemId', v_row.item, 'quantity', v_row.quantity, 'amount', v_room));
      v_sum := v_sum + v_room;
    END LOOP;

    SELECT GREATEST((r.value ->> 'room')::numeric, 0) INTO v_room
    FROM jsonb_array_elements(v_rooms) AS r (value) WHERE r.value ->> 'item' IS NULL;

    IF COALESCE(v_room, 0) > 0 THEN
      -- the delivery takes what the items left, the cents of the rounding with it, never below 0
      v_delivery := GREATEST(LEAST(v_base - v_sum, v_room), 0);
    END IF;

    -- the cents the delivery did not take (no delivery, or the items rounded up past the line) go
    -- to the dearest item
    v_cents := v_base - v_sum - COALESCE(v_delivery, 0);
    IF v_cents <> 0 AND jsonb_array_length(v_items) > 0 THEN
        SELECT (r.value ->> 'item')::integer INTO v_dear
        FROM jsonb_array_elements(v_rooms) AS r (value)
        WHERE r.value ->> 'item' IS NOT NULL AND (r.value ->> 'room')::numeric > 0
        ORDER BY (r.value ->> 'price')::numeric DESC, (r.value ->> 'item')::integer LIMIT 1;
        SELECT jsonb_agg(
          CASE WHEN (e.value ->> 'orderItemId')::integer = v_dear
            THEN e.value || jsonb_build_object('amount', (e.value ->> 'amount')::numeric + v_cents)
            ELSE e.value END
          ORDER BY e.n
        )
        INTO v_items
        FROM jsonb_array_elements(v_items) WITH ORDINALITY AS e (value, n);
    END IF;
  END IF;

  -- shares of nothing are not written
  SELECT COALESCE(jsonb_agg(e.value), '[]'::jsonb) INTO v_items
  FROM jsonb_array_elements(v_items) AS e (value)
  WHERE (e.value ->> 'amount')::numeric > 0;

  RETURN cartlify.write_money_use (p_money_log_id, v_items, v_delivery);
END;
$$;

-- What would hold a pickup ready at the shop (shipped, its goods still on the shelf) were it still
-- waiting to be sent, the reasons of orders.holds each once, in this order: dispute (an open or lost
-- dispute of its payment), hand_refund (a refund made by hand of it that root has not decided on, not
-- failed), fraud_warning (a warning of fraud that came while it was ready, its mark fraudWarnedAt,
-- that root has not decided on: orders.fraudDecided). The guard of orders refuses the hand-over
-- (shipped to delivered) while the list is not empty (ORDER_ON_HOLD) and the app names the reasons
-- with the refusal; the step back to paid holds the order for them (orders_hold_again), where root
-- and the system decide as for an order that waits. A review of the provider opened on a ready pickup
-- is kept nowhere (a hold is only on a paid order) and is not here. Empty for any other order. Runs
-- with the rights of the caller: the guard asks it as the role of the update (admin and root read
-- these tables), the app for the reasons.
CREATE OR REPLACE FUNCTION cartlify.order_pickup_holds (p_order_id integer) RETURNS text[] LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(array_agg(r.reason ORDER BY r.n), ARRAY[]::text[])
  FROM cartlify.orders AS o
  CROSS JOIN LATERAL (
    VALUES
      (1, 'dispute', EXISTS (
        SELECT 1
        FROM cartlify.payment_disputes AS d
        WHERE d."paymentId" = o."paymentId"
          AND d.status NOT IN ('warning_closed', 'won', 'prevented')
      )),
      (2, 'hand_refund', EXISTS (
        SELECT 1
        FROM cartlify.money_log AS l
        WHERE l."paymentId" = o."paymentId"
          AND l.purpose = 'hand'
          AND cartlify.money_line_decided_later (l)
          AND l."moneyUse" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
          )
      )),
      (3, 'fraud_warning', o."fraudWarnedAt" IS NOT NULL
        AND NOT o."fraudDecided" @> jsonb_build_array(to_jsonb(o."fraudWarnedAt")))
  ) AS r (n, reason, held)
  WHERE o.id = p_order_id
    AND o.status = 'shipped'
    AND o."paymentId" IS NOT NULL
    AND r.held
    AND EXISTS (
      SELECT 1 FROM cartlify.order_deliveries AS dl WHERE dl."orderId" = o.id AND dl.method = 'pickup'
    )
$$;

-- A pickup an admin takes back from ready (shipped to paid; an order sent by parcels never goes back
-- to paid, its status follows them) is held again as it would have been had it waited: for each dispute of its payment that is open or lost, for each refund made by hand of it that root has not
-- decided on, and for a warning of fraud that came while it was sent (its mark fraudWarnedAt: root
-- decides on it as on the warning of an order that waits). A sent order is held by nothing, so none
-- was written then. Internal step: the trigger below.
CREATE OR REPLACE FUNCTION cartlify.orders_hold_again () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_id integer;
BEGIN
  IF NEW."paymentId" IS NULL THEN
    RETURN NULL;
  END IF;

  FOR v_id IN
    SELECT d.id
    FROM cartlify.payment_disputes AS d
    WHERE d."paymentId" = NEW."paymentId"
      -- a lost one too: the pickup is taken back, so the order is one not sent whose dispute the bank
      -- decided for the buyer, held until the system cancels it (sync_payment_dispute)
      AND d.status NOT IN ('warning_closed', 'won', 'prevented')
    ORDER BY d.id
  LOOP
    PERFORM cartlify.add_order_hold (NEW.id, 'dispute', to_jsonb(v_id));
  END LOOP;

  FOR v_id IN
    SELECT l.id
    FROM cartlify.money_log AS l
    WHERE l."paymentId" = NEW."paymentId"
      AND l.purpose = 'hand'
      AND cartlify.money_line_decided_later (l)
      AND l."moneyUse" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      )
    ORDER BY l.id
  LOOP
    PERFORM cartlify.add_order_hold (NEW.id, 'hand_refund', to_jsonb(v_id));
  END LOOP;

  -- the mark of a warning root decided on after an earlier step back holds it no more
  IF NEW."fraudWarnedAt" IS NOT NULL
     AND NOT NEW."fraudDecided" @> jsonb_build_array(to_jsonb(NEW."fraudWarnedAt")) THEN
    PERFORM cartlify.add_order_hold (NEW.id, 'fraud_warning', to_jsonb(NEW."fraudWarnedAt"));
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_hold_again ON cartlify.orders;

CREATE TRIGGER trg_orders_hold_again
AFTER UPDATE OF status ON cartlify.orders FOR EACH ROW
WHEN (OLD.status = 'shipped' AND NEW.status = 'paid')
EXECUTE FUNCTION cartlify.orders_hold_again ();

-- The system (a payment refunded whole by hand cancels its order, provider_refund) or root or an admin
-- root allowed to handle the money shares a line by the sums of the items and the delivery
-- (share_money_line_in); MONEY_DECISION_FORBIDDEN for anyone else. The answer of write_money_use, or
-- null for a line decided already.
CREATE OR REPLACE FUNCTION cartlify.share_money_line (p_money_log_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_payment  text;
BEGIN
  IF NOT (cartlify.is_system () OR (cartlify.money_manager () AND cartlify.current_actor_id () IS NOT NULL)) THEN
    RAISE EXCEPTION 'MONEY_DECISION_FORBIDDEN';
  END IF;

  SELECT l."orderId", l."paymentId" INTO v_order_id, v_payment FROM cartlify.money_log AS l WHERE l.id = p_money_log_id;

  IF v_payment IS NOT NULL THEN
    PERFORM cartlify.lock_money_payment (v_payment);
  END IF;

  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  RETURN cartlify.share_money_line_in (p_money_log_id);
END;
$$;

-- Writes what the shop pays the carrier for a send of an order (the step to shipped, a correction of
-- the send): the money journal is the one source of the costs of the delivery, as for the parcels
-- back of the statements. The first cost above 0 is a line money.shipping_cost (below 0, the purpose
-- shipping, in the name of the actor); a different cost later is a line money.correction with the
-- difference (the old cost less the new one) that names the first line, so the reports count each
-- on the day it is written and a past period does not change; the same cost again, or a cost of 0
-- before any, writes nothing; a voided parcel takes no new cost (the rule of the app). An admin or
-- root with an
-- account (ORDER_SHIPMENT_FORBIDDEN, the system too); ORDER_SHIPMENT_NOT_FOUND for a send there is
-- not; the cost is 0 or more with two decimals (ORDER_SHIPMENT_COST_INVALID). The answer is
-- { shipmentId, orderId, oldCost, changed }: oldCost, the cost before the call (text, two decimals;
-- null while no line names the send), for the journal of the admins; changed, a line was written.
CREATE OR REPLACE FUNCTION cartlify.record_order_shipment_cost (p_shipment_id integer, p_cost numeric) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_user_id  integer;
  v_first    integer;
  v_old      numeric;
  v_changed  boolean := false;
BEGIN
  IF NOT cartlify.is_admin () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'ORDER_SHIPMENT_FORBIDDEN';
  END IF;

  SELECT s."orderId" INTO v_order_id
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id AND s."returnId" IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_SHIPMENT_NOT_FOUND';
  END IF;

  IF p_cost IS NULL OR p_cost < 0 OR p_cost > 99999999.99 OR p_cost <> round(p_cost, cartlify.money_digits()) THEN
    RAISE EXCEPTION 'ORDER_SHIPMENT_COST_INVALID';
  END IF;

  -- the changes of the costs of the sends of an order go one after another
  SELECT o."userId" INTO v_user_id FROM cartlify.orders AS o WHERE o.id = v_order_id FOR UPDATE;

  SELECT min(l.id) FILTER (WHERE l.event = 'money.shipping_cost'), COALESCE(-SUM(l.amount), 0)
  INTO v_first, v_old
  FROM cartlify.money_log AS l
  -- what the shop pays the carrier: money a carrier paid the shop (money.received and its
  -- corrections) carries the way it came
  WHERE l."orderShipmentId" = p_shipment_id AND l.purpose = 'shipping' AND l.method IS NULL;

  IF v_first IS NULL AND p_cost > 0 THEN
    PERFORM cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.shipping_cost',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', -p_cost,
        'orderId', v_order_id,
        'userId', v_user_id,
        'orderShipmentId', p_shipment_id
      )
    );

    v_changed := true;
  ELSIF v_first IS NOT NULL AND p_cost <> v_old THEN
    PERFORM cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.correction',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', v_old - p_cost,
        'orderId', v_order_id,
        'userId', v_user_id,
        'orderShipmentId', p_shipment_id,
        'coversId', v_first
      )
    );

    v_changed := true;
  END IF;

  RETURN jsonb_build_object(
    'shipmentId', p_shipment_id,
    'orderId', v_order_id,
    'oldCost', CASE WHEN v_first IS NOT NULL THEN to_char(v_old, 'FM99999999990.00') END,
    'changed', v_changed
  );
END;
$$;

-- Writes the number the bank gives to follow a refund (the ARN, bankReference) on the lines of the
-- refund of the provider that carry its id, once: a line that has a number keeps it (a second number
-- changes nothing). The system only (MONEY_FORBIDDEN: the webhook writes what the provider tells).
-- The number is trimmed, 1 to 100 characters, and the id of the refund is given (MONEY_LINE_INVALID).
-- The answer is { changed, lineIds }: the lines that got the number.
CREATE OR REPLACE FUNCTION cartlify.record_refund_bank_reference (
  p_refund_id text,
  p_reference text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_reference text := btrim(p_reference);
  v_ids       integer[];
BEGIN
  IF NOT cartlify.is_system () THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  IF v_reference IS NULL OR v_reference = '' OR char_length(v_reference) > 100
     OR p_refund_id IS NULL OR btrim(p_refund_id) = '' THEN
    RAISE EXCEPTION 'MONEY_LINE_INVALID';
  END IF;

  WITH written AS (
    UPDATE cartlify.money_log AS l
    SET "bankReference" = v_reference
    WHERE l."refundId" = p_refund_id
      AND l.event = 'money.refund'
      AND l."bankReference" IS NULL
    RETURNING l.id
  )
  SELECT COALESCE(array_agg(w.id ORDER BY w.id), ARRAY[]::integer[]) INTO v_ids FROM written AS w;

  RETURN jsonb_build_object('changed', cardinality(v_ids) > 0, 'lineIds', to_jsonb(v_ids));
END;
$$;

-- Root or an admin root allowed to handle the money (money_manager), with an account, gives the
-- buyer of an order money by the button of the app, a compensation through the provider
-- (COMPENSATION_FORBIDDEN for anyone else, the system too), the first of the steps of
-- every refund of the app: the line "money goes out, in transit" is written BEFORE the provider is
-- asked, with the key of the request (the same key answers the line there, created false), and
-- settle_money_refund ends it, in the currency the provider charges in (p_currency, as the refund of
-- a late payment). The order has a payment of the provider (COMPENSATION_ORDER_INVALID);
-- the sum is above 0 to the cent (COMPENSATION_AMOUNT_INVALID) and at most what is left of the
-- payment (COMPENSATION_EXCEEDS_PAID: the provider gives back no more than it took); nothing while a
-- dispute of the payment is open at the bank that does not let it be refunded (COMPENSATION_DISPUTED:
-- its end decides where the money goes), nor while another compensation of the order is on its way
-- (COMPENSATION_IN_TRANSIT: a second press of the button, or two people at once, would give the money
-- twice; a failed one is not on its way). One line money.refund of the purpose compensation, all of
-- the sum below 0. The answer is { id, created, state, refundId, orderId, userId, provider,
-- paymentId, currency, amount }.
CREATE OR REPLACE FUNCTION cartlify.begin_compensation (
  p_order_id integer,
  p_key text,
  p_amount numeric,
  p_currency text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order    record;
  v_line     record;
  v_currency text := lower(btrim(p_currency));
  v_id       integer;
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'COMPENSATION_FORBIDDEN';
  END IF;

  IF COALESCE(btrim(p_key), '') = '' OR COALESCE(v_currency, '') = '' THEN
    RAISE EXCEPTION 'MONEY_LINE_INVALID';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, cartlify.money_digits()) OR p_amount > 99999999.99 THEN
    RAISE EXCEPTION 'COMPENSATION_AMOUNT_INVALID';
  END IF;

  SELECT o.id, o."userId", o."paymentProvider" AS provider, o."paymentId"
  INTO v_order
  FROM cartlify.orders AS o
  WHERE o.id = p_order_id;

  IF v_order.id IS NULL OR v_order."paymentId" IS NULL OR NOT EXISTS (
    SELECT 1 FROM cartlify.money_log AS l WHERE l.event = 'money.payment' AND l."paymentId" = v_order."paymentId"
  ) THEN
    RAISE EXCEPTION 'COMPENSATION_ORDER_INVALID';
  END IF;

  PERFORM cartlify.lock_money_payment (v_order."paymentId");

  -- the order first, as every change of its money
  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = p_order_id FOR UPDATE;

  SELECT l.id, l.state, l."refundId", l.amount
  INTO v_line
  FROM cartlify.money_log AS l
  WHERE l.event = 'money.refund' AND l."transferKey" = p_key AND l.purpose = 'compensation';

  IF FOUND THEN
    RETURN jsonb_build_object(
      'id', v_line.id,
      'created', false,
      'state', v_line.state::text,
      'refundId', v_line."refundId",
      'orderId', v_order.id,
      'userId', v_order."userId",
      'provider', v_order.provider::text,
      'paymentId', v_order."paymentId",
      'currency', v_currency,
      'amount', to_char(-v_line.amount, 'FM99999999990.00')
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cartlify.payment_disputes AS d
    WHERE d."paymentId" = v_order."paymentId"
      AND d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      AND NOT d."isChargeRefundable"
  ) THEN
    RAISE EXCEPTION 'COMPENSATION_DISPUTED';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    WHERE l."orderId" = p_order_id
      AND l.event = 'money.refund'
      AND l.purpose = 'compensation'
      AND l.state = 'in_transit'
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      )
  ) THEN
    RAISE EXCEPTION 'COMPENSATION_IN_TRANSIT';
  END IF;

  IF p_amount > cartlify.money_paid_left (v_order."paymentId") THEN
    RAISE EXCEPTION 'COMPENSATION_EXCEEDS_PAID';
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.refund',
      'purpose', 'compensation',
      'part', 'whole',
      'amount', -p_amount,
      'currency', v_currency,
      'orderId', v_order.id,
      'userId', v_order."userId",
      'provider', v_order.provider,
      'paymentId', v_order."paymentId",
      'transferKey', p_key,
      'state', 'in_transit'
    )
  );

  RETURN jsonb_build_object(
    'id', v_id,
    'created', true,
    'state', 'in_transit',
    'refundId', NULL,
    'orderId', v_order.id,
    'userId', v_order."userId",
    'provider', v_order.provider::text,
    'paymentId', v_order."paymentId",
    'currency', v_currency,
    'amount', to_char(p_amount, 'FM99999999990.00')
  );
END;
$$;

-- Root records that the money of a refund that failed, of a late payment, made by hand in the
-- dashboard of the provider or a compensation of the app, went to the buyer another way (a bank transfer, cash, another way), on
-- the day it really went. Root or an admin root allowed to handle the money (money_manager), with an account, only (PAYMENT_REFUND_FORBIDDEN). The refund is named by its line in
-- the journal (p_line_id, the id of the list of the refunds of the app): a refusal of the provider
-- made no refund, so it has no id of the provider to name it by. Only a line money.refund of the
-- purposes late_payment, hand and compensation (PAYMENT_REFUND_NOT_FOUND: the money of a statement
-- goes by mark_return_refunded_outside), whose last word is a failure that left the money with the
-- shop (PAYMENT_REFUND_NOT_FAILED: in transit, sent, or the money had gone back already, which the
-- refunds made by hand count, or the buyer has it another way: the bank gave the payment back for a
-- dispute, the app sent the late payment back again; the limit of the payment holds for the provider
-- only, so other refunds that used what is left of it refuse nothing), once
-- (PAYMENT_REFUND_ALREADY_MARKED), not while a dispute of the payment is open at the bank and the
-- payment cannot be refunded (PAYMENT_REFUND_DISPUTED). The way and a note are required
-- (PAYMENT_REFUND_OUTSIDE_NOTE_REQUIRED); the day is not before the refund was asked and never of
-- the future (PAYMENT_REFUND_OUTSIDE_AT_INVALID). One line money.outside of the purpose of the
-- refund, all of its sum below 0, that names the refund (coversId) and the statement a refund made
-- by hand is tied to. The changes of the refunds of one payment wait for each other, so two marks
-- at the same time write one line. The answer is { id, refundLineId, orderId, userId, returnId,
-- purpose, amount }.
CREATE OR REPLACE FUNCTION cartlify.mark_payment_refund_outside (
  p_line_id integer,
  p_method cartlify."OutsideMethod",
  p_note text,
  p_at timestamp without time zone
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor   integer := cartlify.current_actor_id();
  v_now     timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_note    text := btrim(p_note);
  v_payment text;
  v_line    record;
  v_failure cartlify."RefundFailure";
  v_id      integer;
BEGIN
  IF NOT cartlify.money_manager () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_FORBIDDEN';
  END IF;

  SELECT l."paymentId"
  INTO v_payment
  FROM cartlify.money_log AS l
  WHERE l.id = p_line_id AND l.event = 'money.refund' AND l.purpose IN ('late_payment', 'hand', 'compensation');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_NOT_FOUND';
  END IF;

  PERFORM cartlify.lock_money_payment (v_payment);

  SELECT l.* INTO v_line FROM cartlify.money_log AS l WHERE l.id = p_line_id;

  IF EXISTS (
    SELECT 1 FROM cartlify.money_log AS x WHERE x.event = 'money.outside' AND x."coversId" = p_line_id
  ) THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_ALREADY_MARKED';
  END IF;

  SELECT f.failure
  INTO v_failure
  FROM cartlify.money_log AS f
  WHERE f.event = 'money.refund_failed' AND f."coversId" = p_line_id
  ORDER BY f.id DESC
  LIMIT 1;

  IF v_failure IS NULL OR v_failure = 'already_refunded' THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_NOT_FAILED';
  END IF;

  -- a dispute of the payment open at the bank: its end decides where the money goes (a transfer of
  -- a statement is refused the same way, RETURN_REFUND_DISPUTED)
  IF EXISTS (
    SELECT 1
    FROM cartlify.payment_disputes AS d
    WHERE d."paymentId" = v_payment
      AND d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      AND NOT d."isChargeRefundable"
  ) THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_DISPUTED';
  END IF;

  -- the buyer has the money another way already: the bank gave the payment back for a dispute (what
  -- the shop holds of the payment by what it took and what the banks took and gave back is less
  -- than the refund), or the app sent the late payment back again after a dispute the shop won (a
  -- later refund of it that did not fail). Refunds of the payment of other purposes that used what
  -- is left of it are no reason: the limit is the provider's
  IF (
    SELECT COALESCE(SUM(h.amount), 0)
    FROM cartlify.money_log AS h
    WHERE h."paymentId" = v_payment
      AND h.event IN ('money.payment', 'money.late_payment', 'money.dispute_withdrawn', 'money.dispute_reinstated')
  ) < -v_line.amount
  OR (
    v_line.purpose = 'late_payment' AND EXISTS (
      SELECT 1
      FROM cartlify.money_log AS r
      WHERE r."paymentId" = v_payment
        AND r.event = 'money.refund'
        AND r.purpose = 'late_payment'
        AND r.id > v_line.id
        AND NOT EXISTS (
          SELECT 1 FROM cartlify.money_log AS rf WHERE rf.event = 'money.refund_failed' AND rf."coversId" = r.id
        )
    )
  ) THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_NOT_FAILED';
  END IF;

  IF p_method IS NULL OR v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_OUTSIDE_NOTE_REQUIRED';
  END IF;

  IF p_at IS NULL OR p_at > v_now OR p_at < v_line."createdAt" THEN
    RAISE EXCEPTION 'PAYMENT_REFUND_OUTSIDE_AT_INVALID';
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.outside',
      'purpose', v_line.purpose,
      'part', 'whole',
      'amount', v_line.amount,
      'currency', v_line.currency,
      'orderId', v_line."orderId",
      'userId', v_line."userId",
      'returnId', v_line."returnId",
      'provider', v_line.provider,
      'paymentId', v_line."paymentId",
      'coversId', v_line.id,
      'method', p_method,
      'note', v_note,
      'happenedAt', p_at
    )
  );


  -- a refund made by hand of the payment of its order that failed before root said what it was
  -- for: the money that went now waits for that decision (money_line_decided_later), and holds an
  -- order not sent until then, as the refund did
  IF v_line.purpose = 'hand' AND v_line."moneyUse" IS NULL AND v_line."orderId" IS NOT NULL
     AND v_line."paymentId" IS NOT DISTINCT FROM (
       SELECT o."paymentId" FROM cartlify.orders AS o WHERE o.id = v_line."orderId"
     ) THEN
    PERFORM cartlify.add_order_hold (v_line."orderId", 'hand_refund', to_jsonb(v_id));
  END IF;

  RETURN jsonb_build_object(
    'id', v_id,
    'refundLineId', v_line.id,
    'orderId', v_line."orderId",
    'userId', v_line."userId",
    'returnId', v_line."returnId",
    'purpose', v_line.purpose::text,
    'amount', to_char(-v_line.amount, 'FM99999999990.00')
  );
END;
$$;

-- the signature before 02.12.2026 (without the delivery and the way back): a temporary removal,
-- gone once dev and prod check green
DROP FUNCTION IF EXISTS cartlify.record_money_received (
  integer, jsonb, cartlify."OutsideMethod", text, timestamp without time zone
);

-- What the buyer gave the shop back outside the app for a statement of the order, or its correction,
-- is no return any more (decision 7 of the final check of the logic): the state of the order is
-- counted again (refresh_return_state; a row whose money came back whole went back with no money, the
-- delivery that came back did not go back), and an order its returns cancelled that they no longer
-- give back in full, its units not all back with the shop and a parcel of it gone to the buyer, is not
-- cancelled any more: it is paid again and follows its parcels (shipped or delivered,
-- follow_order_parcels), a step return.order_status of the statement. That move mails the buyer
-- nothing (the goods are with the buyer, who gave the money): the mails of shipped or delivered it
-- wrote in statusMails go in the same transaction. Internal step of record_money_received and
-- correct_money_received.
CREATE OR REPLACE FUNCTION cartlify.follow_money_received (p_order_id integer, p_return_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order  record;
  v_status cartlify."OrderStatus";
BEGIN
  PERFORM cartlify.refresh_return_state (p_order_id, ARRAY[p_return_id]);

  SELECT o.status, o."returnStatus" INTO v_order FROM cartlify.orders AS o WHERE o.id = p_order_id;
  IF v_order.status = 'cancelled' AND v_order."returnStatus" <> 'full'
     AND EXISTS (
       SELECT 1
       FROM cartlify.order_items AS oi
       WHERE oi."orderId" = p_order_id
         AND oi.quantity > COALESCE((
           SELECT SUM(i.quantity)
           FROM cartlify.return_items AS i
           WHERE i."orderItemId" = oi.id AND i.goods IN ('to_stock', 'written_off', 'lost')
         ), 0)
     )
     AND EXISTS (
       SELECT 1
       FROM cartlify.order_shipments AS sh
       WHERE sh."orderId" = p_order_id
         AND sh."returnId" IS NULL
         AND sh.direction = 'to_buyer'
         AND sh.state NOT IN ('created', 'void_pending', 'voided')
     ) THEN
    UPDATE cartlify.orders AS o
    SET status = 'paid', "cancelledAt" = NULL
    WHERE o.id = p_order_id;
    v_status := COALESCE(cartlify.follow_order_parcels (p_order_id), 'paid');
    -- the goods are with the buyer, who gave the money back: the move owes the buyer no mail of
    -- shipped or delivered, so the mails it wrote go before the app or the worker sees them (the
    -- actor is root or a money admin, who may empty the list)
    IF v_status <> 'paid' THEN
      UPDATE cartlify.orders AS o
      SET "statusMails" = '[]'::jsonb
      WHERE o.id = p_order_id AND o."statusMails" <> '[]'::jsonb;
    END IF;
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.order_status',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('status', 'cancelled', v_status::text))
      )
    );
  END IF;
END;
$$;

-- Root or an admin root allowed to handle the money (money_manager), with an account, records money
-- the buyer gave the shop back outside the app for a statement whose money the buyer had: for rows
-- (goods paid ahead that never came, more than the statement owed), for the delivery that went back
-- with it, for the way back the shop paid (MONEY_RECEIVED_FORBIDDEN for anyone else, the system
-- too). The statement is there (MONEY_RECEIVED_NOT_FOUND). p_items is a list of { itemId, amount },
-- empty or null when only the delivery or the way back came: rows of the statement, each once, a
-- sum to the cent above 0 (MONEY_RECEIVED_INVALID), rows whose money the buyer has (refunded:
-- MONEY_RECEIVED_NOT_REFUNDED), never more than a row cost less what came back for it already (its corrections counted)
-- (MONEY_RECEIVED_EXCEEDS). p_delivery and p_way_back, when given, a sum to the cent above 0
-- (MONEY_RECEIVED_INVALID), never more than what went to the buyer by that part of the own money of
-- the statement (a transfer sent, money sent outside the app; a failure after it was sent gives it
-- back) less what came back by it already (MONEY_RECEIVED_EXCEEDS); nothing at all is
-- MONEY_RECEIVED_INVALID. The way and a note of 1 to 500 (MONEY_RECEIVED_NOTE_REQUIRED); the day it
-- really came, not before the statement and not of the future (MONEY_RECEIVED_AT_INVALID). A line
-- money.received of the purpose return for each part that came, above 0, in the name of the actor:
-- the goods with the rows in meta ([{ returnItemId, variantId, amount }]) for the reports by product;
-- the delivery and the way back naming the last line of that part that went (coversId: its tax is
-- turned round from it). The statement has that much less back (refundedTotal); its rows and what it
-- owes stay as they are (a delivery or a way back that went is not owed again). What came back is no
-- return any more (decision 7 of the final check of the logic): the state of the order is counted
-- again (refresh_return_state), and an order its returns cancelled that they no longer give back in
-- full, its units not all back with the shop, stands by its parcels again (shipped or delivered,
-- follow_order_parcels; a step return.order_status of the statement). The reports count each line in
-- the period it was written in. The answer is { id (the first line), ids, returnId, orderId, amount
-- (all of it) }.
CREATE OR REPLACE FUNCTION cartlify.record_money_received (
  p_return_id integer,
  p_items jsonb,
  p_method cartlify."OutsideMethod",
  p_note text,
  p_at timestamp without time zone,
  p_delivery numeric DEFAULT NULL,
  p_way_back numeric DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now    timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_note   text := btrim(p_note);
  v_return record;
  v_item   jsonb;
  v_row    record;
  v_amount numeric;
  v_back   numeric;
  v_meta   jsonb := '[]'::jsonb;
  v_sum    numeric := 0;
  v_seen   integer[] := ARRAY[]::integer[];
  v_id     integer;
  v_ids    integer[] := ARRAY[]::integer[];
  v_part   record;
  v_went   numeric;
  v_currency text;
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_FORBIDDEN';
  END IF;

  SELECT r.id, r."orderId", r."createdAt", o."userId", o."paymentId"
  INTO v_return
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOT_FOUND';
  END IF;

  -- the order first, as every change of its money
  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_return."orderId" FOR UPDATE;

  IF p_items IS NOT NULL AND jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
  END IF;

  -- rows, the delivery, the way back: something came
  IF COALESCE(jsonb_array_length(p_items), 0) = 0 AND p_delivery IS NULL AND p_way_back IS NULL THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
  END IF;

  FOR v_item IN SELECT e.value FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item -> 'itemId') IS DISTINCT FROM 'number'
       OR (v_item ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
       OR jsonb_typeof(v_item -> 'amount') IS DISTINCT FROM 'number'
       OR (v_item ->> 'amount')::numeric <= 0
       OR (v_item ->> 'amount')::numeric <> round((v_item ->> 'amount')::numeric, cartlify.money_digits())
       OR (v_item ->> 'itemId')::bigint = ANY (v_seen) THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    SELECT i.id, i.amount, i.money, oi."variantId"
    INTO v_row
    FROM cartlify.return_items AS i
    JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
    WHERE i.id = (v_item ->> 'itemId')::bigint AND i."returnId" = p_return_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    IF v_row.money <> 'refunded' THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_NOT_REFUNDED';
    END IF;

    v_amount := (v_item ->> 'amount')::numeric;

    v_back := cartlify.return_row_received (v_row.id);

    IF v_back + v_amount > v_row.amount THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_EXCEEDS';
    END IF;

    v_seen := v_seen || v_row.id;
    v_meta := v_meta || jsonb_build_array(
      jsonb_build_object('returnItemId', v_row.id, 'variantId', v_row."variantId", 'amount', v_amount)
    );
    v_sum := v_sum + v_amount;
  END LOOP;

  -- the delivery and the way back: at most what went to the buyer by that part of the own money of
  -- the statement (a transfer sent, money sent outside the app; a failure after it was sent gives
  -- it back), less what came back by it already (with the corrections of those sums)
  FOR v_part IN
    SELECT x.part, x.amount
    FROM (
      VALUES ('delivery'::cartlify."MoneyPart", p_delivery), ('way_back'::cartlify."MoneyPart", p_way_back)
    ) AS x (part, amount)
    WHERE x.amount IS NOT NULL
  LOOP
    IF v_part.amount <= 0 OR v_part.amount <> round(v_part.amount, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    SELECT COALESCE(-SUM(l.amount), 0)
    INTO v_went
    FROM cartlify.money_log AS l
    LEFT JOIN cartlify.money_log AS c ON c.id = l."coversId"
    WHERE l."returnId" = p_return_id
      AND l.purpose = 'return'
      AND l.part = v_part.part
      AND (
        (l.event = 'money.refund' AND l.state = 'sent')
        OR l.event = 'money.outside'
        OR (l.event = 'money.refund_failed' AND c.state = 'sent')
        OR l.event = 'money.received'
        OR (l.event = 'money.correction' AND l.method IS NOT NULL)
      );

    IF v_part.amount > v_went THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_EXCEEDS';
    END IF;
  END LOOP;

  IF p_method IS NULL OR v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOTE_REQUIRED';
  END IF;

  IF p_at IS NULL OR p_at > v_now OR p_at < v_return."createdAt" THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_AT_INVALID';
  END IF;

  v_currency := (
    SELECT l.currency FROM cartlify.money_log AS l
    WHERE l.event = 'money.payment' AND l."paymentId" = v_return."paymentId"
    ORDER BY l.id LIMIT 1
  );

  IF v_sum > 0 THEN
    v_id := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.received',
        'purpose', 'return',
        'part', 'goods',
        'amount', v_sum,
        'currency', v_currency,
        'orderId', v_return."orderId",
        'userId', v_return."userId",
        'returnId', p_return_id,
        'method', p_method,
        'note', v_note,
        'happenedAt', p_at,
        'meta', v_meta
      )
    );
    v_ids := v_ids || v_id;
  END IF;

  FOR v_part IN
    SELECT x.part, x.amount
    FROM (
      VALUES ('delivery'::cartlify."MoneyPart", p_delivery), ('way_back'::cartlify."MoneyPart", p_way_back)
    ) AS x (part, amount)
    WHERE x.amount IS NOT NULL
  LOOP
    v_id := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.received',
        'purpose', 'return',
        'part', v_part.part,
        'amount', v_part.amount,
        'currency', v_currency,
        'orderId', v_return."orderId",
        'userId', v_return."userId",
        'returnId', p_return_id,
        -- the last line of that part that went and did not fail: its tax is turned round
        'coversId', (
          SELECT max(l.id)
          FROM cartlify.money_log AS l
          WHERE l."returnId" = p_return_id
            AND l.purpose = 'return'
            AND l.part = v_part.part
            AND ((l.event = 'money.refund' AND l.state = 'sent') OR l.event = 'money.outside')
            AND NOT EXISTS (
              SELECT 1 FROM cartlify.money_log AS f
              WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
            )
        ),
        'method', p_method,
        'note', v_note,
        'happenedAt', p_at
      )
    );
    v_ids := v_ids || v_id;
    v_sum := v_sum + v_part.amount;
  END LOOP;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.money_received',
    cartlify.return_step_meta (
      jsonb_build_array(jsonb_build_array('moneyLogIds', to_jsonb(v_ids)))
    )
  );

  PERFORM cartlify.follow_money_received (v_return."orderId", p_return_id);

  RETURN jsonb_build_object(
    'id', v_ids[1],
    'ids', to_jsonb(v_ids),
    'returnId', p_return_id,
    'orderId', v_return."orderId",
    'amount', to_char(v_sum, 'FM99999999990.00')
  );
END;
$$;

-- The same people record money a carrier paid the shop outside the app for a send of an order it
-- lost or damaged (MONEY_RECEIVED_FORBIDDEN for anyone else): a send of the order, not a parcel
-- of a statement (MONEY_RECEIVED_NOT_FOUND); the sum above 0 to the cent (MONEY_RECEIVED_INVALID);
-- the way and a note (MONEY_RECEIVED_NOTE_REQUIRED); the day not before the send and not of the
-- future (MONEY_RECEIVED_AT_INVALID); a parcel the carrier never had (MONEY_RECEIVED_NOT_SENT); the
-- same money twice, the same sum, way, day and note (MONEY_RECEIVED_REPEATED, a double click).
-- One line money.received of the purpose shipping, whole, above
-- 0, that names the send: money of the shop, no statement counts it and it is no cost of the send
-- (the costs are the lines money.shipping_cost and their corrections). The answer is { id, orderId,
-- shipmentId, amount }.
CREATE OR REPLACE FUNCTION cartlify.record_carrier_money (
  p_shipment_id integer,
  p_amount numeric,
  p_method cartlify."OutsideMethod",
  p_note text,
  p_at timestamp without time zone
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now  timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_note text := btrim(p_note);
  v_send record;
  v_id   integer;
  v_state cartlify."ParcelState";
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_FORBIDDEN';
  END IF;

  SELECT sh.id, sh."orderId", sh."createdAt", o."userId", o."paymentId"
  INTO v_send
  FROM cartlify.order_shipments AS sh
  JOIN cartlify.orders AS o ON o.id = sh."orderId"
  WHERE sh.id = p_shipment_id AND sh."returnId" IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOT_FOUND';
  END IF;

  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_send."orderId" FOR UPDATE;

  -- a parcel the carrier never had (made, waiting for its void, voided) carried nothing it could
  -- lose or damage
  SELECT sh.state INTO v_state FROM cartlify.order_shipments AS sh WHERE sh.id = p_shipment_id;
  IF v_state IN ('created', 'void_pending', 'voided') THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOT_SENT';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, cartlify.money_digits()) OR p_amount > 99999999.99 THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
  END IF;

  IF p_method IS NULL OR v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOTE_REQUIRED';
  END IF;

  IF p_at IS NULL OR p_at > v_now OR p_at < v_send."createdAt" THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_AT_INVALID';
  END IF;

  -- a second request of the same money (a double click) writes nothing
  IF EXISTS (
    SELECT 1 FROM cartlify.money_log AS l
    WHERE l."orderShipmentId" = p_shipment_id AND l.event = 'money.received'
      AND l.amount = p_amount AND l.method = p_method AND l."happenedAt" = p_at
      AND l.note IS NOT DISTINCT FROM v_note
  ) THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_REPEATED';
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.received',
      'purpose', 'shipping',
      'part', 'whole',
      'amount', p_amount,
      'currency', (
        SELECT l.currency FROM cartlify.money_log AS l
        WHERE l.event = 'money.payment' AND l."paymentId" = v_send."paymentId"
        ORDER BY l.id LIMIT 1
      ),
      'orderId', v_send."orderId",
      'userId', v_send."userId",
      'orderShipmentId', p_shipment_id,
      'method', p_method,
      'note', v_note,
      'happenedAt', p_at
    )
  );

  RETURN jsonb_build_object(
    'id', v_id,
    'orderId', v_send."orderId",
    'shipmentId', p_shipment_id,
    'amount', to_char(p_amount, 'FM99999999990.00')
  );
END;
$$;

-- Root or an admin root allowed to handle the money (money_manager), with an account, corrects the
-- sum of a line of money the shop got back outside the app that a person wrote wrong
-- (record_money_received, record_carrier_money; MONEY_RECEIVED_FORBIDDEN for anyone else, the system
-- too): p_line_id is a line money.received (MONEY_RECEIVED_NOT_FOUND). A line of rows of a statement
-- takes p_items, a list of { itemId, amount }: rows of the line, each once, the sum that really came
-- for each, to the cent, 0 or more (MONEY_RECEIVED_INVALID; p_amount null), never more than a row
-- cost with what the other lines of the statement brought back for it (MONEY_RECEIVED_EXCEEDS); a
-- line of the delivery or the way back of a statement takes p_amount, the sum that really came, 0 or
-- more (p_items null), never more than went to the buyer by that part less what the other lines
-- brought back by it (MONEY_RECEIVED_EXCEEDS); a line of a send takes p_amount the same way, with no
-- limit (what a carrier paid is the shop's own). A note of 1 to
-- 500 says why (MONEY_RECEIVED_NOTE_REQUIRED). The line keeps its sum: the difference (the new sum
-- less what the line and its corrections hold) is one line money.correction that names it
-- (coversId), of its purpose and part, with the way the money came (method: the costs of the sends
-- leave such lines out, method is null for them), the note and, for rows, the difference of each row
-- in meta ([{ returnItemId, variantId, amount }]); the reports count it on the day it is written, so
-- a past period does not change, the statement counts it (refundedTotal) and its journal gets the
-- step return.money_received_correct with the line; the state of the order follows what came back
-- (follow_money_received). The sum of the line unchanged writes nothing
-- (MONEY_RECEIVED_UNCHANGED); a lower sum of a row whose freed units a later statement took is
-- refused (MONEY_RECEIVED_UNITS_TAKEN): only when the items of the rows of the line are held for
-- more units than were bought after it, and more than before it (a row whose refund failed holds
-- its units again whatever was given back: that excess is no step of the correction and does not
-- stop it; item 4 after the last round of the logic). The answer is { id, coversId, orderId, returnId, shipmentId, amount }.
CREATE OR REPLACE FUNCTION cartlify.correct_money_received (
  p_line_id integer,
  p_items jsonb,
  p_amount numeric,
  p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_note  text := btrim(p_note);
  v_line  cartlify.money_log%ROWTYPE;
  v_item  jsonb;
  v_row   record;
  v_held  numeric;
  v_other numeric;
  v_new   numeric;
  v_meta  jsonb := '[]'::jsonb;
  v_diff  numeric := 0;
  v_seen  integer[] := ARRAY[]::integer[];
  v_id    integer;
  v_held_before jsonb;
BEGIN
  IF NOT cartlify.money_manager () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_FORBIDDEN';
  END IF;

  SELECT * INTO v_line FROM cartlify.money_log AS l WHERE l.id = p_line_id AND l.event = 'money.received';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOT_FOUND';
  END IF;

  -- the order first, as every change of its money
  PERFORM 1 FROM cartlify.orders AS o WHERE o.id = v_line."orderId" FOR UPDATE;

  IF v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_NOTE_REQUIRED';
  END IF;

  IF jsonb_typeof(v_line.meta) = 'array' THEN
    -- rows of a statement: the new sum of each row named
    IF p_amount IS NOT NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
       OR jsonb_array_length(p_items) = 0 THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    FOR v_item IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
      IF jsonb_typeof(v_item) <> 'object'
         OR jsonb_typeof(v_item -> 'itemId') IS DISTINCT FROM 'number'
         OR (v_item ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
         OR jsonb_typeof(v_item -> 'amount') IS DISTINCT FROM 'number'
         OR (v_item ->> 'amount')::numeric < 0
         OR (v_item ->> 'amount')::numeric <> round((v_item ->> 'amount')::numeric, cartlify.money_digits())
         OR (v_item ->> 'itemId')::bigint = ANY (v_seen) THEN
        RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
      END IF;

      -- a row of the line
      SELECT i.id, i.amount, oi."variantId"
      INTO v_row
      FROM cartlify.return_items AS i
      JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
      WHERE i.id = (v_item ->> 'itemId')::bigint AND i."returnId" = v_line."returnId"
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(v_line.meta) AS m (value)
          WHERE (m.value ->> 'returnItemId')::integer = i.id
        );

      IF NOT FOUND THEN
        RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
      END IF;

      v_new := (v_item ->> 'amount')::numeric;

      -- what the row holds of this line with its corrections, and of the other lines
      SELECT
        COALESCE(SUM((m.value ->> 'amount')::numeric) FILTER (WHERE l.id = p_line_id OR l."coversId" = p_line_id), 0),
        COALESCE(SUM((m.value ->> 'amount')::numeric) FILTER (WHERE l.id <> p_line_id AND l."coversId" IS DISTINCT FROM p_line_id), 0)
      INTO v_held, v_other
      FROM cartlify.money_log AS l
      CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS m (value)
      WHERE l."returnId" = v_line."returnId" AND l.purpose = 'return'
        AND l.event IN ('money.received', 'money.correction')
        AND (m.value ->> 'returnItemId')::integer = v_row.id;

      IF v_other + v_new > v_row.amount THEN
        RAISE EXCEPTION 'MONEY_RECEIVED_EXCEEDS';
      END IF;

      v_seen := v_seen || v_row.id;
      IF v_new <> v_held THEN
        v_meta := v_meta || jsonb_build_array(
          jsonb_build_object('returnItemId', v_row.id, 'variantId', v_row."variantId", 'amount', v_new - v_held)
        );
        v_diff := v_diff + (v_new - v_held);
      END IF;
    END LOOP;
  ELSIF v_line."returnId" IS NOT NULL THEN
    -- the delivery or the way back of a statement: the new sum of the line, at most what went to the
    -- buyer by that part (as record_money_received counts it) less what the other lines brought back
    IF p_items IS NOT NULL OR p_amount IS NULL OR p_amount < 0 OR p_amount > 99999999.99
       OR p_amount <> round(p_amount, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    SELECT
      COALESCE(SUM(l.amount) FILTER (WHERE l.id = p_line_id OR l."coversId" = p_line_id), 0),
      COALESCE(-SUM(l.amount) FILTER (WHERE l.id <> p_line_id AND l."coversId" IS DISTINCT FROM p_line_id), 0)
    INTO v_held, v_other
    FROM cartlify.money_log AS l
    LEFT JOIN cartlify.money_log AS c ON c.id = l."coversId"
    WHERE l."returnId" = v_line."returnId"
      AND l.purpose = 'return'
      AND l.part = v_line.part
      AND (
        (l.event = 'money.refund' AND l.state = 'sent')
        OR l.event = 'money.outside'
        OR (l.event = 'money.refund_failed' AND c.state = 'sent')
        OR l.event = 'money.received'
        OR (l.event = 'money.correction' AND l.method IS NOT NULL)
      );

    IF p_amount > v_other THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_EXCEEDS';
    END IF;

    v_diff := p_amount - v_held;
    v_meta := NULL;
  ELSE
    -- a send of an order: the new sum of the line
    IF p_items IS NOT NULL OR p_amount IS NULL OR p_amount < 0 OR p_amount > 99999999.99
       OR p_amount <> round(p_amount, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'MONEY_RECEIVED_INVALID';
    END IF;

    SELECT COALESCE(SUM(l.amount), 0) INTO v_held
    FROM cartlify.money_log AS l
    WHERE l.id = p_line_id OR (l.event = 'money.correction' AND l."coversId" = p_line_id);

    v_diff := p_amount - v_held;
    v_meta := NULL;
  END IF;

  -- a line of money is a movement, never 0: the rows of one line only moved between them is none
  IF v_diff = 0 THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_UNCHANGED';
  END IF;

  -- the units the statements hold of the items of the rows of the line, before the correction
  IF v_line."returnId" IS NOT NULL AND v_meta IS NOT NULL THEN
    SELECT COALESCE(jsonb_object_agg(x.id::text, cartlify.item_units_stated (x.id)), '{}'::jsonb)
    INTO v_held_before
    FROM (
      SELECT DISTINCT i."orderItemId" AS id
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_line.meta) = 'array' THEN v_line.meta ELSE '[]'::jsonb END) AS e (value)
      JOIN cartlify.return_items AS i ON i.id = (e.value ->> 'returnItemId')::integer
    ) AS x;
  END IF;

  v_id := cartlify.log_money_change (
    jsonb_build_object(
      'event', 'money.correction',
      'purpose', v_line.purpose,
      'part', v_line.part,
      'amount', v_diff,
      'currency', v_line.currency,
      'orderId', v_line."orderId",
      'userId', v_line."userId",
      'returnId', v_line."returnId",
      'orderShipmentId', v_line."orderShipmentId",
      'coversId', p_line_id,
      'method', v_line.method,
      'note', v_note,
      'meta', v_meta
    )
  );

  -- a lower sum holds again the units it no longer covers (item_units_stated): never units a later
  -- statement took meanwhile, once freed (MONEY_RECEIVED_UNITS_TAKEN); an excess that was there
  -- before (a refund that failed) is not the correction's
  IF v_held_before IS NOT NULL AND EXISTS (
    SELECT 1
    FROM jsonb_each_text(v_held_before) AS b (id, held)
    JOIN cartlify.order_items AS oi ON oi.id = b.id::integer
    WHERE cartlify.item_units_stated (oi.id) > GREATEST(oi.quantity, b.held::integer)
  ) THEN
    RAISE EXCEPTION 'MONEY_RECEIVED_UNITS_TAKEN';
  END IF;

  IF v_line."returnId" IS NOT NULL THEN
    PERFORM cartlify.log_return_step (
      v_line."returnId",
      'return.money_received_correct',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('moneyLogIds', jsonb_build_array(v_id)))
      )
    );
    -- what came back changed: the state of the order follows (follow_money_received)
    PERFORM cartlify.follow_money_received (v_line."orderId", v_line."returnId");
  END IF;

  RETURN jsonb_build_object(
    'id', v_id,
    'coversId', p_line_id,
    'orderId', v_line."orderId",
    'returnId', v_line."returnId",
    'shipmentId', v_line."orderShipmentId",
    'amount', to_char(v_diff, 'FM99999999990.00')
  );
END;
$$;

------------------------------------------------------------
-- RETURNS: THE MONEY OF THE STATEMENTS
------------------------------------------------------------

-- Whether the money of a line that covers statements never reached the buyer: a refund made by
-- hand that failed and that root did not send another way (mark_payment_refund_outside names it).
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_source_lost (p_source_id integer) RETURNS boolean LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = p_source_id
  ) AND NOT EXISTS (
    SELECT 1 FROM cartlify.money_log AS o WHERE o.event = 'money.outside' AND o."coversId" = p_source_id
  )
$$;

-- The units of an item of an order that decisions gave money already with the buyer for (the units
-- of the shares of the item, money_source_lost aside, at most the units bought: shares a line had
-- among all the units of the order are on the same units) and that no row of a statement is marked
-- with yet: a unit the reception may mark as one that money pays. Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_item_units_left (p_order_id integer, p_order_item_id integer) RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT GREATEST(
    0,
    LEAST(
      (SELECT oi.quantity FROM cartlify.order_items AS oi WHERE oi.id = p_order_item_id),
      COALESCE((
      SELECT SUM((x.e ->> 'quantity')::integer)
      FROM cartlify.money_log AS l
      CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS x (e)
      WHERE l."orderId" = p_order_id
        AND l."moneyUse" IS NOT NULL
        AND jsonb_typeof(l.meta) = 'array'
        AND cartlify.money_line_decided_later (l)
        AND NOT cartlify.money_source_lost (l.id)
        AND x.e ? 'orderItemId'
        AND x.e ? 'amount'
        AND (x.e ->> 'orderItemId')::integer = p_order_item_id
    ), 0))
    - COALESCE((
      SELECT SUM(i."paidUnits")
      FROM cartlify.return_items AS i
      JOIN cartlify.returns AS r ON r.id = i."returnId"
      WHERE r."orderId" = p_order_id AND i."orderItemId" = p_order_item_id AND i.money <> 'refused'
    ), 0)
  )::integer
$$;

-- The rows of the statements of an order whose goods are in and whose money is owed that the money
-- already with the buyer pays all of by their marks (return_row_shares, nothing owed: return_row_owed):
-- refunded now, with no line (the money moved once), a statement at a time, with the delivery that
-- goes back with them when the shares of the delivery cover it (write_return_cover); a delivery no
-- share covers goes by a transfer, and the rows with it (nothing owed of them, they wait). The
-- statements count their sums again. Each statement with a row paid here, or marked by the caller
-- in the same step (p_marked, { id of the row: units }), gets one line of the journal
-- (return.money_covered: the rows paid all of, the units marked, the delivery; the sums are the
-- shares of the money journal). The answer is the rows refunded. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_settle_paid_rows (p_order_id integer, p_marked jsonb) RETURNS integer[] LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_statement record;
  v_due       numeric;
  v_ids       integer[] := ARRAY[]::integer[];
  -- the statements whose delivery was paid with the rows
  v_delivered integer[] := ARRAY[]::integer[];
BEGIN
  FOR v_statement IN
    SELECT i."returnId" AS id, array_agg(i.id ORDER BY i.id) AS ids
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id
      AND i."paidUnits" > 0
      AND i.money IN ('not_refunded', 'failed')
      AND i.goods IN ('to_stock', 'written_off', 'lost')
      AND cartlify.return_row_owed (i.id) <= 0
    GROUP BY i."returnId"
    ORDER BY i."returnId"
  LOOP
    v_due := cartlify.return_delivery_due (p_order_id, v_statement.ids);
    CONTINUE WHEN v_due > 0
      AND cartlify.cover_return_rows (v_statement.id, v_statement.ids, v_due, v_due) < v_due;
    UPDATE cartlify.return_items AS i
    SET money = 'refunded'
    WHERE i.id = ANY (v_statement.ids);
    IF v_due > 0 THEN
      PERFORM cartlify.write_return_cover (v_statement.id, v_statement.ids, v_due, v_due);
      v_delivered := v_delivered || v_statement.id;
    END IF;
    v_ids := v_ids || v_statement.ids;
  END LOOP;
  UPDATE cartlify.returns AS r
  SET "refundedTotal" = cartlify.return_refunded_total (r.id)
  WHERE r."orderId" = p_order_id;

  PERFORM cartlify.log_return_step (
    c.id,
    'return.money_covered',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('itemIds', c.paid),
        jsonb_build_array('paidUnits', c.marked),
        jsonb_build_array('delivery', CASE WHEN c.id = ANY (v_delivered) THEN true END)
      )
    )
  )
  FROM (
    SELECT
      i."returnId" AS id,
      jsonb_agg(i.id ORDER BY i.id) FILTER (WHERE i.id = ANY (v_ids)) AS paid,
      jsonb_agg(
        jsonb_build_object('itemId', i.id, 'units', p_marked -> i.id::text) ORDER BY i.id
      ) FILTER (WHERE p_marked ? i.id::text) AS marked
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id AND (i.id = ANY (v_ids) OR p_marked ? i.id::text)
    GROUP BY 1
    ORDER BY 1
  ) AS c;

  RETURN v_ids;
END;
$$;

-- What the reception finds when it marks units money already with the buyer pays on a row the shop had
-- already paid another way (a transfer ahead of the goods, the proof of the parcel): the shares of the
-- marks the row has no room for are a loss of the shop, written into the lines of the shares, the
-- latest first ({ lost, lostOrderItemId, lostReturnItemId }: a correction of what the decision was
-- for, no line; the tax of it is turned round, money_decision_tax_shares). Internal step: runs as the
-- owner (the guard of the journal lets the owner write the loss only).
CREATE OR REPLACE FUNCTION cartlify.record_return_paid_units (p_item_id integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_row   record;
  v_over  numeric;
  v_share record;
  v_lost  numeric;
BEGIN
  SELECT i.id, i."orderItemId", i.amount, r."orderId"
  INTO v_row
  FROM cartlify.return_items AS i
  JOIN cartlify.returns AS r ON r.id = i."returnId"
  WHERE i.id = p_item_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_over := cartlify.return_row_paid (v_row.id) - v_row.amount;
  IF v_over <= 0 THEN
    RETURN;
  END IF;
  FOR v_share IN
    SELECT sh.source_id, sh.amount
    FROM cartlify.return_row_shares (v_row."orderId") AS sh
    WHERE sh.return_item_id = v_row.id AND sh.part = 'goods' AND sh.amount > 0
    ORDER BY sh.at DESC, sh.source_id DESC
  LOOP
    EXIT WHEN v_over <= 0;
    v_lost := LEAST(v_share.amount, v_over);
    UPDATE cartlify.money_log AS l
    SET meta = l.meta || jsonb_build_array(jsonb_build_object(
      'lost', v_lost, 'lostOrderItemId', v_row."orderItemId", 'lostReturnItemId', v_row.id
    ))
    WHERE l.id = v_share.source_id;
    v_over := v_over - v_lost;
  END LOOP;
END;
$$;

-- The sum of a statement the buyer has had back: what its lines of the goods, the delivery and the
-- way back gave less the deduction and what failed, sent by the provider or outside the app, and
-- what money already with the buyer pays of its rows by their marks (return_row_shares; never money
-- that did not reach the buyer, money_source_lost: the statement owes that sum again). Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_refunded_total (p_return_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(
      (
        SELECT -SUM(l.amount)
        FROM cartlify.money_log AS l
        WHERE l."returnId" = p_return_id AND l.purpose <> 'shipping'
      ),
      0
    )
    + COALESCE(
      (
        SELECT SUM(sh.amount)
        FROM cartlify.return_row_shares (
          (SELECT r."orderId" FROM cartlify.returns AS r WHERE r.id = p_return_id)
        ) AS sh
        WHERE sh.return_id = p_return_id
      ),
      0
    )
$$;

-- The shares of the money of an order that decisions gave its items and its delivery: one row a line
-- and an item (order_item_id, NULL for the delivery), from the meta of the decided lines of money
-- given back by hand or taken by a bank whose money reached the buyer (money_source_lost;
-- decide_money_use, share_money_line). Internal step.
CREATE OR REPLACE FUNCTION cartlify.money_shares_of_order (p_order_id integer) RETURNS TABLE (source_id integer, order_item_id integer, amount numeric) LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT
    l.id,
    (e.value ->> 'orderItemId')::integer,
    COALESCE((e.value ->> 'amount')::numeric, (e.value ->> 'delivery')::numeric)
  FROM cartlify.money_log AS l
  CROSS JOIN LATERAL jsonb_array_elements(l.meta) AS e (value)
  WHERE l."orderId" = p_order_id
    AND l."moneyUse" IS NOT NULL
    AND jsonb_typeof(l.meta) = 'array'
    AND cartlify.money_line_decided_later (l)
    AND NOT cartlify.money_source_lost (l.id)
    AND (e.value ? 'amount' OR e.value ? 'delivery')
$$;

-- What a row of a statement has had of its money: the goods of the transfers that pay it, on their
-- way or sent, and of the money sent outside the app, [{ returnItemId, amount }] in the meta (a
-- failure takes its part back), and what money already with the buyer paid of it (the goods of its
-- return_row_shares). A row is paid in parts when the payment held only some of it (the rest went outside the
-- app, or money already with the buyer paid some), and is refunded once its parts give all of its
-- amount; what it still owes is its amount less this. A row whose money moved stays in its statement
-- (split_return_rows), so the lines of the statement and its rows are all of its money. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_paid (p_item_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(
      (
        SELECT SUM(
          CASE WHEN l.event = 'money.refund_failed' THEN -1 ELSE 1 END * (e.value ->> 'amount')::numeric
        )
        FROM cartlify.money_log AS l
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
        ) AS e (value)
        WHERE l."returnId" = (SELECT i."returnId" FROM cartlify.return_items AS i WHERE i.id = p_item_id)
          AND l.purpose = 'return'
          AND l.part = 'goods'
          AND l.event IN ('money.refund', 'money.refund_failed', 'money.outside')
          AND (e.value ->> 'returnItemId')::integer = p_item_id
      ),
      0
    )
    + COALESCE(
      (
        SELECT SUM(sh.amount)
        FROM cartlify.return_row_shares (
          (SELECT r."orderId" FROM cartlify.return_items AS i JOIN cartlify.returns AS r ON r.id = i."returnId" WHERE i.id = p_item_id)
        ) AS sh
        WHERE sh.return_item_id = p_item_id AND sh.part = 'goods'
      ),
      0
    )
$$;

-- What a row of a statement still owes: its amount less what it had (return_row_paid). Internal
-- step.
CREATE OR REPLACE FUNCTION cartlify.return_row_owed (p_item_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT i.amount - cartlify.return_row_paid (i.id)
  FROM cartlify.return_items AS i
  WHERE i.id = p_item_id
$$;

-- The units of a row of a statement its money counts already: the units go with the part that ends
-- the money of the row (a line of its goods: what money already with the buyer pays of it carries
-- none, the own money that ends the row carries them all), a failure takes them back with its part. A part that goes again after a failure
-- carries only the units nothing else counts, so the reports count the units of a row once.
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_row_units_out (p_item_id integer) RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT (
    COALESCE(
      (
        SELECT SUM(
          CASE WHEN l.event = 'money.refund_failed' THEN -1 ELSE 1 END
          * COALESCE((e.value ->> 'quantity')::integer, 0)
        )
        FROM cartlify.money_log AS l
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(l.meta) = 'array' THEN l.meta ELSE '[]'::jsonb END
        ) AS e (value)
        WHERE l."returnId" = (SELECT i."returnId" FROM cartlify.return_items AS i WHERE i.id = p_item_id)
          AND l.purpose = 'return'
          AND l.part = 'goods'
          AND l.event IN ('money.refund', 'money.refund_failed', 'money.outside')
          AND (e.value ->> 'returnItemId')::integer = p_item_id
      ),
      0
    )
  )::integer
$$;

-- What the other statements of an order than the one named still owe for their rows (the rows whose
-- money is owed, their goods in, lost or on their way): the payment holds it before a way back.
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_others_owed (p_order_id integer, p_return_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM(cartlify.return_row_owed (i.id)), 0)
  FROM cartlify.return_items AS i
  JOIN cartlify.returns AS r ON r.id = i."returnId"
  WHERE r."orderId" = p_order_id
    AND i."returnId" <> p_return_id
    AND i.money IN ('not_refunded', 'failed')
    AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
$$;

-- What money already with the buyer pays now of the delivery that goes back with the rows named: the
-- goods of the rows it pays by their marks already (return_row_shares: what a row owes is the rest),
-- the delivery by the shares of it no row took yet (a row took it, "paidDelivery": none), the
-- earliest line first, at most p_delivery and p_cap. A list of { rowId (the last row), orderItemId
-- (null), sourceId, amount }. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_cover_plan (
  p_return_id integer,
  p_ids integer[],
  p_delivery numeric,
  p_cap numeric
) RETURNS jsonb LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id integer;
  v_left     numeric := LEAST(GREATEST(COALESCE(p_delivery, 0), 0), GREATEST(COALESCE(p_cap, 0), 0));
  v_plan     jsonb := '[]'::jsonb;
  v_source   record;
  v_take     numeric;
  v_last     integer := p_ids[cardinality(p_ids)];
BEGIN
  SELECT r."orderId" INTO v_order_id FROM cartlify.returns AS r WHERE r.id = p_return_id;
  IF v_left <= 0 OR v_last IS NULL OR EXISTS (
    SELECT 1
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = v_order_id AND i."paidDelivery" AND i.money <> 'refused'
  ) THEN
    RETURN v_plan;
  END IF;
  FOR v_source IN
    SELECT s.source_id, SUM(s.amount) AS amount
    FROM cartlify.money_shares_of_order (v_order_id) AS s
    WHERE s.order_item_id IS NULL
    GROUP BY s.source_id
    ORDER BY s.source_id
  LOOP
    EXIT WHEN v_left <= 0;
    v_take := LEAST(v_source.amount, v_left);
    CONTINUE WHEN v_take <= 0;
    v_plan := v_plan || jsonb_build_array(jsonb_build_object(
      'rowId', v_last, 'orderItemId', NULL, 'sourceId', v_source.source_id, 'amount', v_take
    ));
    v_left := v_left - v_take;
  END LOOP;
  RETURN v_plan;
END;
$$;

-- What the shares of the order have left would pay of the rows named and their delivery
-- (return_cover_plan), the sum. Internal step.
CREATE OR REPLACE FUNCTION cartlify.cover_return_rows (
  p_return_id integer,
  p_ids integer[],
  p_delivery numeric,
  p_cap numeric
) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(SUM((e.value ->> 'amount')::numeric), 0)
  FROM jsonb_array_elements(cartlify.return_cover_plan (p_return_id, p_ids, p_delivery, p_cap)) AS e (value)
$$;

-- Money already with the buyer pays the delivery that goes back with the rows named
-- (return_cover_plan): no line of the journal, the money moved once; the last row records that it
-- took the delivery back ("paidDelivery"), and the statement counts its sum again. The goods of the
-- rows its marks paid already (return_row_shares). The answer is { total, rows (none), delivery }.
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.write_return_cover (
  p_return_id integer,
  p_ids integer[],
  p_delivery numeric,
  p_cap numeric
) RETURNS jsonb LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_delivery numeric := COALESCE((
    SELECT SUM((e.value ->> 'amount')::numeric)
    FROM jsonb_array_elements(cartlify.return_cover_plan (p_return_id, p_ids, p_delivery, p_cap)) AS e (value)
  ), 0);
BEGIN
  IF v_delivery > 0 THEN
    UPDATE cartlify.return_items AS i
    SET "paidDelivery" = true
    WHERE i.id = p_ids[cardinality(p_ids)];
  END IF;
  UPDATE cartlify.returns AS r
  SET "refundedTotal" = cartlify.return_refunded_total (r.id)
  WHERE r.id = p_return_id;
  RETURN jsonb_build_object('total', v_delivery, 'rows', '{}'::jsonb, 'delivery', v_delivery);
END;
$$;

-- The delivery that goes back with the rows named, a price or 0: only when the buyer paid for a
-- delivery, no line of a transfer, of money sent outside the app or of a failure has taken it (a
-- transfer that failed gave it back), and the rows named make the order whole (every unit of every
-- item is in a row whose goods are expected, on the shelf, written off or lost and whose money is
-- in this call, on its way, back or owed after a failed transfer). Money already with the buyer
-- that paid a part of it (a row took it, "paidDelivery") leaves the rest, the price less the shares
-- of the delivery it had (return_cover_plan took them all): a transfer of the rest that failed gave
-- it back, so the next transfer sends it again. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_delivery_due (p_order_id integer, p_ids integer[]) RETURNS numeric LANGUAGE plpgsql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_delivery numeric;
BEGIN
  SELECT COALESCE(d.price, 0) INTO v_delivery FROM cartlify.order_deliveries AS d WHERE d."orderId" = p_order_id;

  IF COALESCE(v_delivery, 0) <= 0 THEN
    RETURN 0;
  END IF;

  IF COALESCE(
    (
      SELECT -SUM(l.amount)
      FROM cartlify.money_log AS l
      WHERE l."orderId" = p_order_id
        AND l.purpose = 'return'
        AND l.part = 'delivery'
        AND l.event IN ('money.refund', 'money.refund_failed', 'money.outside')
    ),
    0
  ) > 0 THEN
    RETURN 0;
  END IF;

  -- money already with the buyer paid it, all or a part: what is left of it
  IF EXISTS (
    SELECT 1
    FROM cartlify.return_items AS i
    JOIN cartlify.returns AS r ON r.id = i."returnId"
    WHERE r."orderId" = p_order_id AND i."paidDelivery" AND i.money <> 'refused'
  ) THEN
    v_delivery := v_delivery - LEAST(v_delivery, COALESCE((
      SELECT SUM(s.amount)
      FROM cartlify.money_shares_of_order (p_order_id) AS s
      WHERE s.order_item_id IS NULL
    ), 0));
    IF v_delivery <= 0 THEN
      RETURN 0;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cartlify.order_items AS oi
    WHERE oi."orderId" = p_order_id
      AND oi.quantity > COALESCE(
        (
          SELECT SUM(i.quantity)
          FROM cartlify.return_items AS i
          WHERE i."orderItemId" = oi.id
            AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
            AND (i.id = ANY (p_ids) OR i.money IN ('pending', 'refunded', 'failed'))
        ),
        0
      )
  ) THEN
    RETURN 0;
  END IF;

  RETURN v_delivery;
END;
$$;

-- What a statement still owes the buyer, for its card and the alerts of the money:
-- the rows whose money is owed (never sent, or whose transfer failed; a row refused owes
-- nothing), the delivery that goes with them (return_delivery_due) and the way back the shop pays
-- (return_way_back_owed); of it, what is due now (the rows whose goods are in, lost, or on their way
-- with the parcel confirmed, with their delivery: what a transfer takes), what the money already with
-- the buyer covers of that (cover_return_rows, counted only) and what is left of the payment at the
-- provider (money_paid_left). short: a transfer of the rows due would ask the provider for more
-- than is left of the payment, or the way back does not fit in it with them beside the money the
-- other statements of the order still owe (begin_return_refund: the way back waits for them, or goes
-- outside the app; left alone, it goes by a transfer of its own once it fits). Admin and root
-- (RETURN_FORBIDDEN otherwise); null for a statement that is not there. The answer is { rows,
-- delivery, wayBack, total, due, covered, paymentLeft, short }, the sums in text with two decimals.
CREATE OR REPLACE FUNCTION cartlify.return_money_left (p_return_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_return   record;
  v_ids      integer[];
  v_rows     numeric;
  v_delivery numeric := 0;
  v_way      numeric;
  v_due_ids  integer[];
  v_due      numeric;
  v_due_del  numeric := 0;
  v_covered  numeric := 0;
  v_left     numeric := 0;
  v_others   numeric := 0;
  v_shared     numeric := 0;
  v_shared_due numeric := 0;
BEGIN
  IF NOT cartlify.is_admin () THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;
  SELECT r.id, r."orderId", r."closedAt", o."paymentId"
  INTO v_return
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[]), COALESCE(SUM(cartlify.return_row_owed (i.id)), 0)
  INTO v_ids, v_rows
  FROM cartlify.return_items AS i
  WHERE i."returnId" = p_return_id AND i.money IN ('not_refunded', 'failed');

  IF cardinality(v_ids) > 0 THEN
    v_delivery := cartlify.return_delivery_due (v_return."orderId", v_ids);
  END IF;

  v_way := COALESCE(cartlify.return_way_back_owed (p_return_id), 0);

  SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[]), COALESCE(SUM(cartlify.return_row_owed (i.id)), 0)
  INTO v_due_ids, v_due
  FROM cartlify.return_items AS i
  WHERE i."returnId" = p_return_id
    AND i.money IN ('not_refunded', 'failed')
    AND (
      i.goods IN ('to_stock', 'written_off', 'lost')
      OR (i.goods = 'expected' AND EXISTS (
        SELECT 1 FROM cartlify.order_shipments AS sh
        WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop' AND sh."confirmedAt" IS NOT NULL
      ))
    );

  IF cardinality(v_due_ids) > 0 THEN
    v_due_del := cartlify.return_delivery_due (v_return."orderId", v_due_ids);
    v_covered := cartlify.cover_return_rows (p_return_id, v_due_ids, v_due_del, v_due + v_due_del);
  END IF;
  -- the rows whole: what their marks take of money already with the buyer is covered of them
  SELECT
    COALESCE(SUM(sh.amount) FILTER (WHERE sh.return_item_id = ANY (v_ids)), 0),
    COALESCE(SUM(sh.amount) FILTER (WHERE sh.return_item_id = ANY (v_due_ids)), 0)
  INTO v_shared, v_shared_due
  FROM cartlify.return_row_shares (v_return."orderId") AS sh
  WHERE sh.return_id = p_return_id AND sh.part = 'goods';
  v_rows := v_rows + v_shared;
  v_due := v_due + v_shared_due;
  v_covered := v_covered + v_shared_due;

  IF v_return."paymentId" IS NOT NULL THEN
    v_left := cartlify.money_paid_left (v_return."paymentId");
  END IF;

  -- the money the other statements of the order still owe: the payment holds it before a way back
  IF v_way > 0 THEN
    v_others := cartlify.return_others_owed (v_return."orderId", p_return_id);
  END IF;

  RETURN jsonb_build_object(
    'rows', to_char(v_rows, 'FM99999999990.00'),
    'delivery', to_char(v_delivery, 'FM99999999990.00'),
    'wayBack', to_char(v_way, 'FM99999999990.00'),
    'total', to_char(v_rows + v_delivery + v_way, 'FM99999999990.00'),
    'due', to_char(v_due + v_due_del, 'FM99999999990.00'),
    'covered', to_char(v_covered, 'FM99999999990.00'),
    'paymentLeft', to_char(v_left, 'FM99999999990.00'),
    'short', (cardinality(v_due_ids) > 0 AND v_due + v_due_del - v_covered > v_left)
      OR (v_way > 0 AND v_due + v_due_del - v_covered + v_way + v_others > v_left)
  );
END;
$$;

-- The delivery that really went back with a statement of the order: the sum of the delivery lines
-- of the transfers that were sent (not the ones in transit, not the ones that failed before they
-- were sent) and of the money sent outside the app, as a price. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_delivery_sent (p_order_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(-SUM(l.amount), 0)
  FROM cartlify.money_log AS l
  LEFT JOIN cartlify.money_log AS c ON c.id = l."coversId"
  WHERE l."orderId" = p_order_id
    AND l.purpose = 'return'
    AND l.part = 'delivery'
    AND (
      (l.event = 'money.refund' AND l.state = 'sent')
      OR l.event = 'money.outside'
      OR (l.event = 'money.refund_failed' AND c.state = 'sent')
    )
$$;

-- Counts again the sum a statement gave back (return_refunded_total) at every line of the money
-- journal that names it, and of the statements of the order of a failure or money sent another way
-- of money already with the buyer (its marks on rows took it, return_row_shares), so each statement
-- always carries it. Counts again at every line of the money journal that names
-- the statement (a trigger), so the statement always carries it; the money the shop pays a carrier is
-- not the buyer's. Internal: a trigger, it runs as the owner whoever wrote the line.
CREATE OR REPLACE FUNCTION cartlify.money_log_count_return () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.returns AS r
  SET "refundedTotal" = cartlify.return_refunded_total (r.id)
  WHERE r.id = NEW."returnId"
     OR (
       -- the money of a line the marks of rows may take failed or went another way: every statement
       -- of the order counts again (a source that failed is no more among the shares)
       NEW."coversId" IS NOT NULL AND NEW.event IN ('money.refund_failed', 'money.outside')
       AND NEW."returnId" IS NULL AND r."orderId" = NEW."orderId"
     );

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_log_count_return ON cartlify.money_log;

CREATE TRIGGER trg_money_log_count_return
AFTER INSERT OR UPDATE OF "returnId" ON cartlify.money_log FOR EACH ROW
EXECUTE FUNCTION cartlify.money_log_count_return ();

-- Starts a transfer of money back for rows of a statement (the first of the three steps: this
-- function in one transaction, the provider asked outside any transaction, settle_money_refund
-- when the provider answers or its event comes). Admin or root (RETURN_FORBIDDEN); rows whose money
-- waits for root or an admin with the right of the money (return_items."moneyAwaitsManager": an
-- admin without it put their goods on the shelf) only for such a person, whose transfer takes the
-- mark off the rows of the statement (RETURN_FORBIDDEN for anyone else, the system too). p_item_ids names
-- the rows (all that can be refunded when null): a row waits for its money (RETURN_ITEM_NOT_REFUNDABLE
-- otherwise: its goods were not accepted or did not arrive, or its money is on its way or back); a
-- row whose goods are still expected is paid ahead only when the proof of the buyer is confirmed
-- (RETURN_PROOF_REQUIRED). While a dispute of the payment is open at the bank nothing is sent
-- (RETURN_REFUND_DISPUTED: the bank gives the money back, the shop would pay twice), unless the
-- provider says the payment can still be refunded to settle it; while a refund made by hand in the
-- dashboard of the payment waits for the decision of root on what it was (RETURN_HAND_REFUND_PENDING),
-- and while what the bank took for a lost dispute of it does (RETURN_BANK_MONEY_PENDING). Only root or an admin
-- root allowed to handle the money (money_manager) lowers what
-- a row refunds (p_reductions, a list of { itemId, amount, note }: the amount is above 0, above what a
-- row paid in part had already, and not above the price of the units, the note says why,
-- RETURN_AMOUNT_INVALID). The delivery goes back,
-- all of it, with the last row of the call that makes the order whole (return_delivery_due); the way
-- back the buyer owes is taken off (p_shipping_deduction, an admin or root: only a withdrawal whose
-- contract says the buyer pays, RETURN_DEDUCTION_NOT_ALLOWED, above 0 and leaving the transfer above
-- 0, RETURN_DEDUCTION_INVALID, at most what the parcel back to the shop cost the shop less what
-- other transfers took, RETURN_DEDUCTION_EXCEEDS_COST: a parcel that took goods not accepted back to
-- the buyer is not the way back). The way back the shop owes the buyer (return_way_back_owed) goes
-- with the transfer that leaves no row of the statement owed, as a part of its own, when the payment
-- holds it with the rest and with the money still owed by the other statements of the order: the
-- goods go first, a way back that does not fit stays owed. A way back left alone (no row of the
-- statement is owed, and the call names, lowers and takes off nothing) goes by a transfer of its own,
-- one part way_back, when the payment holds it beside the money the other statements of the order
-- still owe (RETURN_REFUND_EXCEEDS_PAID otherwise: it waits for them, or goes outside the app); the
-- answer then names no row. Nothing owed at all is RETURN_ITEMS_REQUIRED. What decisions
-- gave the items of the rows and the delivery of the money sent by hand or taken by a bank pays
-- first: the goods by the marks of the rows (return_row_shares: a row owes the rest), the delivery
-- that no row took yet (write_return_cover; no line, the money moved once): the provider is asked
-- for the rest only, and a row it pays all of is refunded at once. The transfer is written in parts into the money journal under one new key: the goods (below
-- 0, with the rows it pays in the meta, each with what the transfer pays of it), the delivery (below
-- 0), the deduction (above 0), all in transit; the sum of the parts is what the provider is asked for, at most what is left of the payment. A row owes what it
-- did not have yet (return_row_paid): a payment that holds less than the transfer gets what is left
-- of it, taken off the goods of the last rows, never off what money already with the buyer covers
-- of them; those rows owe the rest (outside the app, mark_return_refunded_outside), the rows the
-- provider pays nothing of are not in the transfer, and the goods part names each row with what it
-- pays of it, and with its units only when it pays the rest of it (the reports count the units once). With nothing left of the payment, or a deduction for the way back in a transfer that
-- does not fit, RETURN_REFUND_EXCEEDS_PAID. When the covering money is all of it nothing is asked of the
-- provider: the lines are sent at once, the rows are refunded and the key is null; rows lowered
-- down to what money already with the buyer pays of them are refunded with nothing sent. The rows
-- become pending (or refunded); the goods line names them. The answer says what to ask the
-- provider for: { key, returnId, orderId, provider, paymentId, amount, itemIds, lowered, deduction,
-- wayBack, covered, settled }, lowered: the rows root lowered in this call, { itemId, from, to,
-- note }. The journal of the statements gets a line for each row lowered (return.amount_lower), one
-- for the rows and the delivery money already with the buyer paid (return.money_covered, no sums),
-- and one for the transfer with its lines of the money journal (return.refund).
CREATE OR REPLACE FUNCTION cartlify.begin_return_refund (
  p_return_id integer,
  p_item_ids integer[],
  p_reductions jsonb,
  p_shipping_deduction numeric DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_order_id   integer;
  v_user_id    integer;
  v_proof      timestamp;
  v_provider   cartlify."PaymentProvider";
  v_payment_id text;
  v_paid_at    timestamp;
  v_key        text;
  v_ids        integer[];
  v_row        record;
  v_red        jsonb;
  v_seen       integer[] := ARRAY[]::integer[];
  v_count      integer := 0;
  v_price      numeric;
  v_amount     numeric;
  v_old        numeric;
  v_lowered    jsonb := '[]'::jsonb;
  v_basis      cartlify."ReturnBasis";
  v_payer      cartlify."ReturnShippingPayer";
  v_left       numeric;
  v_goods      numeric;
  v_delivery   numeric;
  v_deduction  numeric := 0;
  v_sum        numeric;
  v_cover      numeric := 0;
  v_net        numeric;
  v_last       integer;
  v_money_ids  integer[] := ARRAY[]::integer[];
  v_rest       numeric;
  v_base       jsonb;
  v_way        numeric := 0;
  v_needs      jsonb;
  v_short      numeric;
  v_take       numeric;
  v_lines      jsonb;
  v_paid       jsonb;
  v_own        jsonb;
BEGIN
  IF NOT cartlify.is_admin () THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the changes of the money of the payment one after another, the payment before the order (a
  -- refund made by hand recorded at the same time waits, and is seen by the checks below)
  PERFORM cartlify.lock_money_payment (o."paymentId")
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id AND o."paymentId" IS NOT NULL;

  v_order_id := cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  SELECT sh."confirmedAt" INTO v_proof
  FROM cartlify.order_shipments AS sh
  WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop';

  SELECT o."paymentProvider", o."paymentId", o."paidAt", o."userId"
  INTO v_provider, v_payment_id, v_paid_at, v_user_id
  FROM cartlify.orders AS o
  WHERE o.id = v_order_id;

  IF v_payment_id IS NULL OR v_paid_at IS NULL THEN
    RAISE EXCEPTION 'RETURN_ORDER_NOT_RETURNABLE';
  END IF;

  -- a dispute of the payment that is open at the bank: the bank settles it; the provider may say the
  -- payment can still be refunded to settle it
  IF EXISTS (
    SELECT 1
    FROM cartlify.payment_disputes AS d
    WHERE d."paymentId" = v_payment_id
      AND d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      AND NOT d."isChargeRefundable"
  ) THEN
    RAISE EXCEPTION 'RETURN_REFUND_DISPUTED';
  END IF;

  -- a refund made by hand in the dashboard of the payment of the order that nobody said what it was
  -- for yet (decide_money_use): it may be what the buyer is owed, and the transfer would send it
  -- twice. A refund by hand of another payment (a late one) is not the money of the order
  IF EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    WHERE l."paymentId" = v_payment_id
      AND l.purpose = 'hand'
      AND cartlify.money_line_decided_later (l)
      AND l."moneyUse" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      )
  ) THEN
    RAISE EXCEPTION 'RETURN_HAND_REFUND_PENDING';
  END IF;

  -- what the bank took for a lost dispute of the payment waits for the decision of what it was for
  IF EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    JOIN cartlify.payment_disputes AS d ON d.id = l."disputeId"
    WHERE l."paymentId" = v_payment_id
      AND l.event = 'money.dispute_withdrawn'
      AND l."moneyUse" IS NULL
      AND d.status = 'lost'
  ) THEN
    RAISE EXCEPTION 'RETURN_BANK_MONEY_PENDING';
  END IF;

  IF p_item_ids IS NULL THEN
    SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[])
    INTO v_ids
    FROM cartlify.return_items AS i
    WHERE i."returnId" = p_return_id
      AND i.money IN ('not_refunded', 'failed')
      AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
      AND (i.goods <> 'expected' OR v_proof IS NOT NULL);
  ELSE
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::integer[])
    INTO v_ids
    FROM unnest(p_item_ids) AS x;
  END IF;

  -- the money of rows an admin without the right of the money put back on the shelf waits for root
  -- or an admin with the right: their transfer takes the mark off the rows it sends (their decision
  -- on that money; item 4 of the last round of the logic), the others keep it and keep the statement
  -- before them; anyone else is refused it (the system never sends such money by itself)
  IF cartlify.money_manager () THEN
    UPDATE cartlify.return_items AS i
    SET "moneyAwaitsManager" = false
    WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id AND i."moneyAwaitsManager";
  ELSIF EXISTS (
    SELECT 1 FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id AND i."moneyAwaitsManager"
  ) THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the way back left alone: no row of the statement is
  -- owed, the shop still owes the way back, and the call asks for all there is to send
  IF cardinality(v_ids) = 0 AND p_item_ids IS NULL
     AND (p_reductions IS NULL OR p_reductions = '[]'::jsonb)
     AND p_shipping_deduction IS NULL
     AND NOT EXISTS (
       SELECT 1
       FROM cartlify.return_items AS i
       WHERE i."returnId" = p_return_id
         AND i.money IN ('not_refunded', 'failed')
         AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
     ) THEN
    v_way := COALESCE(cartlify.return_way_back_owed (p_return_id), 0);
  END IF;

  IF v_way > 0 THEN
    -- the money the other statements of the order still owe comes first
    IF v_way + cartlify.return_others_owed (v_order_id, p_return_id)
       > cartlify.money_paid_left (v_payment_id) THEN
      RAISE EXCEPTION 'RETURN_REFUND_EXCEEDS_PAID';
    END IF;

    v_key := 'refund:' || gen_random_uuid()::text;

    SELECT max(i.id) INTO v_last FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id;

    v_money_ids := v_money_ids || cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.refund',
        'purpose', 'return',
        'part', 'way_back',
        'amount', -v_way,
        'orderId', v_order_id,
        'userId', v_user_id,
        'returnId', p_return_id,
        'provider', v_provider,
        'paymentId', v_payment_id,
        'transferKey', v_key,
        'state', 'in_transit',
        'meta', jsonb_build_array(jsonb_build_object('returnItemId', v_last, 'amount', v_way))
      )
    );

    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.refund',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('moneyLogIds', to_jsonb(v_money_ids)))
      )
    );

    PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);

    RETURN jsonb_build_object(
      'key', v_key,
      'returnId', p_return_id,
      'orderId', v_order_id,
      'provider', v_provider::text,
      'paymentId', v_payment_id,
      'amount', to_char(v_way, 'FM99999999990.00'),
      'itemIds', '[]'::jsonb,
      'lowered', '[]'::jsonb,
      'deduction', '0.00',
      'wayBack', to_char(v_way, 'FM99999999990.00'),
      'covered', '0.00',
      'settled', false
    );
  END IF;

  IF cardinality(v_ids) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;

  -- money ahead of the goods (rows whose goods still wait, on a confirmed proof) goes back only by root
  -- or an admin root allowed to handle the money; the money of goods the shop has back by any admin,
  -- and the system that works by itself passes
  IF cartlify.current_actor_id () IS NOT NULL
     AND NOT cartlify.money_manager ()
     AND EXISTS (
       SELECT 1 FROM cartlify.return_items AS i
       WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id AND i.goods = 'expected'
     ) THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  FOR v_row IN
    SELECT i.id, i.goods, i.money
    FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id
    ORDER BY i.id
    FOR UPDATE OF i
  LOOP
    v_count := v_count + 1;

    IF v_row.money NOT IN ('not_refunded', 'failed')
       OR v_row.goods NOT IN ('expected', 'to_stock', 'written_off', 'lost') THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_REFUNDABLE';
    END IF;

    IF v_row.goods = 'expected' AND v_proof IS NULL THEN
      RAISE EXCEPTION 'RETURN_PROOF_REQUIRED';
    END IF;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
  END IF;

  -- what root lowers: each row once, an amount not above the price of its units, with the reason
  IF p_reductions IS NOT NULL THEN
    IF jsonb_typeof(p_reductions) <> 'array' THEN
      RAISE EXCEPTION 'RETURN_AMOUNT_INVALID';
    END IF;

    IF jsonb_array_length(p_reductions) > 0 AND NOT cartlify.money_manager () THEN
      RAISE EXCEPTION 'RETURN_FORBIDDEN';
    END IF;

    FOR v_red IN SELECT e.value FROM jsonb_array_elements(p_reductions) AS e LOOP
      IF jsonb_typeof(v_red) <> 'object'
         OR jsonb_typeof(v_red -> 'itemId') IS DISTINCT FROM 'number'
         OR (v_red ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
         OR (v_red ->> 'itemId')::bigint > 2147483647 THEN
        RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
      END IF;

      IF NOT ((v_red ->> 'itemId')::integer = ANY (v_ids)) THEN
        RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
      END IF;

      IF (v_red ->> 'itemId')::integer = ANY (v_seen) THEN
        RAISE EXCEPTION 'RETURN_ITEMS_REPEATED';
      END IF;

      v_seen := v_seen || (v_red ->> 'itemId')::integer;

      IF jsonb_typeof(v_red -> 'amount') IS DISTINCT FROM 'number'
         OR (v_red ->> 'amount') !~ '^[0-9]{1,8}(\.[0-9]{1,2})?$' THEN
        RAISE EXCEPTION 'RETURN_AMOUNT_INVALID';
      END IF;

      v_amount := (v_red ->> 'amount')::numeric;

      SELECT oi."unitPrice" * i.quantity, i.amount
      INTO v_price, v_old
      FROM cartlify.return_items AS i
      JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
      WHERE i.id = (v_red ->> 'itemId')::integer;

      -- a row lowered to nothing could never be settled: it has no money to send and its goods
      -- are back, so it would keep the statement open; a row paid in part keeps more than it had,
      -- and never less than what money already with the buyer pays of it (lowered down to that, it
      -- is paid all of with nothing to send)
      IF v_amount <= 0 OR v_amount > v_price
         OR v_amount < cartlify.return_row_paid ((v_red ->> 'itemId')::integer)
         OR (v_amount = cartlify.return_row_paid ((v_red ->> 'itemId')::integer) AND NOT EXISTS (
           SELECT 1 FROM cartlify.return_row_shares (v_order_id) AS sh
           WHERE sh.return_item_id = (v_red ->> 'itemId')::integer AND sh.part = 'goods' AND sh.amount > 0
         )) THEN
        RAISE EXCEPTION 'RETURN_AMOUNT_INVALID';
      END IF;

      IF v_amount < v_price AND (jsonb_typeof(v_red -> 'note') IS DISTINCT FROM 'string'
         OR btrim(v_red ->> 'note') = '' OR char_length(btrim(v_red ->> 'note')) > 500) THEN
        RAISE EXCEPTION 'RETURN_AMOUNT_NOTE_REQUIRED';
      END IF;

      UPDATE cartlify.return_items AS i
      SET amount = v_amount,
          "amountNote" = CASE WHEN v_amount < v_price THEN btrim(v_red ->> 'note') ELSE NULL END
      WHERE i.id = (v_red ->> 'itemId')::integer;

      IF v_amount <> v_old THEN
        v_lowered := v_lowered || jsonb_build_array(
          jsonb_build_object(
            'itemId', (v_red ->> 'itemId')::integer,
            'from', to_char(v_old, 'FM99999999990.00'),
            'to', to_char(v_amount, 'FM99999999990.00'),
            'note', CASE WHEN v_amount < v_price THEN btrim(v_red ->> 'note') END
          )
        );

        -- the note is a field of its own: audit_meta_anonymized knows it by its name
        PERFORM cartlify.log_return_step (
          p_return_id,
          'return.amount_lower',
          cartlify.return_step_meta (
            jsonb_build_array(
              jsonb_build_array('itemId', (v_red ->> 'itemId')::integer),
              jsonb_build_array('amount', v_old, v_amount),
              jsonb_build_array('note', CASE WHEN v_amount < v_price THEN btrim(v_red ->> 'note') END)
            )
          )
        );
      END IF;
    END LOOP;
  END IF;

  v_last := v_ids[cardinality(v_ids)];

  -- what the rows still owe (a row paid in part owes the rest), worked out before the lines that
  -- pay it are written
  SELECT jsonb_object_agg(i.id::text, cartlify.return_row_owed (i.id)), COALESCE(SUM(cartlify.return_row_owed (i.id)), 0)
  INTO v_needs, v_goods
  FROM cartlify.return_items AS i
  WHERE i.id = ANY (v_ids);

  -- the delivery: with the last row of the call, when this call makes the order whole and no line
  -- of the order has taken it
  v_delivery := cartlify.return_delivery_due (v_order_id, v_ids);

  -- what the failed transfers of these rows meant to take for the way back the buyer owes: taken
  -- off again, as the money outside the app does (the buyer would get it too otherwise)
  SELECT COALESCE(SUM((e.value ->> 'amount')::numeric), 0)
  INTO v_deduction
  FROM cartlify.return_items AS i
  JOIN LATERAL (
    SELECT max(x.id) AS id
    FROM cartlify.money_log AS x
    WHERE x.event = 'money.refund_failed' AND x.part = 'goods' AND x."returnId" = i."returnId"
      AND i.id IN (SELECT n.return_item_id FROM cartlify.money_line_return_rows (x.id) AS n)
  ) AS fl ON true
  JOIN cartlify.money_log AS f ON f.id = fl.id
  JOIN cartlify.money_log AS g ON g.id = f."coversId"
  JOIN cartlify.money_log AS d
    ON d."transferKey" = g."transferKey" AND d.event = 'money.refund' AND d.part = 'deduction'
  CROSS JOIN LATERAL jsonb_array_elements(d.meta) AS e (value)
  WHERE i.id = ANY (v_ids) AND i.money = 'failed' AND (e.value ->> 'returnItemId')::integer = i.id;

  -- the way back the buyer owes: a withdrawal whose contract says the buyer pays (an order without
  -- a contract told the buyer nothing, so the shop pays, art. 14(1)), at most what the parcel back
  -- to the shop cost the shop less what other transfers took for it; the transfer stays above 0
  IF p_shipping_deduction IS NOT NULL THEN
    IF p_shipping_deduction <= 0 OR p_shipping_deduction > 99999999.99
       OR p_shipping_deduction <> round(p_shipping_deduction, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_INVALID';
    END IF;

    SELECT r.basis INTO v_basis FROM cartlify.returns AS r WHERE r.id = p_return_id;
    SELECT o."returnShippingPaidBy" INTO v_payer FROM cartlify.orders AS o WHERE o.id = v_order_id;

    -- a parcel that went back (a refusal: not collected, refused at the door, a wrong address) is no
    -- way back of the buyer: nothing is kept for it, whoever the contract says pays it
    IF v_basis <> 'withdrawal' OR v_payer IS DISTINCT FROM 'buyer'
       OR (SELECT r.reason FROM cartlify.returns AS r WHERE r.id = p_return_id) = 'refused' THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_NOT_ALLOWED';
    END IF;

    SELECT
      COALESCE(-SUM(l.amount) FILTER (WHERE l.purpose = 'shipping' AND sh.direction = 'to_shop'), 0)
      - COALESCE(SUM(l.amount) FILTER (WHERE l.purpose = 'return' AND l.part = 'deduction'), 0)
    INTO v_left
    FROM cartlify.money_log AS l
    LEFT JOIN cartlify.order_shipments AS sh ON sh.id = l."orderShipmentId"
    WHERE l."returnId" = p_return_id;

    IF v_deduction + p_shipping_deduction > v_left THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_EXCEEDS_COST';
    END IF;

    v_deduction := v_deduction + p_shipping_deduction;
  END IF;

  v_sum := v_goods + v_delivery - v_deduction;
  -- rows lowered down to what money already with the buyer pays of them: paid all of, nothing to send
  IF v_sum <= 0 AND p_shipping_deduction IS NULL AND v_delivery = 0 AND v_lowered <> '[]'::jsonb
     AND NOT EXISTS (
       SELECT 1 FROM cartlify.return_items AS i WHERE i.id = ANY (v_ids) AND cartlify.return_row_owed (i.id) > 0
     ) THEN
    UPDATE cartlify.return_items AS i
    SET money = 'refunded'
    WHERE i.id = ANY (v_ids);
    UPDATE cartlify.returns AS r
    SET "refundedTotal" = cartlify.return_refunded_total (r.id)
    WHERE r.id = p_return_id;
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.money_covered',
      cartlify.return_step_meta (jsonb_build_array(jsonb_build_array('itemIds', to_jsonb(v_ids))))
    );
    PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);
    RETURN jsonb_build_object(
      'key', NULL, 'returnId', p_return_id, 'orderId', v_order_id, 'provider', v_provider::text,
      'paymentId', v_payment_id, 'amount', '0.00', 'itemIds', to_jsonb(v_ids), 'lowered', v_lowered,
      'deduction', '0.00', 'wayBack', '0.00', 'covered', '0.00', 'settled', true
    );
  END IF;
  IF v_sum <= 0 THEN
    IF p_shipping_deduction IS NOT NULL THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_INVALID';
    END IF;
    RAISE EXCEPTION 'RETURN_REFUND_AMOUNT_INVALID';
  END IF;

  -- the way back the shop owes goes with the last of the money of the statement: no other row of
  -- it is owed after this transfer
  IF NOT EXISTS (
    SELECT 1
    FROM cartlify.return_items AS i
    WHERE i."returnId" = p_return_id
      AND NOT (i.id = ANY (v_ids))
      AND i.money IN ('not_refunded', 'failed')
      AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
  ) THEN
    v_way := cartlify.return_way_back_owed (p_return_id);
  END IF;

  -- money that already reached the buyer another way and is tied to this statement is used first
  v_cover := cartlify.cover_return_rows (p_return_id, v_ids, v_delivery, v_sum);
  v_net := v_sum + v_way - v_cover;

  -- the payment holds the goods first, of this statement and of the other statements of the order
  -- whose money is still owed: a way back that does not fit with them stays owed
  IF v_way > 0
     AND v_net + cartlify.return_others_owed (v_order_id, p_return_id) > cartlify.money_paid_left (v_payment_id) THEN
    v_way := 0;
    v_net := v_sum - v_cover;
  END IF;

  v_left := cartlify.money_paid_left (v_payment_id);

  -- the payment holds less than the transfer (a compensation or a loss took some of it): the
  -- provider sends what is left, taken off the goods of the last rows and never off what money
  -- already with the buyer covers of them; those rows owe the rest, which goes outside the app
  -- (mark_return_refunded_outside), and the rows the provider pays nothing of wait whole. A transfer
  -- that takes a deduction for the way back off goes whole or not at all
  IF v_net > v_left THEN
    IF v_left <= 0 OR v_deduction > 0 THEN
      RAISE EXCEPTION 'RETURN_REFUND_EXCEEDS_PAID';
    END IF;

    v_short := v_net - v_left;

    FOR v_k IN REVERSE cardinality(v_ids) .. 1 LOOP
      EXIT WHEN v_short <= 0;

      -- what the row still owes (return_row_owed): the shortfall comes off that, never off what
      -- was paid of the row already; money already with the buyer pays only the delivery here
      v_rest := (v_needs ->> v_ids[v_k]::text)::numeric;
      v_take := LEAST(GREATEST(v_rest, 0), v_short);
      v_needs := jsonb_set(v_needs, ARRAY[v_ids[v_k]::text], to_jsonb(v_rest - v_take));
      v_short := v_short - v_take;
    END LOOP;

    IF v_short > 0 THEN
      RAISE EXCEPTION 'RETURN_REFUND_EXCEEDS_PAID';
    END IF;

    SELECT COALESCE(array_agg(x ORDER BY x), ARRAY[]::integer[])
    INTO v_ids
    FROM unnest(v_ids) AS x
    WHERE (v_needs ->> x::text)::numeric > 0;

    -- the provider pays some of the goods, or the transfer is not made
    IF cardinality(v_ids) = 0 THEN
      RAISE EXCEPTION 'RETURN_REFUND_EXCEEDS_PAID';
    END IF;

    v_last := v_ids[cardinality(v_ids)];

    SELECT COALESCE(SUM((v_needs ->> x::text)::numeric), 0) INTO v_goods FROM unnest(v_ids) AS x;

    v_sum := v_goods + v_delivery;
    v_cover := cartlify.cover_return_rows (p_return_id, v_ids, v_delivery, v_sum);
    v_net := v_sum - v_cover;
  END IF;

  IF v_net > v_left THEN
    RAISE EXCEPTION 'RETURN_REFUND_EXCEEDS_PAID';
  END IF;

  -- the key of the request, ours: the provider keeps it in the refund as its metadata and uses it
  -- as the key of the idempotency; nothing to ask for when the money that is there covers it all
  v_key := CASE WHEN v_net > 0 THEN 'refund:' || gen_random_uuid()::text END;

  v_base := jsonb_build_object(
    'event', 'money.refund',
    'purpose', 'return',
    'orderId', v_order_id,
    'userId', v_user_id,
    'returnId', p_return_id,
    'provider', v_provider,
    'paymentId', v_payment_id,
    'transferKey', v_key,
    'state', CASE WHEN v_net > 0 THEN 'in_transit' ELSE 'sent' END
  );

  -- the money already with the buyer pays first, in the rows; the lines are what the transfer sends
  v_paid := cartlify.write_return_cover (p_return_id, v_ids, v_delivery, v_sum);
  v_own := (
    SELECT COALESCE(jsonb_object_agg(x.id::text, x.own), '{}'::jsonb)
    FROM (
      SELECT i.id, (v_needs ->> i.id::text)::numeric - COALESCE((v_paid -> 'rows' ->> i.id::text)::numeric, 0) AS own
      FROM cartlify.return_items AS i
      WHERE i.id = ANY (v_ids)
    ) AS x
    WHERE x.own > 0
  );

  -- the goods and the delivery in one statement: one credit note of both
  v_lines := '[]'::jsonb;
  IF v_own <> '{}'::jsonb THEN
    v_lines := jsonb_build_array(
      v_base || jsonb_build_object(
        'part', 'goods',
        'amount', -(SELECT SUM(x.value::numeric) FROM jsonb_each_text(v_own) AS x),
        'meta', (
          SELECT jsonb_agg(
            jsonb_build_object(
              'returnItemId', i.id, 'productId', oi."productId", 'variantId', oi."variantId",
              'amount', (v_own ->> i.id::text)::numeric,
              -- the units go with the part that ends the money of the row, once
              'quantity', CASE
                WHEN (v_own ->> i.id::text)::numeric < cartlify.return_row_owed (i.id) THEN 0
                ELSE i.quantity - cartlify.return_row_units_out (i.id)
              END
            )
            ORDER BY i.id
          )
          FROM cartlify.return_items AS i
          JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
          WHERE (v_own ->> i.id::text) IS NOT NULL
        )
      )
    );
  END IF;
  IF v_delivery - (v_paid ->> 'delivery')::numeric > 0 THEN
    v_lines := v_lines || jsonb_build_array(
      v_base || jsonb_build_object(
        'part', 'delivery',
        'amount', -(v_delivery - (v_paid ->> 'delivery')::numeric),
        'meta', jsonb_build_array(jsonb_build_object(
          'returnItemId', v_last, 'amount', v_delivery - (v_paid ->> 'delivery')::numeric
        ))
      )
    );
  END IF;
  IF jsonb_array_length(v_lines) > 0 THEN
    v_money_ids := cartlify.log_money_changes (v_lines);
  END IF;

  IF v_deduction > 0 THEN
    v_money_ids := v_money_ids || cartlify.log_money_change (
      v_base || jsonb_build_object(
        'part', 'deduction',
        'amount', v_deduction,
        'meta', jsonb_build_array(jsonb_build_object('returnItemId', v_last, 'amount', v_deduction))
      )
    );
  END IF;

  IF v_way > 0 THEN
    v_money_ids := v_money_ids || cartlify.log_money_change (
      v_base || jsonb_build_object(
        'part', 'way_back',
        'amount', -v_way,
        'meta', jsonb_build_array(jsonb_build_object('returnItemId', v_last, 'amount', v_way))
      )
    );
  END IF;

  -- a row the money already with the buyer paid all of is refunded now; the others wait for the
  -- transfer, which names them
  UPDATE cartlify.return_items AS i
  SET money = CASE
        WHEN v_net > 0 AND (v_own ->> i.id::text) IS NOT NULL THEN 'pending'::cartlify."ReturnMoney"
        ELSE 'refunded'::cartlify."ReturnMoney"
      END
  WHERE i.id = ANY (v_ids);

  -- the rows money already with the buyer paid all of, and the delivery it paid
  IF (v_paid ->> 'delivery')::numeric > 0
     OR EXISTS (SELECT 1 FROM unnest(v_ids) AS x WHERE v_own -> x::text IS NULL) THEN
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.money_covered',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array(
            'itemIds',
            (SELECT jsonb_agg(x ORDER BY x) FROM unnest(v_ids) AS x WHERE v_own -> x::text IS NULL)
          ),
          jsonb_build_array('delivery', CASE WHEN (v_paid ->> 'delivery')::numeric > 0 THEN true END)
        )
      )
    );
  END IF;

  IF cardinality(v_money_ids) > 0 THEN
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.refund',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('moneyLogIds', to_jsonb(v_money_ids)))
      )
    );
  END IF;

  PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);

  RETURN jsonb_build_object(
    'key', v_key,
    'returnId', p_return_id,
    'orderId', v_order_id,
    'provider', v_provider::text,
    'paymentId', v_payment_id,
    'amount', to_char(v_net, 'FM99999999990.00'),
    'itemIds', to_jsonb(v_ids),
    'lowered', v_lowered,
    'deduction', to_char(v_deduction, 'FM99999999990.00'),
    'wayBack', to_char(v_way, 'FM99999999990.00'),
    'covered', to_char(v_cover + COALESCE((
      SELECT SUM(sh.amount) FROM cartlify.return_row_shares (v_order_id) AS sh
      WHERE sh.return_item_id = ANY (v_ids) AND sh.part = 'goods'
    ), 0), 'FM99999999990.00'),
    'settled', v_net = 0
  );
END;
$$;

-- Root records that the money a statement owes went back outside the app (a bank transfer, cash,
-- another way): all of the rest of it, the limit of the payment does not hold here, the debt of the
-- statement does. Root or an admin root allowed to handle the money (money_manager), with an
-- account, only (RETURN_FORBIDDEN); not while a dispute of the payment is open
-- (RETURN_REFUND_DISPUTED: the bank settles it, the money would go twice) or a refund by hand of the
-- payment waits for the decision of root or for the statement root decided it covers
-- (RETURN_HAND_REFUND_PENDING). p_item_ids names the rows (all that are owed when null): a row whose
-- money is owed, never tried or whose last transfer failed, with its goods in, lost or on their way
-- with the parcel confirmed (RETURN_ITEM_NOT_REFUNDABLE, RETURN_PROOF_REQUIRED); the way back the
-- shop owes goes with them (return_way_back_owed), and alone when no row is owed; nothing owed at
-- all, RETURN_NOTHING_OWED. The way, a note (RETURN_OUTSIDE_NOTE_REQUIRED) and the day it really
-- happened are required (RETURN_OUTSIDE_AT_INVALID: not before the order was paid, never of the
-- future). The money is written into the money journal in parts (money.outside): the goods of the
-- rows (below 0, with the rows in the meta), the delivery that goes with them when they make the
-- order whole, the deduction (what the failed transfers of the rows meant to take for the way back
-- the buyer owes, and p_shipping_deduction, the rules of begin_return_refund), the way back, and
-- first what money the buyer already has pays (the rows by their marks, the delivery by
-- write_return_cover): only the rest went
-- outside the app. A row owes what it did not have yet (a row a transfer
-- paid in part owes the rest, return_row_paid). The rows become refunded; the goods line names them. The
-- answer is { returnId, orderId, itemIds, amount, wayBack, covered }, amount what went outside.
CREATE OR REPLACE FUNCTION cartlify.mark_return_refunded_outside (
  p_return_id integer,
  p_item_ids integer[],
  p_method cartlify."OutsideMethod",
  p_note text,
  p_at timestamp without time zone,
  p_shipping_deduction numeric DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor      integer := cartlify.current_actor_id();
  v_now        timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_order_id   integer;
  v_user_id    integer;
  v_provider   cartlify."PaymentProvider";
  v_payment_id text;
  v_paid_at    timestamp;
  v_proof      timestamp;
  v_note       text := btrim(p_note);
  v_ids        integer[];
  v_row        record;
  v_count      integer := 0;
  v_goods      numeric := 0;
  v_delivery   numeric := 0;
  v_deduction  numeric := 0;
  v_way        numeric;
  v_basis      cartlify."ReturnBasis";
  v_payer      cartlify."ReturnShippingPayer";
  v_left       numeric;
  v_sum        numeric;
  v_cover      numeric := 0;
  v_last       integer;
  v_money_ids  integer[] := ARRAY[]::integer[];
  v_needs      jsonb;
  v_base       jsonb;
  v_lines      jsonb := '[]'::jsonb;
  v_paid       jsonb;
  v_own        jsonb := '{}'::jsonb;
BEGIN
  IF NOT cartlify.money_manager () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the changes of the money of the payment one after another, the payment before the order (a
  -- refund made by hand recorded at the same time waits, and is seen by the checks below)
  PERFORM cartlify.lock_money_payment (o."paymentId")
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id AND o."paymentId" IS NOT NULL;

  v_order_id := cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  SELECT o."paidAt", o."userId", o."paymentProvider", o."paymentId"
  INTO v_paid_at, v_user_id, v_provider, v_payment_id
  FROM cartlify.orders AS o
  WHERE o.id = v_order_id;

  IF p_method IS NULL OR v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'RETURN_OUTSIDE_NOTE_REQUIRED';
  END IF;

  IF p_at IS NULL OR p_at > v_now OR p_at < v_paid_at THEN
    RAISE EXCEPTION 'RETURN_OUTSIDE_AT_INVALID';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cartlify.payment_disputes AS d
    WHERE d."paymentId" = v_payment_id
      AND d.status NOT IN ('won', 'lost', 'prevented', 'warning_closed')
      AND NOT d."isChargeRefundable"
  ) THEN
    RAISE EXCEPTION 'RETURN_REFUND_DISPUTED';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    WHERE l."paymentId" = v_payment_id
      AND l.purpose = 'hand'
      AND cartlify.money_line_decided_later (l)
      AND l."moneyUse" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM cartlify.money_log AS f WHERE f.event = 'money.refund_failed' AND f."coversId" = l.id
      )
  ) THEN
    RAISE EXCEPTION 'RETURN_HAND_REFUND_PENDING';
  END IF;

  -- what the bank took for a lost dispute of the payment waits for the decision of what it was for
  IF EXISTS (
    SELECT 1
    FROM cartlify.money_log AS l
    JOIN cartlify.payment_disputes AS d ON d.id = l."disputeId"
    WHERE l."paymentId" = v_payment_id
      AND l.event = 'money.dispute_withdrawn'
      AND l."moneyUse" IS NULL
      AND d.status = 'lost'
  ) THEN
    RAISE EXCEPTION 'RETURN_BANK_MONEY_PENDING';
  END IF;

  SELECT sh."confirmedAt" INTO v_proof
  FROM cartlify.order_shipments AS sh
  WHERE sh."returnId" = p_return_id AND sh.direction = 'to_shop';

  IF p_item_ids IS NULL THEN
    SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[])
    INTO v_ids
    FROM cartlify.return_items AS i
    WHERE i."returnId" = p_return_id
      AND i.money IN ('not_refunded', 'failed')
      AND i.goods IN ('expected', 'to_stock', 'written_off', 'lost')
      AND (i.goods <> 'expected' OR v_proof IS NOT NULL);
  ELSE
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::integer[])
    INTO v_ids
    FROM unnest(p_item_ids) AS x;

    IF cardinality(v_ids) = 0 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
    END IF;
  END IF;

  FOR v_row IN
    SELECT i.id, i.goods, i.money
    FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id
    ORDER BY i.id
    FOR UPDATE OF i
  LOOP
    v_count := v_count + 1;

    IF v_row.money NOT IN ('not_refunded', 'failed')
       OR v_row.goods NOT IN ('expected', 'to_stock', 'written_off', 'lost') THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_REFUNDABLE';
    END IF;

    IF v_row.goods = 'expected' AND v_proof IS NULL THEN
      RAISE EXCEPTION 'RETURN_PROOF_REQUIRED';
    END IF;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
  END IF;

  v_way := cartlify.return_way_back_owed (p_return_id);

  IF cardinality(v_ids) = 0 AND v_way = 0 THEN
    RAISE EXCEPTION 'RETURN_NOTHING_OWED';
  END IF;

  -- the row the parts that are not the goods name: the last of the call, or the last of the
  -- statement for the way back alone
  v_last := COALESCE(
    v_ids[cardinality(v_ids)],
    (SELECT max(i.id) FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id)
  );

  IF cardinality(v_ids) > 0 THEN
    -- what the rows still owe (a row paid in part by a transfer owes the rest), worked out before
    -- the lines that pay it are written
    SELECT jsonb_object_agg(i.id::text, cartlify.return_row_owed (i.id)), SUM(cartlify.return_row_owed (i.id))
    INTO v_needs, v_goods
    FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_ids);

    -- the delivery goes with the rows that make the order whole, as it would with a transfer
    v_delivery := cartlify.return_delivery_due (v_order_id, v_ids);

    -- what the failed transfers of these rows meant to take for the way back the buyer owes
    SELECT COALESCE(SUM((e.value ->> 'amount')::numeric), 0)
    INTO v_deduction
    FROM cartlify.return_items AS i
    JOIN LATERAL (
    SELECT max(x.id) AS id
    FROM cartlify.money_log AS x
    WHERE x.event = 'money.refund_failed' AND x.part = 'goods' AND x."returnId" = i."returnId"
      AND i.id IN (SELECT n.return_item_id FROM cartlify.money_line_return_rows (x.id) AS n)
  ) AS fl ON true
  JOIN cartlify.money_log AS f ON f.id = fl.id
    JOIN cartlify.money_log AS g ON g.id = f."coversId"
    JOIN cartlify.money_log AS d
      ON d."transferKey" = g."transferKey" AND d.event = 'money.refund' AND d.part = 'deduction'
    CROSS JOIN LATERAL jsonb_array_elements(d.meta) AS e (value)
    WHERE i.id = ANY (v_ids) AND i.money = 'failed' AND (e.value ->> 'returnItemId')::integer = i.id;
  END IF;

  -- the way back the buyer owes, taken off as with a transfer
  IF p_shipping_deduction IS NOT NULL THEN
    IF p_shipping_deduction <= 0 OR p_shipping_deduction > 99999999.99
       OR p_shipping_deduction <> round(p_shipping_deduction, cartlify.money_digits()) THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_INVALID';
    END IF;

    SELECT r.basis INTO v_basis FROM cartlify.returns AS r WHERE r.id = p_return_id;
    SELECT o."returnShippingPaidBy" INTO v_payer FROM cartlify.orders AS o WHERE o.id = v_order_id;

    -- a parcel that went back (a refusal: not collected, refused at the door, a wrong address) is no
    -- way back of the buyer: nothing is kept for it, whoever the contract says pays it
    IF v_basis <> 'withdrawal' OR v_payer IS DISTINCT FROM 'buyer'
       OR (SELECT r.reason FROM cartlify.returns AS r WHERE r.id = p_return_id) = 'refused' THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_NOT_ALLOWED';
    END IF;

    SELECT
      COALESCE(-SUM(l.amount) FILTER (WHERE l.purpose = 'shipping' AND sh.direction = 'to_shop'), 0)
      - COALESCE(SUM(l.amount) FILTER (WHERE l.purpose = 'return' AND l.part = 'deduction'), 0)
    INTO v_left
    FROM cartlify.money_log AS l
    LEFT JOIN cartlify.order_shipments AS sh ON sh.id = l."orderShipmentId"
    WHERE l."returnId" = p_return_id;

    IF v_deduction + p_shipping_deduction > v_left THEN
      RAISE EXCEPTION 'RETURN_DEDUCTION_EXCEEDS_COST';
    END IF;

    v_deduction := v_deduction + p_shipping_deduction;
  END IF;

  v_sum := v_goods + v_delivery - v_deduction + v_way;

  IF v_sum <= 0 THEN
    RAISE EXCEPTION 'RETURN_DEDUCTION_INVALID';
  END IF;

  -- money that already reached the buyer another way and is tied to this statement is used first:
  -- only the rest went outside the app
  v_cover := cartlify.cover_return_rows (p_return_id, v_ids, v_delivery, v_sum - v_way);

  v_base := jsonb_build_object(
    'event', 'money.outside',
    'purpose', 'return',
    'orderId', v_order_id,
    'userId', v_user_id,
    'returnId', p_return_id,
    'provider', v_provider,
    'paymentId', v_payment_id,
    'method', p_method,
    'note', v_note,
    'happenedAt', p_at
  );

  -- the money already with the buyer pays first, in the rows; the lines are what went outside
  v_paid := cartlify.write_return_cover (p_return_id, v_ids, v_delivery, v_sum - v_way);
  v_own := (
    SELECT COALESCE(jsonb_object_agg(x.id::text, x.own), '{}'::jsonb)
    FROM (
      SELECT i.id, (v_needs ->> i.id::text)::numeric - COALESCE((v_paid -> 'rows' ->> i.id::text)::numeric, 0) AS own
      FROM cartlify.return_items AS i
      WHERE i.id = ANY (v_ids)
    ) AS x
    WHERE x.own > 0
  );

  -- the goods and the delivery in one statement: one credit note of both
  IF v_own <> '{}'::jsonb THEN
    v_lines := jsonb_build_array(
      v_base || jsonb_build_object(
        'part', 'goods',
        'amount', -(SELECT SUM(x.value::numeric) FROM jsonb_each_text(v_own) AS x),
        'meta', (
          SELECT jsonb_agg(
            jsonb_build_object(
              'returnItemId', i.id, 'productId', oi."productId", 'variantId', oi."variantId",
              'amount', (v_own ->> i.id::text)::numeric,
              'quantity', i.quantity - cartlify.return_row_units_out (i.id)
            )
            ORDER BY i.id
          )
          FROM cartlify.return_items AS i
          JOIN cartlify.order_items AS oi ON oi.id = i."orderItemId"
          WHERE (v_own ->> i.id::text) IS NOT NULL
        )
      )
    );
  END IF;
  IF v_delivery - (v_paid ->> 'delivery')::numeric > 0 THEN
    v_lines := v_lines || jsonb_build_array(
      v_base || jsonb_build_object(
        'part', 'delivery',
        'amount', -(v_delivery - (v_paid ->> 'delivery')::numeric),
        'meta', jsonb_build_array(jsonb_build_object(
          'returnItemId', v_last, 'amount', v_delivery - (v_paid ->> 'delivery')::numeric
        ))
      )
    );
  END IF;
  -- the deduction for the way back goes last in the same statement: it takes its tax from the goods
  -- and the delivery before it, and the credit note of the money, made after the statement, is of
  -- what went to the buyer (make_money_tax_document)
  IF v_deduction > 0 THEN
    v_lines := v_lines || jsonb_build_array(
      v_base || jsonb_build_object(
        'part', 'deduction',
        'amount', v_deduction,
        'meta', jsonb_build_array(jsonb_build_object('returnItemId', v_last, 'amount', v_deduction))
      )
    );
  END IF;
  IF jsonb_array_length(v_lines) > 0 THEN
    v_money_ids := cartlify.log_money_changes (v_lines);
  END IF;

  IF v_way > 0 THEN
    v_money_ids := v_money_ids || cartlify.log_money_change (
      v_base || jsonb_build_object(
        'part', 'way_back',
        'amount', -v_way,
        'meta', jsonb_build_array(jsonb_build_object('returnItemId', v_last, 'amount', v_way))
      )
    );
  END IF;

  IF cardinality(v_ids) > 0 THEN
    UPDATE cartlify.return_items AS i
    SET money = 'refunded'
    WHERE i.id = ANY (v_ids);
  END IF;

  -- the rows money already with the buyer paid all of, and the delivery it paid
  IF (v_paid ->> 'delivery')::numeric > 0
     OR EXISTS (SELECT 1 FROM unnest(v_ids) AS x WHERE v_own -> x::text IS NULL) THEN
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.money_covered',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array(
            'itemIds',
            (SELECT jsonb_agg(x ORDER BY x) FROM unnest(v_ids) AS x WHERE v_own -> x::text IS NULL)
          ),
          jsonb_build_array('delivery', CASE WHEN (v_paid ->> 'delivery')::numeric > 0 THEN true END)
        )
      )
    );
  END IF;

  IF cardinality(v_money_ids) > 0 THEN
    PERFORM cartlify.log_return_step (
      p_return_id,
      'return.refund_outside',
      cartlify.return_step_meta (
        jsonb_build_array(jsonb_build_array('moneyLogIds', to_jsonb(v_money_ids)))
      )
    );
  END IF;

  PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);

  RETURN jsonb_build_object(
    'returnId', p_return_id,
    'orderId', v_order_id,
    'itemIds', to_jsonb(v_ids),
    'amount', to_char(v_sum - v_cover, 'FM99999999990.00'),
    'wayBack', to_char(v_way, 'FM99999999990.00'),
    'covered', to_char(v_cover + COALESCE((
      SELECT SUM(sh.amount) FROM cartlify.return_row_shares (v_order_id) AS sh
      WHERE sh.return_item_id = ANY (v_ids) AND sh.part = 'goods'
    ), 0), 'FM99999999990.00')
  );
END;
$$;

-- Root closes rows of a statement without a refund: the goods never came back and the buyer does not
-- get the money (the buyer changed their mind, was not the buyer, did not send the goods). Root
-- or an admin root allowed to handle the money (money_manager), with an account, only
-- (RETURN_FORBIDDEN). Rows that wait for their goods and have no money on its way or back
-- (not tried, or a transfer that failed, and none of it paid; RETURN_ITEM_NOT_CLOSABLE otherwise);
-- p_item_ids names them (all such rows of the statement when null). The
-- rows become not arrived with the money refused and the code; the statement keeps the code and
-- the note of the last time (the code and a note are required, RETURN_CLOSE_NOTE_REQUIRED) and is closed
-- when no row waits. The stock does not move. The answer is { returnId, orderId, itemIds, closed }.
CREATE OR REPLACE FUNCTION cartlify.close_return_without_refund (
  p_return_id integer,
  p_item_ids integer[],
  p_code cartlify."ReturnCloseCode",
  p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor    integer := cartlify.current_actor_id();
  v_now      timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_order_id integer;
  v_note     text := btrim(p_note);
  v_ids      integer[];
  v_row      record;
  v_count    integer := 0;
  v_closed   timestamp;
BEGIN
  IF NOT cartlify.money_manager () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  -- the changes of the money of the payment one after another, the payment before the order (a
  -- refund made by hand recorded at the same time waits, and is seen by the checks below)
  PERFORM cartlify.lock_money_payment (o."paymentId")
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id AND o."paymentId" IS NOT NULL;

  v_order_id := cartlify.lock_return_order (p_return_id);

  IF p_code IS NULL OR v_note IS NULL OR v_note = '' OR char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'RETURN_CLOSE_NOTE_REQUIRED';
  END IF;

  IF p_item_ids IS NULL THEN
    SELECT COALESCE(array_agg(i.id ORDER BY i.id), ARRAY[]::integer[])
    INTO v_ids
    FROM cartlify.return_items AS i
    WHERE i."returnId" = p_return_id AND i.goods = 'expected' AND i.money IN ('not_refunded', 'failed')
      AND cartlify.return_row_paid (i.id) = 0;
  ELSE
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::integer[])
    INTO v_ids
    FROM unnest(p_item_ids) AS x;
  END IF;

  IF cardinality(v_ids) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;

  FOR v_row IN
    SELECT i.id, i.goods, i.money
    FROM cartlify.return_items AS i
    WHERE i.id = ANY (v_ids) AND i."returnId" = p_return_id
    ORDER BY i.id
    FOR UPDATE OF i
  LOOP
    v_count := v_count + 1;

    IF v_row.goods <> 'expected' OR v_row.money NOT IN ('not_refunded', 'failed')
       OR cartlify.return_row_paid (v_row.id) <> 0 THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_CLOSABLE';
    END IF;
  END LOOP;

  IF v_count <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
  END IF;

  UPDATE cartlify.return_items AS i
  SET goods = 'not_arrived',
      money = 'refused',
      "refusedCode" = p_code,
      "goodsSetAt" = v_now,
      "goodsSetById" = v_actor
  WHERE i.id = ANY (v_ids);

  UPDATE cartlify.returns AS r
  SET "closeCode" = p_code, "closeNote" = v_note
  WHERE r.id = p_return_id;

  -- the note is a field of its own: audit_meta_anonymized knows it by its name
  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.close',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('code', p_code),
        jsonb_build_array('itemIds', to_jsonb(v_ids)),
        jsonb_build_array('note', v_note)
      )
    )
  );

  PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[p_return_id]);

  SELECT r."closedAt" INTO v_closed FROM cartlify.returns AS r WHERE r.id = p_return_id;

  RETURN jsonb_build_object(
    'returnId', p_return_id,
    'orderId', v_order_id,
    'itemIds', to_jsonb(v_ids),
    'closed', v_closed IS NOT NULL
  );
END;
$$;

----------------------------------------
-- RETURNS: THE PARCELS BACK
----------------------------------------
-- A parcel of a statement written or changed (the buyer told of it, an admin recorded or confirmed
-- it, its cost) is a change of the statement: its updatedAt follows, as for a change of a row.
-- Internal: a trigger, it runs as the owner whoever changed the parcel.
CREATE OR REPLACE FUNCTION cartlify.order_shipments_touch_return () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.returns AS r
  SET "updatedAt" = now() AT TIME ZONE 'UTC'
  WHERE r.id = NEW."returnId";
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_shipments_touch_return ON cartlify.order_shipments;

CREATE TRIGGER trg_order_shipments_touch_return
AFTER INSERT OR UPDATE ON cartlify.order_shipments FOR EACH ROW
WHEN (NEW."returnId" IS NOT NULL)
EXECUTE FUNCTION cartlify.order_shipments_touch_return ();

-- Records a parcel the shop paid to carry the goods of a statement back from the buyer (a parcel to
-- the shop of the parcels of the order), and returns its id. One parcel to the shop a statement
-- (RETURN_PARCEL_EXISTS: the goods of a statement go back in one parcel; the buyer told of it, or the
-- shop recorded it; what the shop paid for the one the buyer told of goes on it,
-- set_return_shipment_cost). An admin or root (the system records none: RETURN_FORBIDDEN). The time it was sent is the
-- admin's to give: a parcel the buyer sent, or the moment a parcel was refused; never of the
-- future, never before the order was paid (RETURN_SHIPMENT_TIME_INVALID). The cost, when it is
-- known (0 or more, two decimals, RETURN_SHIPMENT_COST_INVALID), is a line of the money journal
-- (money.return_parcel_cost, below 0, the purpose shipping): the reports count it on the day it is
-- written; it may come later (set_return_shipment_cost). Only for a statement whose goods are on
-- their way to the shop (RETURN_NOTHING_WAITING: goods that never left it or are all in have no
-- parcel to write), and once (RETURN_PARCEL_EXISTS).
CREATE OR REPLACE FUNCTION cartlify.record_return_shipment (
  p_return_id integer,
  p_carrier text,
  p_tracking_number text,
  p_tracking_url text,
  p_cost numeric,
  p_shipped_at timestamp
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor    integer;
  v_order_id integer;
  v_paid_at  timestamp;
  v_now      timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_id       integer;
  v_money    integer;
BEGIN
  v_actor := cartlify.current_actor_id ();

  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  v_order_id := cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  SELECT o."paidAt" INTO v_paid_at FROM cartlify.orders AS o WHERE o.id = v_order_id;

  IF p_shipped_at IS NULL OR p_shipped_at > v_now OR v_paid_at IS NULL OR p_shipped_at < v_paid_at THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_TIME_INVALID';
  END IF;

  IF p_cost IS NOT NULL AND (p_cost < 0 OR p_cost > 99999999.99 OR p_cost <> round(p_cost, cartlify.money_digits())) THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_COST_INVALID';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cartlify.order_shipments AS s
    WHERE s."returnId" = p_return_id AND s.direction = 'to_shop'
  ) THEN
    RAISE EXCEPTION 'RETURN_PARCEL_EXISTS';
  END IF;

  -- the goods of the statement are on their way to the shop: a statement whose goods never left
  -- it (back on the shelf at once) or are all in has no parcel to the shop to write
  IF NOT EXISTS (
    SELECT 1 FROM cartlify.return_items AS i WHERE i."returnId" = p_return_id AND i.goods = 'expected'
  ) THEN
    RAISE EXCEPTION 'RETURN_NOTHING_WAITING';
  END IF;
  -- one parcel is one cost: its number once per statement, whatever the spaces and the case (a
  -- double click would count the cost twice and let a transfer take it off twice)
  IF NULLIF(btrim(p_tracking_number), '') IS NOT NULL AND EXISTS (
    SELECT 1
    FROM cartlify.order_shipments AS s
    WHERE s."returnId" = p_return_id
      AND upper(regexp_replace(s."trackingNumber", '\s', '', 'g'))
        = upper(regexp_replace(p_tracking_number, '\s', '', 'g'))
  ) THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_EXISTS';
  END IF;

  INSERT INTO cartlify.order_shipments (
    "orderId", "returnId", direction, carrier, "trackingNumber", "trackingUrl", "shippedAt", "recordedById"
  )
  VALUES (
    v_order_id,
    p_return_id,
    'to_shop',
    NULLIF(btrim(p_carrier), ''),
    NULLIF(btrim(p_tracking_number), ''),
    NULLIF(btrim(p_tracking_url), ''),
    p_shipped_at,
    v_actor
  )
  RETURNING id INTO v_id;

  IF p_cost > 0 THEN
    v_money := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.return_parcel_cost',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', -p_cost,
        'orderId', v_order_id,
        'userId', (SELECT o."userId" FROM cartlify.orders AS o WHERE o.id = v_order_id),
        'returnId', p_return_id,
        'orderShipmentId', v_id
      )
    );
  END IF;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.shipment_record',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('direction', 'to_shop'),
        jsonb_build_array('shipmentId', v_id),
        jsonb_build_array('moneyLogIds', CASE WHEN v_money IS NOT NULL THEN jsonb_build_array(v_money) END)
      )
    )
  );

  RETURN v_id;
END;
$$;

-- An admin or root sends goods the shop did not accept back to the buyer in a parcel of the
-- statement (direction to_buyer): the parcel names the rows and the units it carries (p_items, a list
-- of { itemId, quantity }), a row it carries part of splits (the units sent are a row of their own,
-- the money of each row by its units), and a unit goes back once: only units not accepted and not
-- sent back yet (RETURN_NOTHING_TO_SEND_BACK), no more than the row holds (RETURN_QUANTITY_EXCEEDED),
-- rows of the statement (RETURN_ITEM_NOT_FOUND). The statement may be closed: the goods not accepted
-- are its result. The time, the number and the cost go as for a parcel back
-- (record_return_shipment): the cost is a line money.return_parcel_cost of the money journal. The
-- statement of the form without the code once accepted (RETURN_NOT_ACCEPTED); RETURN_FORBIDDEN for
-- any other actor, RETURN_NOT_FOUND for a statement that is not there. Returns the id of the parcel.
CREATE OR REPLACE FUNCTION cartlify.send_return_goods_back (
  p_return_id integer,
  p_items jsonb,
  p_carrier text,
  p_tracking_number text,
  p_tracking_url text,
  p_cost numeric,
  p_shipped_at timestamp
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor    integer;
  v_order_id integer;
  v_paid_at  timestamp;
  v_now      timestamp := (now() AT TIME ZONE 'UTC')::timestamp(3);
  v_id       integer;
  v_money    integer;
  v_item     jsonb;
  v_row      record;
  v_quantity integer;
  v_part     numeric;
  v_target   integer;
  v_sent     jsonb := '[]'::jsonb;
BEGIN
  v_actor := cartlify.current_actor_id ();

  IF NOT cartlify.is_admin () OR v_actor IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  v_order_id := cartlify.lock_return_order (p_return_id);

  PERFORM cartlify.assert_return_accepted (p_return_id);

  SELECT o."paidAt" INTO v_paid_at FROM cartlify.orders AS o WHERE o.id = v_order_id;

  IF p_shipped_at IS NULL OR p_shipped_at > v_now OR v_paid_at IS NULL OR p_shipped_at < v_paid_at THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_TIME_INVALID';
  END IF;

  IF p_cost IS NOT NULL AND (p_cost < 0 OR p_cost > 99999999.99 OR p_cost <> round(p_cost, cartlify.money_digits())) THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_COST_INVALID';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'RETURN_ITEMS_REQUIRED';
  END IF;

  -- the shape of every item, before anything is written
  FOR v_item IN SELECT e.value FROM jsonb_array_elements(p_items) AS e LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR jsonb_typeof(v_item -> 'itemId') IS DISTINCT FROM 'number'
       OR (v_item ->> 'itemId') !~ '^[1-9][0-9]{0,9}$'
       OR (v_item ->> 'itemId')::bigint > 2147483647 THEN
      RAISE EXCEPTION 'RETURN_ITEMS_INVALID';
    END IF;

    IF jsonb_typeof(v_item -> 'quantity') IS DISTINCT FROM 'number'
       OR (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,8}$' THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_INVALID';
    END IF;
  END LOOP;

  -- one parcel is one cost: its number once per statement, whatever the spaces and the case
  IF NULLIF(btrim(p_tracking_number), '') IS NOT NULL AND EXISTS (
    SELECT 1
    FROM cartlify.order_shipments AS s
    WHERE s."returnId" = p_return_id
      AND upper(regexp_replace(s."trackingNumber", '\s', '', 'g'))
        = upper(regexp_replace(p_tracking_number, '\s', '', 'g'))
  ) THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_EXISTS';
  END IF;

  INSERT INTO cartlify.order_shipments (
    "orderId", "returnId", direction, carrier, "trackingNumber", "trackingUrl", "shippedAt", "recordedById"
  )
  VALUES (
    v_order_id,
    p_return_id,
    'to_buyer',
    NULLIF(btrim(p_carrier), ''),
    NULLIF(btrim(p_tracking_number), ''),
    NULLIF(btrim(p_tracking_url), ''),
    p_shipped_at,
    v_actor
  )
  RETURNING id INTO v_id;

  -- the rows in the order they were given; a row named twice gives what is left of it the second
  -- time
  FOR v_item IN
    SELECT e.value FROM jsonb_array_elements(p_items) WITH ORDINALITY AS e (value, n) ORDER BY e.n
  LOOP
    v_quantity := (v_item ->> 'quantity')::integer;

    SELECT i.* INTO v_row
    FROM cartlify.return_items AS i
    WHERE i.id = (v_item ->> 'itemId')::integer AND i."returnId" = p_return_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'RETURN_ITEM_NOT_FOUND';
    END IF;

    IF v_row.goods <> 'not_accepted' OR v_row."backShipmentId" IS NOT NULL THEN
      RAISE EXCEPTION 'RETURN_NOTHING_TO_SEND_BACK';
    END IF;

    IF v_quantity > v_row.quantity THEN
      RAISE EXCEPTION 'RETURN_QUANTITY_EXCEEDED';
    END IF;

    IF v_quantity < v_row.quantity THEN
      -- the units sent are a row of their own, the rest of the row waits to be sent
      v_part := round(v_row.amount * v_quantity / v_row.quantity, cartlify.money_digits());

      UPDATE cartlify.return_items AS i
      SET quantity = i.quantity - v_quantity,
          amount = i.amount - v_part
      WHERE i.id = v_row.id;

      INSERT INTO cartlify.return_items (
        "returnId", "orderItemId", quantity, goods, "notAcceptedReason", money, amount, "amountNote",
        "refusedCode", "splitFromId", "backShipmentId", "goodsSetAt", "goodsSetById", "createdAt",
        "updatedAt"
      )
      VALUES (
        p_return_id, v_row."orderItemId", v_quantity, v_row.goods, v_row."notAcceptedReason",
        v_row.money, v_part, v_row."amountNote", v_row."refusedCode", v_row.id, v_id,
        v_row."goodsSetAt", v_row."goodsSetById", v_row."createdAt", v_now
      )
      RETURNING id INTO v_target;
    ELSE
      UPDATE cartlify.return_items AS i
      SET "backShipmentId" = v_id
      WHERE i.id = v_row.id;

      v_target := v_row.id;
    END IF;

    v_sent := v_sent || jsonb_build_array(
      jsonb_build_object('itemId', v_target, 'quantity', v_quantity)
    );
  END LOOP;

  IF p_cost > 0 THEN
    v_money := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.return_parcel_cost',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', -p_cost,
        'orderId', v_order_id,
        'userId', (SELECT o."userId" FROM cartlify.orders AS o WHERE o.id = v_order_id),
        'returnId', p_return_id,
        'orderShipmentId', v_id
      )
    );
  END IF;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.shipment_record',
    cartlify.return_step_meta (
      jsonb_build_array(
        jsonb_build_array('direction', 'to_buyer'),
        jsonb_build_array('shipmentId', v_id),
        jsonb_build_array('items', v_sent),
        jsonb_build_array('moneyLogIds', CASE WHEN v_money IS NOT NULL THEN jsonb_build_array(v_money) END)
      )
    )
  );

  RETURN v_id;
END;
$$;

-- What the shop paid for a parcel back: the sum of its lines in the money journal (the first cost
-- and the corrections), 0 or more. Internal step.
CREATE OR REPLACE FUNCTION cartlify.return_shipment_cost (p_shipment_id integer) RETURNS numeric LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT COALESCE(-SUM(l.amount), 0)
  FROM cartlify.money_log AS l
  WHERE l."orderShipmentId" = p_shipment_id AND l.purpose = 'shipping'
$$;

-- Corrects what the buyer paid the carrier for the parcel of a statement back to the shop (the sum of
-- the receipt the admin set when confirming it), while no money of the way back went (a transfer, a
-- part outside the app; a failure gives its part back): RETURN_WAY_BACK_PAID otherwise. An admin or
-- root (RETURN_FORBIDDEN); a parcel of a statement back to the shop (RETURN_SHIPMENT_NOT_FOUND),
-- confirmed (RETURN_PROOF_REQUIRED: until then the sum is set with the confirmation), that the shop
-- did not pay the carrier for (a parcel the shop paid keeps no sum of the buyer) and a sum of 0 or
-- more to the cent (RETURN_PARCEL_SUM_INVALID). What the statement owes for the way back follows,
-- and so does its state: a closed statement the shop now owes the way back of opens again. Returns
-- { returnId, orderId, oldBuyerPaid }.
CREATE OR REPLACE FUNCTION cartlify.set_return_parcel_buyer_paid (
  p_shipment_id integer,
  p_buyer_paid numeric
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_parcel   record;
  v_order_id integer;
  v_given    numeric;
BEGIN
  IF NOT cartlify.is_admin () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  SELECT s.id, s."returnId", s."confirmedAt", s."buyerPaid"
  INTO v_parcel
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id AND s."returnId" IS NOT NULL AND s.direction = 'to_shop';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_NOT_FOUND';
  END IF;

  IF p_buyer_paid IS NULL OR p_buyer_paid < 0 OR p_buyer_paid > 99999999.99
     OR p_buyer_paid <> round(p_buyer_paid, cartlify.money_digits()) THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_INVALID';
  END IF;

  v_order_id := cartlify.lock_return_order (v_parcel."returnId");

  -- the parcel as it is under the lock of the order: the sum this one replaces is the last one
  SELECT s.id, s."returnId", s."confirmedAt", s."buyerPaid"
  INTO v_parcel
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id;

  IF v_parcel."confirmedAt" IS NULL THEN
    RAISE EXCEPTION 'RETURN_PROOF_REQUIRED';
  END IF;

  IF cartlify.return_shipment_cost (p_shipment_id) > 0 THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_INVALID';
  END IF;

  SELECT COALESCE(-SUM(l.amount), 0)
  INTO v_given
  FROM cartlify.money_log AS l
  WHERE l."returnId" = v_parcel."returnId" AND l.purpose = 'return' AND l.part = 'way_back'
    -- a way back that went stays paid, whatever the buyer gave back of it (and its corrections)
    AND NOT (l.event = 'money.received' OR (l.event = 'money.correction' AND l.method IS NOT NULL));

  IF v_given <> 0 THEN
    RAISE EXCEPTION 'RETURN_WAY_BACK_PAID';
  END IF;

  UPDATE cartlify.order_shipments AS s
  SET "buyerPaid" = p_buyer_paid
  WHERE s.id = p_shipment_id;

  IF v_parcel."buyerPaid" IS DISTINCT FROM p_buyer_paid THEN
    PERFORM cartlify.log_return_step (
      v_parcel."returnId",
      'return.buyer_paid',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array('shipmentId', p_shipment_id),
          jsonb_build_array('buyerPaid', v_parcel."buyerPaid", p_buyer_paid)
        )
      )
    );
  END IF;

  -- the statement owes money again
  IF cartlify.return_way_back_owed (v_parcel."returnId") > 0 THEN
    UPDATE cartlify.returns AS r
    SET "closedAt" = NULL, "closedById" = NULL
    WHERE r.id = v_parcel."returnId" AND r."closedAt" IS NOT NULL;

    IF FOUND THEN
      PERFORM cartlify.log_return_step (v_parcel."returnId", 'return.reopen', '[]'::jsonb);
    END IF;
  END IF;

  PERFORM cartlify.refresh_return_state (v_order_id, ARRAY[v_parcel."returnId"]);

  RETURN jsonb_build_object(
    'returnId', v_parcel."returnId",
    'orderId', v_order_id,
    'oldBuyerPaid', to_char(v_parcel."buyerPaid", 'FM99999999990.00')
  );
END;
$$;

-- Writes what the shop paid for a parcel back (a cost not written yet, or one corrected), and
-- returns the id of the parcel with the cost it had, read under the lock of the order.
-- An admin or root; RETURN_SHIPMENT_NOT_FOUND for a parcel there is not; the cost is 0 or more with
-- two decimals (RETURN_SHIPMENT_COST_INVALID). The parcel keeps its lines: the first cost is a line
-- money.return_parcel_cost, a change a line money.correction with the difference that names the
-- first line (nothing when there is no difference); the reports count each on the day it is written,
-- so a past period does not change. The parcel back to the shop never costs less than what the
-- transfers of its statement already took off for the way back (RETURN_DEDUCTION_EXCEEDS_COST): the
-- buyer paid that. A confirmed parcel back to the shop the buyer paid the carrier for (a sum of the
-- receipt above 0; what the buyer told before the confirmation is a hint) takes no cost of the
-- shop: the shop would pay the same way back twice (RETURN_PARCEL_SUM_INVALID). A parcel to the
-- buyer is not the way back. A cost that changed is a line of the journal of the statements
-- (return.shipment_cost) with the line of the money journal. The work is write_return_parcel_cost,
-- which the confirmation of a parcel shares (confirm_return_parcel: one line for both).
CREATE OR REPLACE FUNCTION cartlify.set_return_shipment_cost (
  p_shipment_id integer,
  p_cost numeric
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_done jsonb;
BEGIN
  IF NOT cartlify.is_admin () OR cartlify.current_actor_id () IS NULL THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  v_done := cartlify.write_return_parcel_cost (p_shipment_id, p_cost);

  IF v_done -> 'moneyLogIds' <> '[]'::jsonb THEN
    PERFORM cartlify.log_return_step (
      (v_done ->> 'returnId')::integer,
      'return.shipment_cost',
      cartlify.return_step_meta (
        jsonb_build_array(
          jsonb_build_array('shipmentId', p_shipment_id),
          jsonb_build_array('moneyLogIds', v_done -> 'moneyLogIds')
        )
      )
    );
  END IF;

  RETURN jsonb_build_object('shipmentId', p_shipment_id, 'oldCost', v_done -> 'oldCost');
END;
$$;

-- The work of set_return_shipment_cost (its rules are above) without its line of the journal of the
-- statements, for an admin or root the caller checked. The answer is { returnId, oldCost,
-- moneyLogIds }: the line of the money journal it wrote, none for a cost that did not change.
-- Internal step.
CREATE OR REPLACE FUNCTION cartlify.write_return_parcel_cost (
  p_shipment_id integer,
  p_cost numeric
) RETURNS jsonb LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_money_id  integer;
  v_return_id integer;
  v_order_id  integer;
  v_old       numeric;
  v_first     integer;
  v_known     boolean;
  v_taken     numeric;
  v_parcels   numeric;
  v_direction cartlify."ShipmentDirection";
BEGIN
  SELECT s."returnId", s.direction INTO v_return_id, v_direction
  FROM cartlify.order_shipments AS s
  WHERE s.id = p_shipment_id AND s."returnId" IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_NOT_FOUND';
  END IF;

  IF p_cost IS NULL OR p_cost < 0 OR p_cost > 99999999.99 OR p_cost <> round(p_cost, cartlify.money_digits()) THEN
    RAISE EXCEPTION 'RETURN_SHIPMENT_COST_INVALID';
  END IF;

  v_order_id := cartlify.lock_return_order (v_return_id);

  IF v_direction = 'to_shop' AND p_cost > 0 AND COALESCE(
    (
      SELECT s."buyerPaid" FROM cartlify.order_shipments AS s
      WHERE s.id = p_shipment_id AND s."confirmedAt" IS NOT NULL
    ),
    0
  ) > 0 THEN
    RAISE EXCEPTION 'RETURN_PARCEL_SUM_INVALID';
  END IF;

  SELECT min(l.id) INTO v_first
  FROM cartlify.money_log AS l
  WHERE l."orderShipmentId" = p_shipment_id AND l.event = 'money.return_parcel_cost';

  v_known := v_first IS NOT NULL;
  v_old := cartlify.return_shipment_cost (p_shipment_id);

  SELECT
    COALESCE(SUM(l.amount) FILTER (WHERE l.purpose = 'return' AND l.part = 'deduction'), 0),
    COALESCE(-SUM(l.amount) FILTER (WHERE l.purpose = 'shipping' AND sh.direction = 'to_shop'), 0)
  INTO v_taken, v_parcels
  FROM cartlify.money_log AS l
  LEFT JOIN cartlify.order_shipments AS sh ON sh.id = l."orderShipmentId"
  WHERE l."returnId" = v_return_id;

  IF v_direction = 'to_shop' AND v_taken > v_parcels - v_old + p_cost THEN
    RAISE EXCEPTION 'RETURN_DEDUCTION_EXCEEDS_COST';
  END IF;

  IF NOT v_known AND p_cost > 0 THEN
    v_money_id := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.return_parcel_cost',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', -p_cost,
        'orderId', v_order_id,
        'userId', (SELECT o."userId" FROM cartlify.orders AS o WHERE o.id = v_order_id),
        'returnId', v_return_id,
        'orderShipmentId', p_shipment_id
      )
    );
  ELSIF v_known AND p_cost <> v_old THEN
    v_money_id := cartlify.log_money_change (
      jsonb_build_object(
        'event', 'money.correction',
        'purpose', 'shipping',
        'part', 'whole',
        'amount', v_old - p_cost,
        'orderId', v_order_id,
        'userId', (SELECT o."userId" FROM cartlify.orders AS o WHERE o.id = v_order_id),
        'returnId', v_return_id,
        'orderShipmentId', p_shipment_id,
        'coversId', v_first
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'returnId', v_return_id,
    'oldCost', CASE WHEN v_known THEN v_old END,
    'moneyLogIds', CASE WHEN v_money_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(v_money_id) END
  );
END;
$$;

-- The line of a statement an admin or root made in this transaction that sent its order on
-- (return.order_status): the units of a parcel that did not reach the buyer are in the statement now,
-- so the parcels that did deliver the order, which the app moves after the statement
-- (settleOrderByParcels). p_status is the status the order had after the statement, and it has
-- another now. RETURN_FORBIDDEN for anyone else, for a statement of another transaction or actor
-- and for an order that did not move on.
CREATE OR REPLACE FUNCTION cartlify.log_return_order_moved (
  p_return_id integer,
  p_status cartlify."OrderStatus"
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_status cartlify."OrderStatus";
BEGIN
  SELECT o.status
  INTO v_status
  FROM cartlify.returns AS r
  JOIN cartlify.orders AS o ON o.id = r."orderId"
  WHERE r.id = p_return_id
    AND r.source = 'admin'
    AND r."createdById" = cartlify.current_actor_id ()
    AND r."createdAt" = (now() AT TIME ZONE 'UTC')::timestamp(3);

  IF NOT FOUND OR NOT cartlify.is_admin () OR p_status IS NULL
     OR NOT (
       (p_status = 'paid' AND v_status IN ('shipped', 'delivered'))
       OR (p_status = 'shipped' AND v_status = 'delivered')
     ) THEN
    RAISE EXCEPTION 'RETURN_FORBIDDEN';
  END IF;

  PERFORM cartlify.log_return_step (
    p_return_id,
    'return.order_status',
    cartlify.return_step_meta (jsonb_build_array(jsonb_build_array('status', p_status, v_status)))
  );
END;
$$;

-- A change of a row of a statement (the result of the goods, the money, a split) is a change of the
-- statement: its updatedAt follows, so the list of the statements sorted by the last change shows
-- the work on the rows too. Internal: a trigger, it runs as the owner whoever changed the row.
CREATE OR REPLACE FUNCTION cartlify.return_items_touch_return () RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  UPDATE cartlify.returns AS r
  SET "updatedAt" = now() AT TIME ZONE 'UTC'
  WHERE r.id = NEW."returnId";

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_return_items_touch_return ON cartlify.return_items;

CREATE TRIGGER trg_return_items_touch_return
AFTER INSERT OR UPDATE ON cartlify.return_items FOR EACH ROW
EXECUTE FUNCTION cartlify.return_items_touch_return ();

------------------------------------------------------------
-- NEWSLETTERS
------------------------------------------------------------
-- The tables: newsletter_subscriptions (the present state of one address), newsletter_subscription_events
-- (its journal), newsletter_campaigns, newsletter_recipients (one mail of a campaign),
-- newsletter_form_blocklist (addresses blocked for the public form). Their policies are in db/03,
-- their checks and indexes in db/06. Nobody writes a subscription, a journal line, a recipient or a
-- blocked address with a statement of the app: the functions of the database do (they run as the
-- owner); a campaign is written by the one who runs the newsletters, and moved along by the system.
-- A guard says what an update may change, comparing NEW with OLD (the rules of UPDATE GUARDS above).

-- True for root, and for an ADMIN, signed in, whose account root allowed to run the newsletters
-- (users."canManageNewsletters") and which is not deleted. The system (the admin context without a
-- user id) is not one. The column is read here as the owner, so a policy of another table can ask
-- it for the actor of the statement, whoever that is: this is data, not a flag of the session.
CREATE OR REPLACE FUNCTION cartlify.newsletter_manager () RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_id integer;
BEGIN
  IF cartlify.is_root() THEN
    RETURN true;
  END IF;

  IF cartlify.current_actor_role() IS DISTINCT FROM 'ADMIN' THEN
    RETURN false;
  END IF;

  v_id := cartlify.current_actor_id();

  IF v_id IS NULL THEN
    RETURN false;
  END IF;

  RETURN COALESCE(
    (
      SELECT u."canManageNewsletters"
      FROM cartlify.users AS u
      WHERE u.id = v_id AND u.role = 'ADMIN' AND u."deletedAt" IS NULL
    ),
    false
  );
END;
$$;

-- True for root, and for an ADMIN, signed in, whose account root allowed to handle the money of the
-- shop the way root does (users."canManageMoney") and which is not deleted. The system (the admin
-- context without a user id) is not one. The money functions that root alone could call before let
-- such an admin through too (money sent outside the app, rows closed without money, the decisions on
-- the refunds made by hand, the holds root lets go). The column is read here as the owner: this is
-- data, not a flag of the session.
CREATE OR REPLACE FUNCTION cartlify.money_manager () RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_id integer;
BEGIN
  IF cartlify.is_root() THEN
    RETURN true;
  END IF;

  IF cartlify.current_actor_role() IS DISTINCT FROM 'ADMIN' THEN
    RETURN false;
  END IF;

  v_id := cartlify.current_actor_id();

  IF v_id IS NULL THEN
    RETURN false;
  END IF;

  RETURN COALESCE(
    (
      SELECT u."canManageMoney"
      FROM cartlify.users AS u
      WHERE u.id = v_id AND u.role = 'ADMIN' AND u."deletedAt" IS NULL
    ),
    false
  );
END;
$$;

-- Root allows an admin to handle the money (p_value true) or takes the right away (false; no value
-- is false). Only root (MONEY_FORBIDDEN), also without an account. The right is the column
-- users."canManageMoney", which no statement of anybody changes (the guard of users): this function
-- runs as the owner for root, the one step the guard lets through. Allowing an account that is not
-- an admin, one that was deleted or one that does not exist is MONEY_TARGET_NOT_ADMIN; taking the
-- right away is allowed for any id and harmless. The right is read from the database on every call
-- (money_manager), so it works and stops at once, in an open session too. Returns true when the
-- right changed, false when it was as asked. The line of the audit log is the server's to write, and
-- only when this says true.
CREATE OR REPLACE FUNCTION cartlify.money_set_manager (
  p_admin_id integer,
  p_value boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_on   boolean := coalesce(p_value, false);
  v_user record;
BEGIN
  IF NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'MONEY_FORBIDDEN';
  END IF;

  SELECT u.role, u."canManageMoney" AS allowed, u."deletedAt" AS deleted
  INTO v_user
  FROM cartlify.users AS u
  WHERE u.id = p_admin_id
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_on THEN
      RAISE EXCEPTION 'MONEY_TARGET_NOT_ADMIN';
    END IF;

    RETURN false;
  END IF;

  IF v_on AND (v_user.role <> 'ADMIN' OR v_user.deleted IS NOT NULL) THEN
    RAISE EXCEPTION 'MONEY_TARGET_NOT_ADMIN';
  END IF;

  IF v_user.allowed = v_on THEN
    RETURN false;
  END IF;

  UPDATE cartlify.users AS u
  SET
    "canManageMoney" = v_on,
    "updatedAt" = now() AT TIME ZONE 'UTC'
  WHERE u.id = p_admin_id;

  RETURN true;
END;
$$;

-- The version of the privacy policy in force, for the events of consent of a subscription; none
-- while no policy is published. Internal: the functions of the newsletters call it.
CREATE OR REPLACE FUNCTION cartlify.current_privacy_version () RETURNS integer LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT d.version
  FROM cartlify.legal_documents AS d
  WHERE d.kind = 'privacy'
  ORDER BY d.version DESC
  LIMIT 1;
$$;

-- The rights of an admin (to run the newsletters, to handle the money) go off when the account stops
-- being an ADMIN, and do not come back with the role. It runs before the guard of users
-- (trg_users_update_columns, named to come after the other triggers), which then sees columns that
-- are off together with the role that left. It does not set anything on.
CREATE OR REPLACE FUNCTION cartlify.users_clear_admin_rights () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."canManageNewsletters" := false;
  NEW."canManageMoney" := false;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_clear_admin_rights ON cartlify.users;

CREATE TRIGGER trg_users_clear_admin_rights
BEFORE UPDATE OF role ON cartlify.users FOR EACH ROW
WHEN (
  OLD.role = 'ADMIN'
  AND NEW.role <> 'ADMIN'
  AND (NEW."canManageNewsletters" OR NEW."canManageMoney")
)
EXECUTE FUNCTION cartlify.users_clear_admin_rights ();

-- The second step of the login goes with the role: an account that stops being an ADMIN or ROOT
-- loses its secret, its recovery codes and its trusted browsers, and a new promotion sets them up
-- again. Root changes the role, and the policy of db/03 (user_two_factor_delete) lets root remove
-- the row of an account that is no root.
CREATE OR REPLACE FUNCTION cartlify.users_drop_two_factor () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM cartlify.user_two_factor AS t
  WHERE t."userId" = NEW.id;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_drop_two_factor ON cartlify.users;

CREATE TRIGGER trg_users_drop_two_factor
AFTER UPDATE OF role ON cartlify.users FOR EACH ROW
WHEN (
  OLD.role IN ('ADMIN', 'ROOT')
  AND NEW.role NOT IN ('ADMIN', 'ROOT')
)
EXECUTE FUNCTION cartlify.users_drop_two_factor ();

-- Guard of a new account: it never brings a right of an admin (to run the newsletters, to handle the
-- money), a count of removals or a last login. The policy of db/03 (users_insert) lets root insert an ADMIN and the system a verified
-- buyer, and the columns are off by default, but a statement may name them; a right is given
-- afterwards, to an account that exists, by its function of the database for root
-- (newsletter_set_manager, money_set_manager), and by nobody else.
-- A superuser (a data script by hand) is not checked, as rls does not check it either. The refusal
-- is USER_INSERT_FORBIDDEN with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.users_insert_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF NEW."canManageNewsletters" OR NEW."canManageMoney"
     OR NEW."avatarRemovals" <> 0 OR NEW."reviewRemovals" <> 0 OR NEW."lastLoginAt" IS NOT NULL THEN
    RAISE EXCEPTION 'USER_INSERT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_insert_columns ON cartlify.users;

CREATE TRIGGER trg_users_insert_columns
BEFORE INSERT ON cartlify.users FOR EACH ROW
EXECUTE FUNCTION cartlify.users_insert_columns ();

-- The address a subscription takes when an admin erases its address
-- (newsletter_admin_erase_address): the placeholder of the row, deleted+<id>@deleted.invalid ("invalid"
-- is a top level domain nobody can register or mail). The guards of the subscriptions and of the
-- journal and a policy of db/03 know an erased row by it. Internal: no execute right for the app.
CREATE OR REPLACE FUNCTION cartlify.newsletter_erased_email (p_id integer) RETURNS text LANGUAGE sql IMMUTABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT 'deleted+' || p_id || '@deleted.invalid';
$$;

-- 64 random characters in hex, from the generator of the database that is made for secrets: the new
-- salt and the new hashes of the links of a subscription an admin erased, which nobody holds. Internal:
-- no execute right for the app.
CREATE OR REPLACE FUNCTION cartlify.newsletter_random_hex () RETURNS text LANGUAGE sql VOLATILE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 'hex');
$$;

-- Guard of the subscriptions: only the steps of the database (the owner) change a row, and these
-- never: the id, the email, the time it was made. The account and the source change together,
-- once, when the account asks for its own address and that address waits for the confirmation of a
-- subscription of the form: the row becomes the subscription of the account. A subscription goes
-- one way: waiting to in force or ended; in force to paused by a complaint, stopped by a bounce or
-- ended; paused back to in force or on to stopped and ended. Stopped by a bounce is an end of its own
-- (no step ends it again: the deletion of an account ends only the live ones). An ended row is the
-- proof of the consent and changes no more (but the time of the change).
-- Two things are the exception, each a shape of its own that nothing else can pass:
--   the erasing of an address (newsletter_admin_erase_address): the email becomes the placeholder of
--     the row, the HMAC, the confirmation link and the account that ended it are emptied, the salt and
--     both hashes of the links are replaced by new ones, a live row ends, an ended or stopped one
--     keeps its state; the row may be ended or stopped already. Nothing else changes in that step, and
--     a row that is anonymous already cannot be anonymized again;
--   the account that ended a subscription of the form (endedUserId): written in the move that ends it,
--     and emptied (alone) by the foreign key when the account row goes.
-- The HMAC of the address changes in no other step but the erasing and the turn of a request of the
-- form into the subscription of the account that asked for its own address. A superuser is not
-- checked. The refusal is NEWSLETTER_SUBSCRIPTION_UPDATE_FORBIDDEN with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.newsletter_subscriptions_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
  -- the step that erases an address, in the one shape it has
  v_erasing boolean := coalesce(
    current_user = 'cartlify_owner'
    AND NEW.email <> OLD.email
    AND NEW.email = cartlify.newsletter_erased_email (NEW.id)
    AND NEW."emailHmac" IS NULL
    AND NEW."confirmHash" IS NULL
    AND NEW."confirmExpiresAt" IS NULL
    AND NEW."endedUserId" IS NULL
    AND NEW.status IN ('ended', 'stopped_bounce')
    AND NEW."manageSalt" <> OLD."manageSalt"
    AND NEW."manageHash" <> OLD."manageHash"
    AND NEW."unsubscribeHash" <> OLD."unsubscribeHash"
    AND v_changed <@ ARRAY[
      'email', 'emailHmac', 'confirmHash', 'confirmExpiresAt', 'endedUserId', 'manageSalt',
      'manageHash', 'unsubscribeHash', 'status', 'endedAt', 'endReason', 'updatedAt'
    ],
    false
  );
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- the foreign key empties the account that ended a subscription, when that account row goes
  IF current_user = 'cartlify_owner'
     AND v_changed = ARRAY['endedUserId']
     AND NEW."endedUserId" IS NULL THEN
    RETURN NEW;
  END IF;

  IF current_user = 'cartlify_owner'
     AND NEW.id = OLD.id
     AND (NEW.email = OLD.email OR v_erasing)
     AND NEW."createdAt" = OLD."createdAt"
     AND (
       NEW."emailHmac" IS NOT DISTINCT FROM OLD."emailHmac"
       OR v_erasing
       OR (OLD.source = 'form' AND NEW.source = 'account' AND OLD.status = 'pending')
     )
     AND (
       NEW."endedUserId" IS NOT DISTINCT FROM OLD."endedUserId"
       OR v_erasing
       OR (OLD.status IN ('pending', 'active', 'paused_complaint') AND NEW.status = 'ended')
     )
     AND (
       NEW.source = OLD.source
       OR (OLD.source = 'form' AND NEW.source = 'account' AND OLD.status = 'pending')
     )
     AND (
       NEW."userId" IS NOT DISTINCT FROM OLD."userId"
       OR (
         OLD.source = 'form' AND NEW.source = 'account' AND OLD.status = 'pending'
         AND OLD."userId" IS NULL
       )
     )
     AND (
       (
         NEW.status = OLD.status
         AND (OLD.status <> 'ended' OR v_changed <@ ARRAY['updatedAt'] OR v_erasing)
       )
       OR (OLD.status = 'pending' AND NEW.status IN ('active', 'ended'))
       OR (OLD.status = 'active' AND NEW.status IN ('paused_complaint', 'stopped_bounce', 'ended'))
       OR (OLD.status = 'paused_complaint' AND NEW.status IN ('active', 'stopped_bounce', 'ended'))
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'NEWSLETTER_SUBSCRIPTION_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_newsletter_subscriptions_update_columns ON cartlify.newsletter_subscriptions;

CREATE TRIGGER trg_newsletter_subscriptions_update_columns
BEFORE UPDATE ON cartlify.newsletter_subscriptions FOR EACH ROW
EXECUTE FUNCTION cartlify.newsletter_subscriptions_update_columns ();

-- Guard of the journal of a subscription: a line is history, written once and never changed. The
-- policies of db/03 deny every update already; this guard says it a second time for a role that
-- would skip them. The one change is the owner's, who empties the address and the browser of a line
-- (nothing else of it) when its subscription was erased by an admin (it ended or stopped and has the
-- placeholder of its id in the place of the address, newsletter_erased_email). A line is removed only
-- by the owner (the cleanup of the retention terms, the removal of a subscriber by an admin, the
-- removal of a request that was not confirmed) and only when its subscription has ended or stopped: a
-- subscription in force keeps its proof. A superuser is not checked. The refusal is
-- NEWSLETTER_EVENTS_APPEND_ONLY with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.newsletter_subscription_events_append_only () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE'
     AND current_user = 'cartlify_owner'
     AND EXISTS (
       SELECT 1
       FROM cartlify.newsletter_subscriptions AS s
       WHERE s.id = OLD."subscriptionId" AND s.status IN ('ended', 'stopped_bounce')
     ) THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE'
     AND current_user = 'cartlify_owner'
     AND NEW.ip IS NULL
     AND NEW."userAgent" IS NULL
     AND to_jsonb(NEW) - 'ip' - 'userAgent' = to_jsonb(OLD) - 'ip' - 'userAgent'
     AND EXISTS (
       SELECT 1
       FROM cartlify.newsletter_subscriptions AS s
       WHERE s.id = OLD."subscriptionId"
         AND s.status IN ('ended', 'stopped_bounce')
         AND s.email = cartlify.newsletter_erased_email (s.id)
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'NEWSLETTER_EVENTS_APPEND_ONLY' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_newsletter_subscription_events_append_only ON cartlify.newsletter_subscription_events;

CREATE TRIGGER trg_newsletter_subscription_events_append_only
BEFORE UPDATE OR DELETE ON cartlify.newsletter_subscription_events FOR EACH ROW
EXECUTE FUNCTION cartlify.newsletter_subscription_events_append_only ();

-- Guard of the campaigns. A campaign goes draft, scheduled, sending, then finished or stopped; a
-- scheduled one may be moved to another time or cancelled (no step takes it back to a draft). Who
-- moves it: the one who runs the newsletters (newsletter_manager) schedules, cancels and stops; the system (the admin
-- context without a user id) starts a scheduled campaign and finishes a sending one, and cancels a
-- scheduled one when the limit of the campaigns is reached at its start (the reason "limit" is
-- written with the time of it, and nothing else changes; a cancellation of a manager has no reason).
-- The text (the name, the language rule, the content, the time) changes only in a draft or a scheduled
-- campaign,
-- by a manager, who names themselves as the editor (updatedById). The data of the products and the
-- start are the system's, at the start. The totals move only with the sending and after it (the
-- system, and the steps of the database for a bounce, a complaint or an unsubscribe, which run as
-- the owner for whoever asked): never by a manager, never while the campaign is a draft or
-- scheduled; the number of planned mails only while it is sending. Nothing else changes, besides
-- the link to the original: it is emptied by the foreign key (as the owner) when that draft is
-- deleted. A superuser is not checked. The refusal is NEWSLETTER_CAMPAIGN_UPDATE_FORBIDDEN with
-- the code 42501.
CREATE OR REPLACE FUNCTION cartlify.newsletter_campaigns_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_changed text[] := ARRAY(
    SELECT n.key FROM jsonb_each(to_jsonb(NEW)) AS n
    WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key
  );
  v_totals CONSTANT text[] := ARRAY[
    'plannedCount', 'sentCount', 'rejectedCount', 'undeliveredCount', 'complaintCount',
    'unsubscribedCount'
  ];
  v_text CONSTANT text[] := ARRAY['name', 'missingLocale', 'content', 'scheduledAt', 'updatedById', 'updatedAt'];
  v_system boolean := cartlify.is_system();
  v_actor integer := cartlify.current_actor_id();
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  -- the foreign key empties the link to a deleted draft, at any state of the copy
  IF current_user = 'cartlify_owner'
     AND v_changed = ARRAY['copiedFromId']
     AND NEW."copiedFromId" IS NULL THEN
    RETURN NEW;
  END IF;

  -- the totals
  IF NEW.status = OLD.status
     AND OLD.status IN ('sending', 'finished', 'stopped', 'cancelled')
     AND (v_system OR current_user = 'cartlify_owner')
     AND v_changed <@ (v_totals || ARRAY['updatedAt'])
     AND (NOT v_changed @> ARRAY['plannedCount'] OR OLD.status = 'sending') THEN
    RETURN NEW;
  END IF;

  -- the system takes the products of a campaign going out again at each pass (its cards)
  IF v_system
     AND OLD.status = 'sending' AND NEW.status = 'sending'
     AND NEW."productsSnapshot" IS NOT NULL
     AND v_changed <@ ARRAY['productsSnapshot', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the system starts a scheduled campaign and ends a sending one
  IF v_system
     AND OLD.status = 'scheduled'
     AND NEW.status = 'sending'
     AND NEW."startedAt" IS NOT NULL
     AND v_changed <@ ARRAY['status', 'startedAt', 'productsSnapshot', 'plannedCount', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  IF v_system
     AND OLD.status = 'sending'
     AND NEW.status = 'finished'
     AND NEW."finishedAt" IS NOT NULL
     AND v_changed <@ (ARRAY['status', 'finishedAt', 'updatedAt'] || v_totals) THEN
    RETURN NEW;
  END IF;

  IF v_system
     AND OLD.status = 'scheduled'
     AND NEW.status = 'cancelled'
     AND NEW."cancelledAt" IS NOT NULL
     AND NEW."cancelReason" = 'limit'
     AND v_changed <@ ARRAY['status', 'cancelledAt', 'cancelReason', 'updatedAt'] THEN
    RETURN NEW;
  END IF;

  -- the one who runs the newsletters
  IF cartlify.newsletter_manager() AND NEW."updatedById" = v_actor THEN
    IF OLD.status IN ('draft', 'scheduled')
       AND NEW.status = OLD.status
       AND v_changed <@ v_text THEN
      RETURN NEW;
    END IF;

    IF OLD.status = 'draft'
       AND NEW.status = 'scheduled'
       AND NEW."scheduledAt" IS NOT NULL
       AND v_changed <@ (v_text || ARRAY['status']) THEN
      RETURN NEW;
    END IF;

    IF OLD.status = 'scheduled'
       AND NEW.status = 'cancelled'
       AND NEW."cancelledAt" IS NOT NULL
       AND v_changed <@ ARRAY['status', 'cancelledAt', 'updatedById', 'updatedAt'] THEN
      RETURN NEW;
    END IF;

    IF OLD.status = 'sending'
       AND NEW.status = 'stopped'
       AND NEW."stoppedAt" IS NOT NULL
       AND v_changed <@ ARRAY['status', 'stoppedAt', 'updatedById', 'updatedAt'] THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'NEWSLETTER_CAMPAIGN_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_newsletter_campaigns_update_columns ON cartlify.newsletter_campaigns;

CREATE TRIGGER trg_newsletter_campaigns_update_columns
BEFORE UPDATE ON cartlify.newsletter_campaigns FOR EACH ROW
EXECUTE FUNCTION cartlify.newsletter_campaigns_update_columns ();

-- Guard of the recipients: the system and the steps of the database record how the sending went
-- (the status, the tries, the id of the mail, the time), but a row keeps its campaign, its
-- subscription and the language it was made in. The status goes one way: a mail that waits (queued)
-- becomes any other; a mail that was sent can only be reported on by the provider (bounced, dropped,
-- complained); a mail the provider refused (rejected), one the sending left out (skipped) and one
-- reported on keep their status. A superuser is not checked. The refusal is
-- NEWSLETTER_RECIPIENT_UPDATE_FORBIDDEN with the code 42501.
CREATE OR REPLACE FUNCTION cartlify.newsletter_recipients_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  IF (cartlify.is_system() OR current_user = 'cartlify_owner')
     AND NEW.id = OLD.id
     AND NEW."campaignId" = OLD."campaignId"
     AND NEW."subscriptionId" = OLD."subscriptionId"
     AND NEW.locale = OLD.locale
     AND NEW."createdAt" = OLD."createdAt"
     AND (
       NEW.status = OLD.status
       OR OLD.status = 'queued'
       OR (OLD.status = 'sent' AND NEW.status IN ('bounced', 'dropped', 'complained'))
     ) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'NEWSLETTER_RECIPIENT_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_newsletter_recipients_update_columns ON cartlify.newsletter_recipients;

CREATE TRIGGER trg_newsletter_recipients_update_columns
BEFORE UPDATE ON cartlify.newsletter_recipients FOR EACH ROW
EXECUTE FUNCTION cartlify.newsletter_recipients_update_columns ();

-- Guard of the blocklist: an entry is added or removed, never changed. The policies of db/03 deny
-- every update already; this guard says it a second time for a role that would skip them. A
-- superuser is not checked. The refusal is NEWSLETTER_FORM_BLOCK_UPDATE_FORBIDDEN with the code
-- 42501.
CREATE OR REPLACE FUNCTION cartlify.newsletter_form_blocklist_update_columns () RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.rolsuper FROM pg_roles AS r WHERE r.rolname = current_user) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'NEWSLETTER_FORM_BLOCK_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_newsletter_form_blocklist_update_columns ON cartlify.newsletter_form_blocklist;

CREATE TRIGGER trg_newsletter_form_blocklist_update_columns
BEFORE UPDATE ON cartlify.newsletter_form_blocklist FOR EACH ROW
EXECUTE FUNCTION cartlify.newsletter_form_blocklist_update_columns ();

------------------------------------------------------------
-- NEWSLETTERS: THE SUBSCRIPTION OF A PERSON
------------------------------------------------------------
-- The steps a person takes on their subscription, each a function that runs as the owner (the
-- tables of the newsletters take no statement of the app, db/03) and checks the actor itself.
-- Three kinds of caller:
--   the form of the public page and the links of the mails (newsletter_request, _confirm, _not_me,
--     _manage_*): a guest, or whoever holds the link. The functions do not look at who asks: the
--     token in the hand is the key, and the answer of the form does not depend on the actor;
--   the account on its own address (newsletter_subscribe_account, _profile_*): the owner of the
--     account, or the system; the address comes from users, never from a parameter, and an address
--     the account never proved is refused (NEWSLETTER_EMAIL_NOT_VERIFIED);
--   the end of an account (newsletter_end_for_account): its owner, the system, an admin or root.
-- Refusals are codes. Every change of state writes a line of the journal in the same transaction
-- (newsletter_subscription_events); the lines of consent (requested, confirmed, subscribed) keep the
-- version of the privacy policy in force. The guards of the tables (trg_newsletter_subscriptions_
-- update_columns and the others) say which change is allowed at all, and an ended subscription is
-- frozen: it stays as the proof of the consent until its term in the privacy policy.
-- A subscription is "live" while it is pending, active or paused_complaint (one per address,
-- db/06); it is "in force" while it is active or paused_complaint (the page of management and the
-- profile work on those). A step that looks an address up waits for the other steps on the same
-- address (an advisory lock for the transaction), so two requests cannot both make a row.
-- The locks of the steps go in one order, so none waits for another in a circle: the HMAC of the
-- address (the form and the blocklist know it: newsletter_request, _not_me, _block_add), then the
-- address, then the row (FOR UPDATE). A step by the token of a link takes the row only.
-- The time of a mail goes by the clock of the database in utc, as the other dates it writes.

-- Writes a line of the journal of a subscription. Internal step: runs with the rights of the
-- caller, which is a function of the newsletters running as the owner; the app has no execute
-- right (db/01). The address and the browser are cut to a sane length. The version of the privacy
-- policy goes to the lines of consent only (none while no policy is published).
CREATE OR REPLACE FUNCTION cartlify.newsletter_log_event (
  p_subscription_id integer,
  p_event text,
  p_place text,
  p_ip text,
  p_user_agent text,
  p_locale text,
  p_campaign_id integer DEFAULT NULL,
  p_actor_id integer DEFAULT NULL
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  INSERT INTO cartlify.newsletter_subscription_events (
    "subscriptionId",
    event,
    place,
    ip,
    "userAgent",
    locale,
    "campaignId",
    "privacyVersion",
    "actorId",
    "createdAt"
  )
  VALUES (
    p_subscription_id,
    p_event::cartlify."NewsletterEventKind",
    p_place::cartlify."NewsletterEventPlace",
    left(p_ip, 64),
    left(p_user_agent, 512),
    p_locale,
    p_campaign_id,
    CASE
      WHEN p_event IN ('requested', 'confirmed', 'subscribed') THEN cartlify.current_privacy_version()
    END,
    p_actor_id,
    now() AT TIME ZONE 'UTC'
  );
END;
$$;

-- Ends a subscription in force with the reason given and writes the line of the journal that says
-- so (in the language the subscription had). The row stays: it is the proof of the consent.
-- p_ended_user_id names the account whose deletion ends a subscription of the form (the column
-- endedUserId, the way the export of a deleted account finds it). Internal step, as above.
CREATE OR REPLACE FUNCTION cartlify.newsletter_end_subscription (
  p_subscription_id integer,
  p_reason text,
  p_event text,
  p_place text,
  p_ip text,
  p_user_agent text,
  p_campaign_id integer DEFAULT NULL,
  p_actor_id integer DEFAULT NULL,
  p_ended_user_id integer DEFAULT NULL
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now    timestamp := now() AT TIME ZONE 'UTC';
  v_locale text;
BEGIN
  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'ended',
    "confirmHash" = NULL,
    "confirmExpiresAt" = NULL,
    "endedAt" = v_now,
    "endReason" = p_reason::cartlify."NewsletterEndReason",
    "endedUserId" = p_ended_user_id,
    "updatedAt" = v_now
  WHERE s.id = p_subscription_id
  RETURNING s.locale INTO v_locale;

  PERFORM cartlify.newsletter_log_event (
    p_subscription_id, p_event, p_place, p_ip, p_user_agent, v_locale, p_campaign_id, p_actor_id
  );
END;
$$;

-- The unsubscribe of the person who holds a link: the campaign whose mail they came from counts it
-- (the total "unsubscribed", and the line of the journal names the campaign) when it has gone out
-- (sending, finished or stopped) and has a mail to this very subscription (a row of its recipients).
-- The id of the campaign comes from the address of the link, so anybody who holds a token could
-- otherwise raise the totals of any campaign: an id of a campaign that does not exist, has not sent
-- anything, or never mailed this subscription is passed over (the unsubscribe works, nothing is
-- counted, the line names no campaign). Then the subscription ends with the reason unsubscribed. The
-- caller found the subscription by a token and holds its row, and says that it is in force. Internal
-- step, as above.
CREATE OR REPLACE FUNCTION cartlify.newsletter_unsubscribe_subscription (
  p_subscription_id integer,
  p_campaign_id integer,
  p_place text,
  p_ip text,
  p_user_agent text
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now      timestamp := now() AT TIME ZONE 'UTC';
  v_campaign integer;
BEGIN
  IF p_campaign_id IS NOT NULL THEN
    UPDATE cartlify.newsletter_campaigns AS c
    SET
      "unsubscribedCount" = c."unsubscribedCount" + 1,
      "updatedAt" = v_now
    WHERE c.id = p_campaign_id
      AND c.status IN ('sending', 'finished', 'stopped')
      AND EXISTS (
        SELECT 1
        FROM cartlify.newsletter_recipients AS r
        WHERE r."campaignId" = c.id AND r."subscriptionId" = p_subscription_id
      );

    IF FOUND THEN
      v_campaign := p_campaign_id;
    END IF;
  END IF;

  PERFORM cartlify.newsletter_end_subscription (
    p_subscription_id, 'unsubscribed', 'unsubscribed', p_place, p_ip, p_user_agent, v_campaign
  );
END;
$$;

-- The data of subscriptions as a person gets it (the page of management, the export of the
-- account): for each one the address, where it came from, the language, the state, the dates and
-- its journal (what, where, from which address and browser, the campaign of an unsubscribe, the
-- version of the policy). Dates are utc, ISO 8601. No token, no hash, no id of a row, no admin:
-- these are not the person's data. Only what the person confirmed: a subscription of an account, and
-- one of the form that has the time of its confirmation; a request that waits, or one that ended
-- without ever being confirmed, is the doing of whoever typed the address and is not given. Internal
-- step, as above.
CREATE OR REPLACE FUNCTION cartlify.newsletter_export_subscriptions (p_ids integer[]) RETURNS jsonb LANGUAGE sql STABLE
SET
  search_path = cartlify,
  pg_temp AS $$
  SELECT jsonb_build_object(
    'subscriptions',
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'email', s.email,
          'source', s.source,
          'locale', s.locale,
          'status', s.status,
          'createdAt', to_char(s."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'confirmedAt', to_char(s."confirmedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'endedAt', to_char(s."endedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'endReason', s."endReason",
          'events', (
            SELECT COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'event', e.event,
                  'place', e.place,
                  'ip', e.ip,
                  'userAgent', e."userAgent",
                  'locale', e.locale,
                  'campaignId', e."campaignId",
                  'privacyVersion', e."privacyVersion",
                  'createdAt', to_char(e."createdAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
                ORDER BY e.id
              ),
              '[]'::jsonb
            )
            FROM cartlify.newsletter_subscription_events AS e
            WHERE e."subscriptionId" = s.id
          )
        )
        ORDER BY s.id
      ),
      '[]'::jsonb
    )
  )
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.id = ANY (p_ids) AND (s.source = 'account' OR s."confirmedAt" IS NOT NULL);
$$;

-- The address of the account that speaks for itself, for the steps of the profile. Only the owner
-- of the account or the system may ask (NEWSLETTER_FORBIDDEN, also for an account that does not
-- exist or is deleted, so the answer says nothing about who has an account), and only for an
-- address the account proved (NEWSLETTER_EMAIL_NOT_VERIFIED): a subscription sits on the address,
-- and the one who registers an address they do not own must not see or change what is on it.
-- Internal step, as above.
CREATE OR REPLACE FUNCTION cartlify.newsletter_account_email (p_user_id integer) RETURNS text LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email    text;
  v_verified boolean;
BEGIN
  IF NOT (cartlify.is_system() OR cartlify.is_owner(p_user_id)) THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT lower(btrim(u.email)), u."isVerified"
  INTO v_email, v_verified
  FROM cartlify.users AS u
  WHERE u.id = p_user_id AND u."deletedAt" IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  IF NOT v_verified THEN
    RAISE EXCEPTION 'NEWSLETTER_EMAIL_NOT_VERIFIED';
  END IF;

  RETURN v_email;
END;
$$;

-- The form of the public page: someone asks to subscribe an address (a guest, or an account that
-- asks about an address that is not its own). Decides what the server must mail and records the
-- request; sends nothing itself. The answer is the outcome (confirm: mail the link of the
-- confirmation; already: mail "you are already subscribed"; nothing: mail nothing), the language
-- the mail goes in (that of the new request for a confirmation, of the subscription for "already";
-- empty means no language) and the salt of the link of management of the subscription the mail is
-- about (the server derives the token from it). The outcome of an address, by its state:
--   on the blocklist (the HMAC the server computed from the address)   nothing
--   a live subscription of an account                                  nothing (its owner sees it
--                                                                      in the profile)
--   a subscription of the form in force or paused by a complaint       already
--   a request that waits                                               confirm with a new token, the
--                                                                      three days counted again, the
--                                                                      old token dead and the language
--                                                                      of this request
--   no live row (also when it only has ended or bounced ones)          a new request, confirm
-- A mail of either kind goes to an address at most once a day: the day is counted from the later of
-- the last mail of confirmation (lastConfirmMailAt) and the last "already subscribed"
-- (lastAlreadyMailAt) of the row, for both kinds, so after the one the other waits for its day too.
-- A step that mails nothing changes nothing and writes nothing. The request that mails is a line of
-- the journal (requested, with the version of the policy). The outcome does not depend on the actor:
-- the server turns every one into the same public answer. The address is trimmed and lower-cased
-- here. NEWSLETTER_LOCALE_INVALID: the language is not a code of one (the server checks
-- the languages the shop has before it asks). The step takes the lock of the HMAC, then the lock of
-- the address, before it looks at the blocklist and the rows: a block of the address made at the
-- same time (newsletter_block_add, newsletter_not_me) is seen by the request, or sees its request.
-- p_manage_salt, p_manage_hash and p_unsubscribe_hash are for a new request: the salt, the sha256 of
-- the token of the page of management and the sha256 of the token of the unsubscribe button of the
-- mail clients, both tokens made from the salt; a request that finds a row keeps the links it has.
CREATE OR REPLACE FUNCTION cartlify.newsletter_request (
  p_email text,
  p_email_hmac text,
  p_locale text,
  p_confirm_hash text,
  p_manage_salt text,
  p_manage_hash text,
  p_unsubscribe_hash text,
  p_ip text,
  p_user_agent text
) RETURNS TABLE (outcome text, locale text, manage_salt text) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := now() AT TIME ZONE 'UTC';
  v_email text := lower(btrim(p_email));
  v_sub   cartlify.newsletter_subscriptions%ROWTYPE;
  v_id    integer;
  v_last  timestamp;
BEGIN
  IF p_locale IS NOT NULL AND NOT cartlify.locale_code_valid(p_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.hmac.' || coalesce(p_email_hmac, '')));
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || coalesce(v_email, '')));

  IF EXISTS (
    SELECT 1 FROM cartlify.newsletter_form_blocklist AS b WHERE b."emailHmac" = p_email_hmac
  ) THEN
    RETURN QUERY SELECT 'nothing'::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status IN ('pending', 'active', 'paused_complaint')
  FOR UPDATE;

  IF FOUND THEN
    -- one limit for the mails of both kinds: the later of the two last mails
    v_last := greatest(v_sub."lastConfirmMailAt", v_sub."lastAlreadyMailAt");

    IF v_sub.status = 'pending' THEN
      IF v_last IS NOT NULL AND v_last > v_now - interval '1 day' THEN
        RETURN QUERY SELECT 'nothing'::text, NULL::text, NULL::text;
        RETURN;
      END IF;

      UPDATE cartlify.newsletter_subscriptions AS s
      SET
        "confirmHash" = p_confirm_hash,
        "confirmExpiresAt" = v_now + interval '3 days',
        "lastConfirmMailAt" = v_now,
        locale = p_locale,
        "updatedAt" = v_now
      WHERE s.id = v_sub.id;

      PERFORM cartlify.newsletter_log_event (v_sub.id, 'requested', 'form', p_ip, p_user_agent, p_locale);

      RETURN QUERY SELECT 'confirm'::text, p_locale, v_sub."manageSalt"::text;
      RETURN;
    END IF;

    IF v_sub.source = 'account'
       OR (v_last IS NOT NULL AND v_last > v_now - interval '1 day') THEN
      RETURN QUERY SELECT 'nothing'::text, NULL::text, NULL::text;
      RETURN;
    END IF;

    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      "lastAlreadyMailAt" = v_now,
      "updatedAt" = v_now
    WHERE s.id = v_sub.id;

    RETURN QUERY SELECT 'already'::text, v_sub.locale::text, v_sub."manageSalt"::text;
    RETURN;
  END IF;

  INSERT INTO cartlify.newsletter_subscriptions (
    email,
    "emailHmac",
    source,
    locale,
    status,
    "confirmHash",
    "confirmExpiresAt",
    "manageSalt",
    "manageHash",
    "unsubscribeHash",
    "lastConfirmMailAt",
    "createdAt",
    "updatedAt"
  )
  VALUES (
    v_email,
    p_email_hmac,
    'form',
    p_locale,
    'pending',
    p_confirm_hash,
    v_now + interval '3 days',
    p_manage_salt,
    p_manage_hash,
    p_unsubscribe_hash,
    v_now,
    v_now,
    v_now
  )
  RETURNING id INTO v_id;

  PERFORM cartlify.newsletter_log_event (v_id, 'requested', 'form', p_ip, p_user_agent, p_locale);

  RETURN QUERY SELECT 'confirm'::text, p_locale, p_manage_salt;
END;
$$;

-- The mail of the form that the provider did not take: the form marked the address when it decided to
-- mail it (lastConfirmMailAt for a confirmation, lastAlreadyMailAt for "you are already subscribed"),
-- so that an address is mailed once a day at most, and a mail that never left must not cost the person
-- their day. p_kind is confirm or already (NEWSLETTER_MAIL_KIND_INVALID otherwise). The mark of that
-- kind on the live row of the address (a request that waits, a subscription in force or paused) is
-- taken back, and only while it is a fresh one, set within the last 5 minutes: the mark of a mail that
-- went long ago is the truth about that mail, whatever a caller says. The other mark stays. Returns
-- true when a mark was taken back. Any actor, as the form: the server calls it for the request it
-- just answered. The step holds the lock of the address, the one every step on it takes.
CREATE OR REPLACE FUNCTION cartlify.newsletter_request_mail_failed (
  p_email text,
  p_kind text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now    timestamp := now() AT TIME ZONE 'UTC';
  v_email  text := lower(btrim(p_email));
  v_fresh  CONSTANT interval := interval '5 minutes';
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('confirm', 'already') THEN
    RAISE EXCEPTION 'NEWSLETTER_MAIL_KIND_INVALID';
  END IF;

  IF v_email IS NULL OR v_email = '' THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  IF p_kind = 'confirm' THEN
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      "lastConfirmMailAt" = NULL,
      "updatedAt" = v_now
    WHERE s.email = v_email
      AND s.status IN ('pending', 'active', 'paused_complaint')
      AND s."lastConfirmMailAt" > v_now - v_fresh;
  ELSE
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      "lastAlreadyMailAt" = NULL,
      "updatedAt" = v_now
    WHERE s.email = v_email
      AND s.status IN ('pending', 'active', 'paused_complaint')
      AND s."lastAlreadyMailAt" > v_now - v_fresh;
  END IF;

  RETURN FOUND;
END;
$$;

-- The link "confirm the subscription" of the mail: p_confirm_hash is the sha256 of its token. The
-- request that waits (and has not expired) becomes a subscription in force; the token dies with
-- it. confirmed (with the language of the subscription, empty for none) or invalid (the token is
-- unknown, was used, was replaced by a newer mail, or is older than its three days). The line of the
-- journal is confirmed, with the version of the privacy policy. A confirmation gives its address: the
-- click proves the box is alive, the app takes it off the list of the bounces of the mail provider.
-- The version of this function before the address: the type of its answer changed, so that version
-- goes once, and its right to be called comes back with db/01. Temporary: gone once dev and prod have
-- the new one and their check against the snapshot is green.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'cartlify' AND p.proname = 'newsletter_confirm'
      AND NOT ('email' = ANY (COALESCE(p.proargnames, ARRAY[]::text[])))
  ) THEN
    DROP FUNCTION cartlify.newsletter_confirm (text, text, text);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION cartlify.newsletter_confirm (
  p_confirm_hash text,
  p_ip text,
  p_user_agent text
) RETURNS TABLE (outcome text, locale text, email text) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  p_confirm_hash := btrim(p_confirm_hash);

  IF p_confirm_hash IS NULL OR p_confirm_hash = '' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."confirmHash" = p_confirm_hash AND s.status = 'pending' AND s."confirmExpiresAt" > v_now
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'active',
    "confirmHash" = NULL,
    "confirmExpiresAt" = NULL,
    "confirmedAt" = v_now,
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  PERFORM cartlify.newsletter_log_event (v_sub.id, 'confirmed', 'form', p_ip, p_user_agent, v_sub.locale);

  RETURN QUERY SELECT 'confirmed'::text, v_sub.locale::text, v_sub.email::text;
END;
$$;

-- The second button of the same mail, "this was not me, do not send more": p_confirm_hash is the
-- sha256 of the same token, which works for as long as the confirmation does. The HMAC of the
-- address goes to the blocklist as the person's own entry (an entry that exists stays), and the
-- request is removed with its lines: it goes pending, ended (not_me), its lines, the row (the
-- guards let a journal go only with an ended subscription). Returns true when it did so, false for
-- a token that is unknown, spent or expired (nothing changes). A subscription in force of the
-- address, if there is one, is not touched: the blocklist is for new requests. The step looks the
-- request up first, takes the lock of its HMAC and of its address (the order of newsletter_request
-- and newsletter_block_add, so a request of the address made at the same time is answered with
-- nothing, not given a new request beside the entry), then reads the request again with its row
-- locked, since another step may have changed it while this one waited.
CREATE OR REPLACE FUNCTION cartlify.newsletter_not_me (p_confirm_hash text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  p_confirm_hash := btrim(p_confirm_hash);

  IF p_confirm_hash IS NULL OR p_confirm_hash = '' THEN
    RETURN false;
  END IF;

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."confirmHash" = p_confirm_hash AND s.status = 'pending' AND s."confirmExpiresAt" > v_now;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.hmac.' || coalesce(v_sub."emailHmac", '')));
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_sub.email));

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.id = v_sub.id
    AND s."confirmHash" = p_confirm_hash
    AND s.status = 'pending'
    AND s."confirmExpiresAt" > v_now
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_sub."emailHmac" IS NOT NULL THEN
    INSERT INTO cartlify.newsletter_form_blocklist ("emailHmac", "byPerson", "createdAt")
    VALUES (v_sub."emailHmac", true, v_now)
    ON CONFLICT ("emailHmac") DO NOTHING;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'ended',
    "confirmHash" = NULL,
    "confirmExpiresAt" = NULL,
    "endedAt" = v_now,
    "endReason" = 'not_me',
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  DELETE FROM cartlify.newsletter_subscription_events AS e WHERE e."subscriptionId" = v_sub.id;

  DELETE FROM cartlify.newsletter_subscriptions AS s WHERE s.id = v_sub.id;

  RETURN true;
END;
$$;

-- The page "manage the subscription" shows the subscription behind the link of a mail:
-- p_manage_hash is the sha256 of the token of management. The link works while the subscription is
-- in force or paused by a complaint (the server derives the token of every mail from the salt of
-- the row); for a request that waits, an ended or a stopped subscription, and for a token nobody
-- was given, it is NEWSLETTER_LINK_INVALID. can_change_locale: only a subscription of the form has
-- its language changed here, the one of an account is changed in the profile.
CREATE OR REPLACE FUNCTION cartlify.newsletter_manage_get (p_manage_hash text) RETURNS TABLE (
  email text,
  source text,
  locale text,
  status text,
  can_change_locale boolean
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  RETURN QUERY
  SELECT s.email::text, s.source::text, s.locale::text, s.status::text, s.source = 'form'
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."manageHash" = btrim(p_manage_hash) AND s.status IN ('active', 'paused_complaint');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;
END;
$$;

-- Changes the language of a subscription of the form from the page of management. Returns true
-- when it changed, false when the subscription has that language already (nothing is written).
-- NEWSLETTER_LOCALE_INVALID: not a code of a language (the page cannot choose "no language");
-- NEWSLETTER_LOCALE_NOT_ALLOWED: the subscription is the one of an account (its language is
-- changed in the profile); NEWSLETTER_LINK_INVALID: no subscription in force behind the link. The
-- line of the journal is locale_changed, in the new language.
CREATE OR REPLACE FUNCTION cartlify.newsletter_manage_set_locale (
  p_manage_hash text,
  p_locale text,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  IF p_locale IS NULL OR NOT cartlify.locale_code_valid(p_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."manageHash" = btrim(p_manage_hash) AND s.status IN ('active', 'paused_complaint')
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;

  IF v_sub.source <> 'form' THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_NOT_ALLOWED';
  END IF;

  IF v_sub.locale IS NOT DISTINCT FROM p_locale THEN
    RETURN false;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    locale = p_locale,
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  PERFORM cartlify.newsletter_log_event (
    v_sub.id, 'locale_changed', 'manage_page', p_ip, p_user_agent, p_locale
  );

  RETURN true;
END;
$$;

-- Ends the subscription behind the link of management, from the page of management (the place is
-- manage_page, the only one this step takes: the button of the mail client has a token and a function
-- of its own, newsletter_unsubscribe_one_click). Returns true when it ended the subscription now;
-- false for a link whose subscription is not in force any more (ended already, stopped, or only a
-- request), so a second tap or a double submit changes nothing. NEWSLETTER_LINK_INVALID: a token
-- nobody was given; NEWSLETTER_PLACE_INVALID: any other place. p_campaign_id is the campaign whose
-- mail the person came from (newsletter_unsubscribe_subscription counts it).
CREATE OR REPLACE FUNCTION cartlify.newsletter_manage_unsubscribe (
  p_manage_hash text,
  p_campaign_id integer,
  p_place text,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  IF p_place IS NULL OR p_place <> 'manage_page' THEN
    RAISE EXCEPTION 'NEWSLETTER_PLACE_INVALID';
  END IF;

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."manageHash" = btrim(p_manage_hash)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;

  IF v_sub.status NOT IN ('active', 'paused_complaint') THEN
    RETURN false;
  END IF;

  PERFORM cartlify.newsletter_unsubscribe_subscription (
    v_sub.id, p_campaign_id, p_place, p_ip, p_user_agent
  );

  RETURN true;
END;
$$;

-- The button of the mail client (RFC 8058, the one-click unsubscribe): p_unsubscribe_hash is the
-- sha256 of the token of the unsubscribe that every mail of the subscription carries in the header
-- List-Unsubscribe. It is a token of its own, made from the salt of the row with a mark of its own, and
-- opens this and nothing else: not the page of management, not its export, not the language. Ends the
-- subscription in force or paused, the place of the line of the journal being mail_client; returns true
-- when it ended it now, false for a link whose subscription is not in force any more, so a second press
-- changes nothing. NEWSLETTER_LINK_INVALID: a token nobody was given (the token of the page of
-- management is one). p_campaign_id is the campaign whose mail the person came from
-- (newsletter_unsubscribe_subscription counts it). Any actor: the token in the hand is the key.
CREATE OR REPLACE FUNCTION cartlify.newsletter_unsubscribe_one_click (
  p_unsubscribe_hash text,
  p_campaign_id integer,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."unsubscribeHash" = btrim(p_unsubscribe_hash)
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;

  IF v_sub.status NOT IN ('active', 'paused_complaint') THEN
    RETURN false;
  END IF;

  PERFORM cartlify.newsletter_unsubscribe_subscription (
    v_sub.id, p_campaign_id, 'mail_client', p_ip, p_user_agent
  );

  RETURN true;
END;
$$;

-- Puts a subscription paused by a complaint back in force, from the page of management. Returns
-- true when it did, false when the subscription was in force already. The line of the journal is
-- restored. (The server takes the address off the list of complaints of the provider.)
-- NEWSLETTER_LINK_INVALID: no subscription in force or paused behind the link.
CREATE OR REPLACE FUNCTION cartlify.newsletter_manage_resume (
  p_manage_hash text,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
  v_sub cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."manageHash" = btrim(p_manage_hash) AND s.status IN ('active', 'paused_complaint')
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;

  IF v_sub.status = 'active' THEN
    RETURN false;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'active',
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  PERFORM cartlify.newsletter_log_event (
    v_sub.id, 'restored', 'manage_page', p_ip, p_user_agent, v_sub.locale
  );

  RETURN true;
END;
$$;

-- The data of the subscription behind the link and its journal, for the person to download:
-- {"subscriptions": [one]} (newsletter_export_subscriptions). NEWSLETTER_LINK_INVALID: no
-- subscription in force or paused behind the link.
CREATE OR REPLACE FUNCTION cartlify.newsletter_manage_export (p_manage_hash text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_id integer;
BEGIN
  SELECT s.id
  INTO v_id
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s."manageHash" = btrim(p_manage_hash) AND s.status IN ('active', 'paused_complaint');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_LINK_INVALID';
  END IF;

  RETURN cartlify.newsletter_export_subscriptions (ARRAY[v_id]);
END;
$$;

-- An account subscribes its own address (from the profile, or at the registration). The owner of
-- the account or the system calls it (NEWSLETTER_FORBIDDEN); the address is the one of the account
-- and must be verified (NEWSLETTER_EMAIL_NOT_VERIFIED). The blocklist is for the form and is not
-- asked here. Returns
--   created    the address had no live subscription: a subscription of the account, in force at once;
--   converted  a request of the form was waiting on the address: it becomes the subscription of the
--              account in the same row (the history stays, the language is the one given here, and
--              the new salt and hash of the link of management replace the old, never mailed);
--   already    the address has a subscription in force or paused (of the form or of the account):
--              nothing changes.
-- p_manage_salt, p_manage_hash and p_unsubscribe_hash are the salt, the sha256 of the token of
-- management and the sha256 of the token of the unsubscribe the server derived for a new subscription
-- (or for the one a request is turned into); p_place is profile or registration
-- (NEWSLETTER_PLACE_INVALID);
-- p_locale is a code of a language or empty for no language (NEWSLETTER_LOCALE_INVALID). The
-- line of the journal is subscribed, with the version of the privacy policy.
CREATE OR REPLACE FUNCTION cartlify.newsletter_subscribe_account (
  p_user_id integer,
  p_locale text,
  p_manage_salt text,
  p_manage_hash text,
  p_unsubscribe_hash text,
  p_place text,
  p_ip text,
  p_user_agent text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := now() AT TIME ZONE 'UTC';
  v_email text := cartlify.newsletter_account_email (p_user_id);
  v_sub   cartlify.newsletter_subscriptions%ROWTYPE;
  v_id    integer;
BEGIN
  IF p_place IS NULL OR p_place NOT IN ('profile', 'registration') THEN
    RAISE EXCEPTION 'NEWSLETTER_PLACE_INVALID';
  END IF;

  IF p_locale IS NOT NULL AND NOT cartlify.locale_code_valid(p_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status IN ('pending', 'active', 'paused_complaint')
  FOR UPDATE;

  IF FOUND THEN
    IF v_sub.status <> 'pending' THEN
      RETURN 'already';
    END IF;

    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      source = 'account',
      "userId" = p_user_id,
      "emailHmac" = NULL,
      locale = p_locale,
      status = 'active',
      "confirmHash" = NULL,
      "confirmExpiresAt" = NULL,
      "confirmedAt" = v_now,
      "manageSalt" = p_manage_salt,
      "manageHash" = p_manage_hash,
      "unsubscribeHash" = p_unsubscribe_hash,
      "updatedAt" = v_now
    WHERE s.id = v_sub.id;

    PERFORM cartlify.newsletter_log_event (v_sub.id, 'subscribed', p_place, p_ip, p_user_agent, p_locale);

    RETURN 'converted';
  END IF;

  INSERT INTO cartlify.newsletter_subscriptions (
    email,
    "userId",
    source,
    locale,
    status,
    "manageSalt",
    "manageHash",
    "unsubscribeHash",
    "confirmedAt",
    "createdAt",
    "updatedAt"
  )
  VALUES (
    v_email,
    p_user_id,
    'account',
    p_locale,
    'active',
    p_manage_salt,
    p_manage_hash,
    p_unsubscribe_hash,
    v_now,
    v_now,
    v_now
  )
  RETURNING id INTO v_id;

  PERFORM cartlify.newsletter_log_event (v_id, 'subscribed', p_place, p_ip, p_user_agent, p_locale);

  RETURN 'created';
END;
$$;

-- The subscription in force (or paused by a complaint) on the address of the account, whether the
-- account made it or the form did; no row when there is none (a request that waits is not one
-- yet). can_change_locale: the language of a subscription of the account is changed here, the one
-- of the form on its page of management. subscribed_at: when it came into force (utc). The owner
-- of the account or the system (NEWSLETTER_FORBIDDEN), an address the account proved
-- (NEWSLETTER_EMAIL_NOT_VERIFIED).
CREATE OR REPLACE FUNCTION cartlify.newsletter_profile_get (p_user_id integer) RETURNS TABLE (
  source text,
  locale text,
  status text,
  can_change_locale boolean,
  subscribed_at timestamp
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email text := cartlify.newsletter_account_email (p_user_id);
BEGIN
  RETURN QUERY
  SELECT
    s.source::text,
    s.locale::text,
    s.status::text,
    s.source = 'account',
    COALESCE(s."confirmedAt", s."createdAt")
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status IN ('active', 'paused_complaint');
END;
$$;

-- Ends the subscription in force (or paused) on the address of the account, whichever made it.
-- Returns true when it ended one, false when there was none (a request that waits is not ended
-- here). Afterwards the profile can subscribe the account anew (newsletter_subscribe_account). The
-- line of the journal is unsubscribed, at the profile. The owner of the account or the system
-- (NEWSLETTER_FORBIDDEN), an address the account proved (NEWSLETTER_EMAIL_NOT_VERIFIED).
CREATE OR REPLACE FUNCTION cartlify.newsletter_profile_unsubscribe (
  p_user_id integer,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email text := cartlify.newsletter_account_email (p_user_id);
  v_id    integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  SELECT s.id
  INTO v_id
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status IN ('active', 'paused_complaint')
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM cartlify.newsletter_end_subscription (
    v_id, 'unsubscribed', 'unsubscribed', 'profile', p_ip, p_user_agent
  );

  RETURN true;
END;
$$;

-- Changes the language of the subscription of the account from the profile. Returns true when it
-- changed, false when there is no subscription in force or it has that language already (nothing is
-- written). The language of a subscription made by the form is changed on its page of management
-- only (NEWSLETTER_LOCALE_NOT_ALLOWED). NEWSLETTER_LOCALE_INVALID: not a code of a language. The
-- owner of the account or the system (NEWSLETTER_FORBIDDEN), an address the account proved
-- (NEWSLETTER_EMAIL_NOT_VERIFIED). The line of the journal is locale_changed, in the new language.
CREATE OR REPLACE FUNCTION cartlify.newsletter_profile_set_locale (
  p_user_id integer,
  p_locale text,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := now() AT TIME ZONE 'UTC';
  v_email text := cartlify.newsletter_account_email (p_user_id);
  v_sub   cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  IF p_locale IS NULL OR NOT cartlify.locale_code_valid(p_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status IN ('active', 'paused_complaint')
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_sub.source <> 'account' THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_NOT_ALLOWED';
  END IF;

  IF v_sub.locale IS NOT DISTINCT FROM p_locale THEN
    RETURN false;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    locale = p_locale,
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  PERFORM cartlify.newsletter_log_event (v_sub.id, 'locale_changed', 'profile', p_ip, p_user_agent, p_locale);

  RETURN true;
END;
$$;

-- Puts the subscription paused by a complaint back in force, from the profile. Returns true when
-- it did, false when there is none paused. The line of the journal is restored. (The server takes
-- the address off the list of complaints of the provider.) The owner of the account or the system
-- (NEWSLETTER_FORBIDDEN), an address the account proved (NEWSLETTER_EMAIL_NOT_VERIFIED).
CREATE OR REPLACE FUNCTION cartlify.newsletter_profile_resume (
  p_user_id integer,
  p_ip text,
  p_user_agent text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := now() AT TIME ZONE 'UTC';
  v_email text := cartlify.newsletter_account_email (p_user_id);
  v_sub   cartlify.newsletter_subscriptions%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  SELECT s.*
  INTO v_sub
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.email = v_email AND s.status = 'paused_complaint'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'active',
    "updatedAt" = v_now
  WHERE s.id = v_sub.id;

  PERFORM cartlify.newsletter_log_event (v_sub.id, 'restored', 'profile', p_ip, p_user_agent, v_sub.locale);

  RETURN true;
END;
$$;

-- The data of every subscription of the account that the person confirmed, with its journal, for the
-- export of the account: {"subscriptions": [...]}, oldest first (newsletter_export_subscriptions; a
-- request that was never confirmed is not given). The subscriptions are those the address of the
-- account has had (in force, ended, stopped), those that belong to the account (userId) and those of
-- the form that its deletion ended (endedUserId), which is how a deleted account, whose address is
-- not its own any more, is found. The owner of the account or the system (NEWSLETTER_FORBIDDEN, also
-- for an account that does not exist); an account that is not deleted must have proved its address
-- (NEWSLETTER_EMAIL_NOT_VERIFIED), a deleted one is looked up by its id only.
CREATE OR REPLACE FUNCTION cartlify.newsletter_profile_export (p_user_id integer) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_deleted timestamp;
  v_email   text;
BEGIN
  IF NOT (cartlify.is_system() OR cartlify.is_owner(p_user_id)) THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT u."deletedAt"
  INTO v_deleted
  FROM cartlify.users AS u
  WHERE u.id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  IF v_deleted IS NULL THEN
    v_email := cartlify.newsletter_account_email (p_user_id);
  END IF;

  RETURN cartlify.newsletter_export_subscriptions (
    ARRAY(
      SELECT s.id
      FROM cartlify.newsletter_subscriptions AS s
      WHERE s."userId" = p_user_id
         OR s."endedUserId" = p_user_id
         -- a subscription of the form on the address of the account; one another account had (an
         -- account deleted, whose address this one took) is of that person
         OR (v_email IS NOT NULL AND s.email = v_email
             AND s."userId" IS NULL AND s."endedUserId" IS NULL)
      ORDER BY s.id
    )
  );
END;
$$;

-- The account is going away: ends what is in force (or paused) on its address, a subscription of
-- the account and one of the form alike (the journal line is account_deleted; the reason of the end
-- is account_deleted). The subscription of the form it ends names the account (endedUserId), as the
-- address will not be the account's after the deletion and the export of the deleted account finds
-- the subscription by it. Returns how many it ended. The email comes from users, so call it before the
-- email is made anonymous. A request that waits is left to its three days. The subscription of the
-- form sits on the address, not on the account, so it is ended only when the account proved the
-- address (an unverified account ends only what is its own). Callable by the owner of the account
-- (the line says profile), the system (system) and an admin or root with an id (admin, with their
-- id on the line); anyone else is NEWSLETTER_FORBIDDEN. An account that does not exist ends nothing.
CREATE OR REPLACE FUNCTION cartlify.newsletter_end_for_account (p_user_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_email    text;
  v_verified boolean;
  v_place    text;
  v_actor    integer;
  v_count    integer := 0;
  v_row      record;
BEGIN
  IF cartlify.is_owner(p_user_id) THEN
    v_place := 'profile';
  ELSIF cartlify.is_system() THEN
    v_place := 'system';
  ELSIF cartlify.is_admin() AND cartlify.current_actor_id() IS NOT NULL THEN
    v_place := 'admin';
    v_actor := cartlify.current_actor_id();
  ELSE
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT lower(btrim(u.email)), u."isVerified"
  INTO v_email, v_verified
  FROM cartlify.users AS u
  WHERE u.id = p_user_id;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  FOR v_row IN
    SELECT s.id, s.source
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s.status IN ('active', 'paused_complaint')
      AND (s."userId" = p_user_id OR (v_verified AND s.email = v_email))
    ORDER BY s.id
    FOR UPDATE
  LOOP
    PERFORM cartlify.newsletter_end_subscription (
      v_row.id,
      'account_deleted',
      'account_deleted',
      v_place,
      NULL,
      NULL,
      NULL,
      v_actor,
      CASE WHEN v_row.source = 'form' THEN p_user_id END
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

------------------------------------------------------------
-- NEWSLETTERS: THE WEBHOOK, THE PEOPLE WHO RUN THEM, ROOT
------------------------------------------------------------
-- What the mail provider tells (newsletter_apply_event: the system), what the people who run the newsletters
-- do to the subscribers and to the blocklist (newsletter_admin_erase_address, newsletter_block_add:
-- a manager, i.e. root or an admin root allowed), and what only root does (newsletter_set_manager,
-- newsletter_locale_counts, newsletter_reset_locale). Each is a function that runs as the owner and
-- checks the actor itself (NEWSLETTER_FORBIDDEN). Taking an address off the blocklist is not a
-- function: a manager deletes the row, the policy of db/03 allows it. The cleanups of the retention
-- terms are with the others, above.

-- Removes a subscription and everything of it: a subscription that is live or in force is ended
-- first, with the reason given (the guard of the journal lets a line go only with an ended or
-- stopped subscription), then the lines of its journal and the row go, the mails of its campaigns
-- with it. Nothing is kept: the step for a request that was never confirmed (its address was
-- blocked). Internal step: runs with the rights of the caller,
-- which is a function of the newsletters running as the owner; the app has no execute right (db/01).
CREATE OR REPLACE FUNCTION cartlify.newsletter_erase_subscription (
  p_subscription_id integer,
  p_reason text
) RETURNS void LANGUAGE plpgsql
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  UPDATE cartlify.newsletter_subscriptions AS s
  SET
    status = 'ended',
    "confirmHash" = NULL,
    "confirmExpiresAt" = NULL,
    "endedAt" = v_now,
    "endReason" = p_reason::cartlify."NewsletterEndReason",
    "updatedAt" = v_now
  WHERE s.id = p_subscription_id AND s.status IN ('pending', 'active', 'paused_complaint');

  DELETE FROM cartlify.newsletter_subscription_events AS e WHERE e."subscriptionId" = p_subscription_id;

  DELETE FROM cartlify.newsletter_subscriptions AS s WHERE s.id = p_subscription_id;
END;
$$;

-- An event of the mail provider about a mail of a campaign, by the id of the row of the mail and of
-- its campaign (the server puts both into the mail, its tags; a row of another campaign is a mail of
-- another database). Only the system reports (NEWSLETTER_FORBIDDEN). The event
-- is one of bounced (the address does not exist), dropped (the mail did not arrive) and complained
-- (the person marked the mail as spam); any other is NEWSLETTER_EVENT_INVALID, whoever the mail is.
-- Returns applied, or unknown for a mail this database has no row for (of that campaign), or one the provider refused
-- (it has no outcome: the event is of some other mail, e.g. of another environment on the same
-- account of the provider) - never an error. A mail that waits (queued) counts as sent: the provider tells
-- of a mail only after it took it, and it can tell before the sending has written down that it
-- did (a bounce comes within a second), so the event is not lost; the row then gets the time the
-- event came as the time it was sent, which the check of the table wants of a mail with an
-- outcome (the sending that comes late writes only a row that still waits). What an event does:
--   bounced: the mail is bounced, the subscription stops (stopped_bounce, the reason bounced, a line
--     bounced from the webhook) if it is in force or paused, the campaign counts it as undelivered;
--   dropped: the mail is dropped and counted as undelivered; the subscription stays - unless
--     the provider says it dropped the mail because it knows the address (p_reason) as one that
--     bounced (address_bounced) or as one that complained (address_complained): then the subscription
--     is dealt with as the event of that reason would deal with it (bounced or complained below), and
--     the campaign still counts the mail as undelivered, not as a complaint; no reason leaves the
--     subscription, any other reason of a drop is NEWSLETTER_EVENT_INVALID;
--   complained: the mail is complained about and counted as a complaint, a subscription in force is
--     paused (paused_complaint, a line complaint); one that is paused already, ended or stopped is
--     left as it is.
-- The reason is read for the event dropped only; on the others it is ignored.
-- The first outcome of a mail is its outcome: an event for a mail that is bounced, dropped or
-- complained about already, the same again (the provider sends an event twice when a batch fails) or
-- another one, changes nothing and still answers applied, so nothing is counted twice. A
-- subscription that ended or stopped meanwhile is not touched (no line, no error), the mail and the
-- campaign are still told. The lines name the campaign whose mail caused them. Locks: the
-- subscription, then the mail, then the campaign, the order of the steps of a person.
-- the signature before 03.12.2026 (without the campaign of the mail): a temporary removal, gone once
-- dev and prod check green
DROP FUNCTION IF EXISTS cartlify.newsletter_apply_event (integer, text, text);

CREATE OR REPLACE FUNCTION cartlify.newsletter_apply_event (
  p_recipient_id integer,
  p_campaign_id integer,
  p_event text,
  p_reason text DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now       timestamp := now() AT TIME ZONE 'UTC';
  v_sub_id    integer;
  v_sub       cartlify.newsletter_subscriptions%ROWTYPE;
  v_recipient cartlify.newsletter_recipients%ROWTYPE;
  -- what the event does to the subscription: the event itself, or the event its reason stands for
  v_effect    text;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  -- the reason of a drop is one of ours or none; on the other events it is not read
  IF p_event IS NULL OR p_event NOT IN ('bounced', 'dropped', 'complained')
     OR (p_event = 'dropped' AND p_reason NOT IN ('address_bounced', 'address_complained')) THEN
    RAISE EXCEPTION 'NEWSLETTER_EVENT_INVALID';
  END IF;

  v_effect := CASE
    WHEN p_event = 'dropped' AND p_reason = 'address_bounced' THEN 'bounced'
    WHEN p_event = 'dropped' AND p_reason = 'address_complained' THEN 'complained'
    ELSE p_event
  END;

  -- the mail is named by its row and its campaign: a database with the same ids (another
  -- environment on the same account of the provider) has the row under another campaign
  SELECT r."subscriptionId" INTO v_sub_id
  FROM cartlify.newsletter_recipients AS r
  WHERE r.id = p_recipient_id AND r."campaignId" = p_campaign_id;

  IF NOT FOUND THEN
    RETURN 'unknown';
  END IF;

  SELECT s.* INTO v_sub FROM cartlify.newsletter_subscriptions AS s WHERE s.id = v_sub_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'unknown';
  END IF;

  SELECT r.* INTO v_recipient FROM cartlify.newsletter_recipients AS r WHERE r.id = p_recipient_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'unknown';
  END IF;

  IF v_recipient.status IN ('bounced', 'dropped', 'complained') THEN
    RETURN 'applied';
  END IF;

  IF v_recipient.status NOT IN ('queued', 'sent') THEN
    RETURN 'unknown';
  END IF;

  UPDATE cartlify.newsletter_recipients AS r
  SET
    status = (
      p_event
    )::cartlify."NewsletterRecipientStatus",
    "sentAt" = coalesce(r."sentAt", v_now),
    "updatedAt" = v_now
  WHERE r.id = v_recipient.id;

  UPDATE cartlify.newsletter_campaigns AS c
  SET
    "undeliveredCount" = c."undeliveredCount" + CASE WHEN p_event = 'complained' THEN 0 ELSE 1 END,
    "complaintCount" = c."complaintCount" + CASE WHEN p_event = 'complained' THEN 1 ELSE 0 END,
    "updatedAt" = v_now
  WHERE c.id = v_recipient."campaignId";

  IF v_effect = 'bounced' AND v_sub.status IN ('active', 'paused_complaint') THEN
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      status = 'stopped_bounce',
      "confirmHash" = NULL,
      "confirmExpiresAt" = NULL,
      "endedAt" = v_now,
      "endReason" = 'bounced',
      "updatedAt" = v_now
    WHERE s.id = v_sub.id;

    PERFORM cartlify.newsletter_log_event (
      v_sub.id, 'bounced', 'webhook', NULL, NULL, v_sub.locale, v_recipient."campaignId"
    );
  ELSIF v_effect = 'complained' AND v_sub.status = 'active' THEN
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      status = 'paused_complaint',
      "updatedAt" = v_now
    WHERE s.id = v_sub.id;

    PERFORM cartlify.newsletter_log_event (
      v_sub.id, 'complaint', 'webhook', NULL, NULL, v_sub.locale, v_recipient."campaignId"
    );
  END IF;

  RETURN 'applied';
END;
$$;

-- An admin erases an address on the word of the person (the request comes to support@): every
-- subscription the address ever had is made anonymous in place, and the row stays as the proof that
-- there was a consent (the dates, the states and the lines of the journal remain), without a trace of
-- who gave it. For each row of the address, whatever its state:
--   the address becomes the placeholder of the row (newsletter_erased_email), the HMAC of the address
--     and the confirmation link are emptied, the account that ended it is forgotten;
--   the salt and the hashes of the links of management and of the unsubscribe are replaced by random
--     ones that nobody holds, so no link of a mail the address was sent opens anything;
--   what is live (waiting, in force, paused) ends, with the reason removed_by_admin and the time now;
--     one that ended or was stopped keeps its state, its reason and its time;
--   the address and the browser of every line of its journal are emptied.
-- What the mails of the campaigns say of the row, the totals, and the blocklist are not touched: the
-- blocklist holds the HMAC of an address that asked for no more mail, which still should not get any.
-- A mail of a campaign still waiting to be sent to a subscription that ended is left out by the
-- sending. Only a manager (NEWSLETTER_FORBIDDEN, before the id is looked at). The id names any row of
-- the address; the rows are the ones that have the address of that row, and a row that is anonymous
-- already is not done again. Returns how many rows it made anonymous: 0 for an id this database has no
-- subscription for, or for an address that was erased already. The step takes the lock of the address
-- (the one every step on it takes) and then its rows, in the order of their ids.
CREATE OR REPLACE FUNCTION cartlify.newsletter_admin_erase_address (p_subscription_id integer) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now   timestamp := now() AT TIME ZONE 'UTC';
  v_email text;
  v_row   record;
  v_count integer := 0;
BEGIN
  IF NOT cartlify.newsletter_manager() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT s.email INTO v_email FROM cartlify.newsletter_subscriptions AS s WHERE s.id = p_subscription_id;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_email));

  FOR v_row IN
    SELECT s.id
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s.email = v_email AND s.email <> cartlify.newsletter_erased_email (s.id)
    ORDER BY s.id
    FOR UPDATE
  LOOP
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      email = cartlify.newsletter_erased_email (s.id),
      "emailHmac" = NULL,
      "confirmHash" = NULL,
      "confirmExpiresAt" = NULL,
      "endedUserId" = NULL,
      "manageSalt" = cartlify.newsletter_random_hex (),
      "manageHash" = cartlify.newsletter_random_hex (),
      "unsubscribeHash" = cartlify.newsletter_random_hex (),
      status = (
        CASE WHEN s.status IN ('pending', 'active', 'paused_complaint') THEN 'ended' ELSE s.status END
      )::cartlify."NewsletterSubscriptionStatus",
      "endedAt" = coalesce(s."endedAt", v_now),
      "endReason" = coalesce(s."endReason", 'removed_by_admin'::cartlify."NewsletterEndReason"),
      "updatedAt" = v_now
    WHERE s.id = v_row.id;

    UPDATE cartlify.newsletter_subscription_events AS e
    SET
      ip = NULL,
      "userAgent" = NULL
    WHERE e."subscriptionId" = v_row.id AND (e.ip IS NOT NULL OR e."userAgent" IS NOT NULL);

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;

-- A manager blocks an address for the public form, on the word of the person: p_email_hmac is the
-- HMAC the server makes of the address (of the address trimmed and in lower case, the way this
-- database keeps it: newsletter_request lower-cases and trims the address itself, and the HMAC of
-- the server must be of the same text), p_reason a note (trimmed, cut to the 200 characters the
-- column holds, trimmed again where the cut fell on a space; empty is none). The entry names
-- the admin (blockedById is the actor, so root needs an account: NEWSLETTER_FORBIDDEN for root
-- without one, as for anybody who is not a manager). A request of that address that waits for its
-- confirmation is ended and removed with its journal, the way "this was not me" does (the button of
-- the mail it sent stops working); a subscription in force stays, the blocklist is for new
-- requests. An address that is blocked already is no error: the first entry stays, the waiting
-- request is removed all the same. Returns true when the entry was made now, false when it was
-- there. A value that is no HMAC is refused by the check of the table (23514). Taking the address
-- off the list is a DELETE of a manager (the policy of db/03). The step holds the lock of the HMAC
-- (the one newsletter_request and newsletter_not_me take before the lock of the address) from the
-- entry to its commit, so a request of the address that is made at the same time is either made
-- before the step and removed by it, or after it and answered with nothing: it cannot slip past.
CREATE OR REPLACE FUNCTION cartlify.newsletter_block_add (
  p_email_hmac text,
  p_reason text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_actor integer := cartlify.current_actor_id();
  v_added integer;
  v_row   record;
BEGIN
  IF NOT cartlify.newsletter_manager() OR v_actor IS NULL THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.hmac.' || coalesce(p_email_hmac, '')));

  INSERT INTO cartlify.newsletter_form_blocklist ("emailHmac", "blockedById", "byPerson", reason, "createdAt")
  VALUES (
    p_email_hmac,
    v_actor,
    false,
    nullif(btrim(left(btrim(p_reason), 200)), ''),
    now() AT TIME ZONE 'UTC'
  )
  ON CONFLICT ("emailHmac") DO NOTHING;

  GET DIAGNOSTICS v_added = ROW_COUNT;

  FOR v_row IN
    SELECT s.id, s.email
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s."emailHmac" = p_email_hmac AND s.status = 'pending'
    ORDER BY s.id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter.' || v_row.email));

    PERFORM 1
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s.id = v_row.id AND s.status = 'pending'
    FOR UPDATE;

    IF FOUND THEN
      PERFORM cartlify.newsletter_erase_subscription (v_row.id, 'removed_by_admin');
    END IF;
  END LOOP;

  RETURN v_added > 0;
END;
$$;

-- Root allows an admin to run the newsletters (p_value true) or takes the right away (false; no
-- value is false). Only root (NEWSLETTER_FORBIDDEN), also without an account. The right is the
-- column users."canManageNewsletters", which no statement of anybody changes (the guard of users,
-- db/05): this function runs as the owner for root, the one step the guard lets through. Allowing
-- an account that is not an admin, one that was deleted or one that does not exist is
-- NEWSLETTER_TARGET_NOT_ADMIN; taking the right away is allowed for any id and harmless. The right
-- is read from the database on every call (newsletter_manager), so it works and stops at once, in an
-- open session too. Returns true when the right changed, false when it was as asked. The line of the
-- audit log is the server's to write, and only when this says true.
CREATE OR REPLACE FUNCTION cartlify.newsletter_set_manager (
  p_admin_id integer,
  p_value boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_on   boolean := coalesce(p_value, false);
  v_user record;
BEGIN
  IF NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  SELECT u.role, u."canManageNewsletters" AS allowed, u."deletedAt" AS deleted
  INTO v_user
  FROM cartlify.users AS u
  WHERE u.id = p_admin_id
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_on THEN
      RAISE EXCEPTION 'NEWSLETTER_TARGET_NOT_ADMIN';
    END IF;

    RETURN false;
  END IF;

  IF v_on AND (v_user.role <> 'ADMIN' OR v_user.deleted IS NOT NULL) THEN
    RAISE EXCEPTION 'NEWSLETTER_TARGET_NOT_ADMIN';
  END IF;

  IF v_user.allowed = v_on THEN
    RETURN false;
  END IF;

  UPDATE cartlify.users AS u
  SET
    "canManageNewsletters" = v_on,
    "updatedAt" = now() AT TIME ZONE 'UTC'
  WHERE u.id = p_admin_id;

  RETURN true;
END;
$$;

-- How many accounts and subscriptions have each language, for the warning root sees before turning
-- a language off. Only root (NEWSLETTER_FORBIDDEN). One row for each language that at least one
-- account that is not deleted or one subscription that is not ended has (waiting, in force, paused
-- or stopped by a bounce: an ended one is frozen as the proof of the consent and keeps its
-- language), in the order of the codes; the people with no language are no row.
CREATE OR REPLACE FUNCTION cartlify.newsletter_locale_counts () RETURNS TABLE (
  locale text,
  accounts integer,
  subscriptions integer
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
BEGIN
  IF NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  RETURN QUERY
  WITH of_accounts AS (
    SELECT u.locale::text AS code, count(*) AS n
    FROM cartlify.users AS u
    WHERE u."deletedAt" IS NULL AND u.locale IS NOT NULL
    GROUP BY u.locale
  ),
  of_subscriptions AS (
    SELECT s.locale::text AS code, count(*) AS n
    FROM cartlify.newsletter_subscriptions AS s
    WHERE s.status <> 'ended' AND s.locale IS NOT NULL
    GROUP BY s.locale
  )
  SELECT
    coalesce(a.code, b.code),
    coalesce(a.n, 0)::integer,
    coalesce(b.n, 0)::integer
  FROM of_accounts AS a
  FULL OUTER JOIN of_subscriptions AS b ON b.code = a.code
  ORDER BY 1;
END;
$$;

-- Root turned a language off: every account that is not deleted, and every subscription that is not
-- ended, with that language is left with none (the language of the shop is used for its mails). One
-- line of the journal of each subscription says so (locale_reset, from the admin place, with the id
-- of root). An ended subscription is frozen and keeps its language. Only root (NEWSLETTER_FORBIDDEN);
-- NEWSLETTER_LOCALE_INVALID for what is not a code of a language;
-- NEWSLETTER_LOCALE_STILL_ENABLED for a language that is still turned on or is the language of the
-- shop: the current value of the settings enabledLocales and shopLocale (the latest row of the key
-- in shop_settings) is read here, so the step is taken after the setting without the language is
-- written, in the same transaction, and a language in use is never emptied. With no row of a key
-- the key holds nothing. Everything in one call, so one transaction: the accounts and the
-- subscriptions change together or not at all. Returns how many accounts and subscriptions it
-- changed. The language that returns later brings no one back.
CREATE OR REPLACE FUNCTION cartlify.newsletter_reset_locale (p_locale text) RETURNS TABLE (
  accounts integer,
  subscriptions integer
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now     timestamp := now() AT TIME ZONE 'UTC';
  v_actor   integer := cartlify.current_actor_id();
  v_enabled jsonb;
  v_shop    jsonb;
BEGIN
  IF NOT cartlify.is_root() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  IF p_locale IS NULL OR NOT cartlify.locale_code_valid(p_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  SELECT s.value INTO v_enabled
  FROM cartlify.shop_settings AS s WHERE s.key = 'enabledLocales' ORDER BY s.id DESC LIMIT 1;

  SELECT s.value INTO v_shop
  FROM cartlify.shop_settings AS s WHERE s.key = 'shopLocale' ORDER BY s.id DESC LIMIT 1;

  IF coalesce(v_enabled @> to_jsonb(p_locale), false) OR coalesce(v_shop @> to_jsonb(p_locale), false) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_STILL_ENABLED';
  END IF;

  UPDATE cartlify.users AS u
  SET
    locale = NULL,
    "updatedAt" = v_now
  WHERE u.locale = p_locale AND u."deletedAt" IS NULL;

  GET DIAGNOSTICS accounts = ROW_COUNT;

  WITH changed AS (
    UPDATE cartlify.newsletter_subscriptions AS s
    SET
      locale = NULL,
      "updatedAt" = v_now
    WHERE s.locale = p_locale AND s.status <> 'ended'
    RETURNING s.id
  ),
  logged AS (
    INSERT INTO cartlify.newsletter_subscription_events (
      "subscriptionId", event, place, ip, "userAgent", locale, "campaignId", "privacyVersion", "actorId", "createdAt"
    )
    SELECT
      c.id,
      'locale_reset'::cartlify."NewsletterEventKind",
      'admin'::cartlify."NewsletterEventPlace",
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      v_actor,
      v_now
    FROM changed AS c
    RETURNING 1
  )
  SELECT count(*)::integer INTO subscriptions FROM changed;

  RETURN NEXT;
END;
$$;

------------------------------------------------------------
-- NEWSLETTERS: THE SENDING
------------------------------------------------------------
-- The system (the admin context without a user id) sends the newsletters in passes
-- (src/jobs/newsletterPass.job.ts). A pass starts the campaigns whose time has come, takes the mails
-- that wait in portions, sends each one and writes how it went. Three steps are functions of the
-- database, because they take rows other sessions may take too, or touch tables the system may only
-- read: starting a campaign (newsletter_start_campaign), taking a portion of the mails
-- (newsletter_claim_recipients) and giving back the ones a pass did not send
-- (newsletter_release_recipients). The queue goes by the tries a mail has used, the fewest first, and by
-- id among the same: a mail that was refused, or found the provider busy, comes back behind the mails not
-- tried yet, so a few mails the provider refuses for themselves cannot keep the rest of a campaign
-- from going. The outcome of a mail is a plain update of the system (the policies
-- of db/03, the guard above). All three are for the system only (NEWSLETTER_FORBIDDEN).

-- Starts a scheduled campaign: it becomes sending, with the moment of the start, the data of the
-- products taken for it (p_snapshot, an object) and the number of mails planned; every subscription
-- in force now gets a row of a mail that waits (queued). A subscription made later, or one that is
-- paused, stopped or ended, gets none: the people are fixed at this moment. The language of a row is
-- the language of the subscription, the language of the shop (p_shop_locale) for one with none, as
-- long as the campaign has a subject in it; when it has not, the campaign's own rule decides:
-- shop_locale gives the person the language of the shop (if the campaign has a subject in it), skip
-- gives no row. The people are listed in the order of their subscriptions. The lock planning takes
-- (cartlify.newsletter_schedule) is taken first, so a start and a planning never read the limit of
-- the campaigns at the same time. The campaign is locked, so two starts at once give one winner; the
-- loser finds it already sending. The time (scheduledAt) is not checked here: the pass chooses the
-- campaigns whose time has come. The limit of the campaigns is not asked: a campaign that was
-- scheduled goes out. Returns the number of mails planned.
-- The subscriptions in force are locked for the start with a share lock on the key (FOR KEY SHARE):
-- a step that removes one, or replaces its links (the erasing of an address), waits for the start to
-- commit instead of taking the row from under the mails being made - which would end the start in the
-- foreign key of a mail (23503) - and a start that comes after such a step does not see the row in
-- force any more. A step that only changes the state, the language or a mark of the row does not
-- wait. The locks go after the lock of planning and before the lock of the campaign, the order of
-- the steps of a person (the subscription, then the campaign), so a person who unsubscribes naming
-- the campaign cannot wait for it while the start waits for them.
-- NEWSLETTER_LOCALE_INVALID: the language of the shop is not a code of one;
-- NEWSLETTER_SNAPSHOT_INVALID: the data of the products is not an object;
-- NEWSLETTER_CAMPAIGN_NOT_FOUND: no such campaign;
-- NEWSLETTER_CAMPAIGN_NOT_SCHEDULED: it is not scheduled any more (cancelled, started, still a draft).
CREATE OR REPLACE FUNCTION cartlify.newsletter_start_campaign (
  p_campaign_id integer,
  p_snapshot jsonb,
  p_shop_locale text
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now      timestamp := now() AT TIME ZONE 'UTC';
  v_campaign cartlify.newsletter_campaigns%ROWTYPE;
  v_subjects jsonb;
  v_count    integer;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  IF p_shop_locale IS NULL OR NOT cartlify.locale_code_valid(p_shop_locale) THEN
    RAISE EXCEPTION 'NEWSLETTER_LOCALE_INVALID';
  END IF;

  IF p_snapshot IS NULL OR jsonb_typeof(p_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'NEWSLETTER_SNAPSHOT_INVALID';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cartlify.newsletter_schedule'));

  PERFORM 1
  FROM cartlify.newsletter_subscriptions AS s
  WHERE s.status = 'active'
  ORDER BY s.id
  FOR KEY SHARE OF s;

  SELECT c.* INTO v_campaign FROM cartlify.newsletter_campaigns AS c WHERE c.id = p_campaign_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NEWSLETTER_CAMPAIGN_NOT_FOUND';
  END IF;

  IF v_campaign.status <> 'scheduled' THEN
    RAISE EXCEPTION 'NEWSLETTER_CAMPAIGN_NOT_SCHEDULED';
  END IF;

  -- a language the campaign has a subject in: a text that is not blank
  v_subjects := v_campaign.content -> 'subject';

  INSERT INTO cartlify.newsletter_recipients ("campaignId", "subscriptionId", locale, "createdAt", "updatedAt")
  SELECT p_campaign_id, s.id, pick.locale, v_now, v_now
  FROM cartlify.newsletter_subscriptions AS s
  CROSS JOIN LATERAL (
    SELECT
      CASE
        WHEN jsonb_typeof(v_subjects -> coalesce(s.locale, p_shop_locale)) = 'string'
             AND btrim(v_subjects ->> coalesce(s.locale, p_shop_locale)) <> ''
          THEN coalesce(s.locale, p_shop_locale)
        WHEN v_campaign."missingLocale" = 'shop_locale'
             AND jsonb_typeof(v_subjects -> p_shop_locale) = 'string'
             AND btrim(v_subjects ->> p_shop_locale) <> ''
          THEN p_shop_locale
        ELSE NULL
      END AS locale
  ) AS pick
  WHERE s.status = 'active' AND pick.locale IS NOT NULL
  ORDER BY s.id;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  UPDATE cartlify.newsletter_campaigns AS c
  SET
    status = 'sending',
    "startedAt" = v_now,
    "productsSnapshot" = p_snapshot,
    "plannedCount" = v_count,
    "updatedAt" = v_now
  WHERE c.id = p_campaign_id;

  RETURN v_count;
END;
$$;

-- Takes a portion of the mails that wait, for a pass to send: up to p_limit rows of campaigns that
-- are sending (a campaign that was stopped or finished is never taken from), the mails with the
-- fewest tries used first and by id among those with the same, both in the choice of the rows and
-- in the order they come back in, each leased to the caller: it gets one more try counted and the
-- time of the lease. A row that is leased
-- is left to its holder for p_lease_minutes; if the holder did not finish it by then (a crash, a
-- failure to be tried again), another call takes it again, and this is also how a mail the provider
-- failed on is tried again later (the lease is the pause between the tries). Rows other sessions hold
-- at this moment are passed over (SKIP LOCKED), so two calls never take the same row.
-- p_campaign_ids narrows the call to those campaigns (NULL: all).
-- What the sender needs comes back: the row, its campaign, the language, the address and the salt of
-- the token of the subscription (the token itself is made by the server), whether this is the
-- last try (the p_max_attempts-th): a mail that fails again is then given up, not left for another,
-- and previous_try, the time the mail was taken before this call (the database clock, the one that
-- writes the lease), empty for a mail taken for the first time. With it the sender can tell whether
-- the campaign had a mail taken by the provider since: the rows of such mails (status sent) carry
-- the database clock in updatedAt from the moment they were written down.
-- Before the portion is taken, two kinds of rows are put away, for the campaigns in question:
-- a mail that has been tried p_max_attempts times and not finished (a lease that ran out each time:
-- the process died on it) is rejected and counted in the campaign (rejectedCount), so one bad row
-- cannot keep a campaign sending for ever; and a mail whose subscription is not in force any more
-- (unsubscribed, bounced, complained about meanwhile) is skipped, never returned and counted in no
-- total of the campaign. The subscription is read without a lock (the steps of a person lock
-- subscription, then mail, then campaign; this one never takes a lock back). A p_limit below one
-- takes nothing, the rest is still put away.
-- The settings are the caller's to give and are checked before anything is done:
-- NEWSLETTER_LEASE_INVALID: p_lease_minutes is not from 1 minute to 1440 (a day);
-- NEWSLETTER_ATTEMPTS_INVALID: p_max_attempts is not from 1 to 20;
-- NEWSLETTER_LIMIT_INVALID: p_limit is over 1000 (a portion has a top).
CREATE OR REPLACE FUNCTION cartlify.newsletter_claim_recipients (
  p_limit integer,
  p_campaign_ids integer[],
  p_lease_minutes integer,
  p_max_attempts integer
) RETURNS TABLE (
  recipient_id integer,
  campaign_id integer,
  locale text,
  email text,
  manage_salt text,
  last_attempt boolean,
  previous_try timestamp
) LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_now          timestamp := now() AT TIME ZONE 'UTC';
  v_lease        interval;
  v_max_attempts integer := p_max_attempts;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  IF p_lease_minutes IS NULL OR p_lease_minutes < 1 OR p_lease_minutes > 1440 THEN
    RAISE EXCEPTION 'NEWSLETTER_LEASE_INVALID';
  END IF;

  IF p_max_attempts IS NULL OR p_max_attempts < 1 OR p_max_attempts > 20 THEN
    RAISE EXCEPTION 'NEWSLETTER_ATTEMPTS_INVALID';
  END IF;

  IF p_limit > 1000 THEN
    RAISE EXCEPTION 'NEWSLETTER_LIMIT_INVALID';
  END IF;

  v_lease := make_interval(mins => p_lease_minutes);

  -- a mail whose tries are used up, and whose last lease ran out without an answer
  WITH worn AS (
    SELECT r.id
    FROM cartlify.newsletter_recipients AS r
    JOIN cartlify.newsletter_campaigns AS c ON c.id = r."campaignId"
    WHERE r.status = 'queued'
      AND c.status = 'sending'
      AND r.attempts >= v_max_attempts
      AND r."updatedAt" <= v_now - v_lease
      AND (p_campaign_ids IS NULL OR r."campaignId" = ANY (p_campaign_ids))
    ORDER BY r.id
    FOR UPDATE OF r SKIP LOCKED
  ),
  given_up AS (
    UPDATE cartlify.newsletter_recipients AS r
    SET
      status = 'rejected',
      "updatedAt" = v_now
    FROM worn
    WHERE r.id = worn.id
    RETURNING r."campaignId"
  )
  UPDATE cartlify.newsletter_campaigns AS c
  SET
    "rejectedCount" = c."rejectedCount" + g.total,
    "updatedAt" = v_now
  FROM (
    SELECT u."campaignId", count(*)::integer AS total FROM given_up AS u GROUP BY u."campaignId"
  ) AS g
  WHERE c.id = g."campaignId";

  -- a mail whose subscription is not in force any more
  WITH left_out AS (
    SELECT r.id
    FROM cartlify.newsletter_recipients AS r
    JOIN cartlify.newsletter_campaigns AS c ON c.id = r."campaignId"
    JOIN cartlify.newsletter_subscriptions AS s ON s.id = r."subscriptionId"
    WHERE r.status = 'queued'
      AND c.status = 'sending'
      AND s.status <> 'active'
      AND (r.attempts = 0 OR r."updatedAt" <= v_now - v_lease)
      AND (p_campaign_ids IS NULL OR r."campaignId" = ANY (p_campaign_ids))
    ORDER BY r.id
    FOR UPDATE OF r SKIP LOCKED
  )
  UPDATE cartlify.newsletter_recipients AS r
  SET
    status = 'skipped',
    "updatedAt" = v_now
  FROM left_out
  WHERE r.id = left_out.id;

  IF p_limit IS NULL OR p_limit < 1 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH picked AS (
    SELECT r.id, r.attempts AS tried, r."updatedAt" AS tried_at
    FROM cartlify.newsletter_recipients AS r
    JOIN cartlify.newsletter_campaigns AS c ON c.id = r."campaignId"
    JOIN cartlify.newsletter_subscriptions AS s ON s.id = r."subscriptionId"
    WHERE r.status = 'queued'
      AND c.status = 'sending'
      AND s.status = 'active'
      AND r.attempts < v_max_attempts
      AND (r.attempts = 0 OR r."updatedAt" <= v_now - v_lease)
      AND (p_campaign_ids IS NULL OR r."campaignId" = ANY (p_campaign_ids))
    ORDER BY r.attempts, r.id
    LIMIT p_limit
    FOR UPDATE OF r SKIP LOCKED
  ),
  leased AS (
    UPDATE cartlify.newsletter_recipients AS r
    SET
      attempts = r.attempts + 1,
      "updatedAt" = v_now
    FROM picked
    WHERE r.id = picked.id
    RETURNING
      r.id,
      r."campaignId",
      r."subscriptionId",
      r.locale,
      r.attempts,
      CASE WHEN picked.tried > 0 THEN picked.tried_at END AS previous_try
  )
  SELECT
    l.id,
    l."campaignId",
    l.locale::text,
    s.email::text,
    s."manageSalt"::text,
    l.attempts >= v_max_attempts,
    l.previous_try
  FROM leased AS l
  JOIN cartlify.newsletter_subscriptions AS s ON s.id = l."subscriptionId"
  ORDER BY l.attempts, l.id;
END;
$$;

-- Gives back mails a pass took and did not try, or found the provider busy for (it was told to stop,
-- the provider refused its key, the campaign was stopped meanwhile): each one still waiting loses the
-- try its lease counted and is free to be taken again at once, in its place in the queue, as if it had
-- not been taken. Without it an outage of the provider would use up the tries of the mails at the head
-- of the queue, one pass after another. A mail the provider refused is not given back: it keeps its
-- try and waits out its lease (the sender simply does not call this for it). Rows no longer waiting are
-- left alone. Returns how many were given back.
CREATE OR REPLACE FUNCTION cartlify.newsletter_release_recipients (p_recipient_ids integer[]) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET
  search_path = cartlify,
  pg_temp AS $$
DECLARE
  v_released integer;
BEGIN
  IF NOT cartlify.is_system() THEN
    RAISE EXCEPTION 'NEWSLETTER_FORBIDDEN';
  END IF;

  UPDATE cartlify.newsletter_recipients AS r
  SET
    attempts = greatest(r.attempts - 1, 0),
    "updatedAt" = r."createdAt"
  WHERE r.id = ANY (p_recipient_ids) AND r.status = 'queued' AND r.attempts > 0;

  GET DIAGNOSTICS v_released = ROW_COUNT;

  RETURN v_released;
END;
$$;

COMMIT;
