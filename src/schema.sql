CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  telegram_id TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL DEFAULT 'Player',
  username TEXT,
  phone_number TEXT,
  wallet_cents BIGINT NOT NULL DEFAULT 0 CHECK (wallet_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS game_rounds (
  id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('waiting','drawing','completed')),
  countdown_ends_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ,
  last_ball_at TIMESTAMPTZ,
  winners JSONB NOT NULL DEFAULT '[]'::jsonb,
  prize_pool_cents BIGINT NOT NULL DEFAULT 0,
  house_cents BIGINT NOT NULL DEFAULT 0,
  display_until TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS round_tickets (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES game_rounds(id),
  user_id BIGINT NOT NULL REFERENCES users(id),
  card_number INTEGER NOT NULL CHECK (card_number BETWEEN 1 AND 600),
  card JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(round_id, card_number)
);
CREATE TABLE IF NOT EXISTS drawn_balls (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES game_rounds(id),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 75),
  draw_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(round_id, number),
  UNIQUE(round_id, draw_order)
);
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  reference TEXT UNIQUE NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Backward-compatible migration for the legacy BravoBingo wallet tables.
-- Preserve Telegram identities and balances; never overwrite a migrated Victor wallet on restart.
DO $legacy$
BEGIN
  IF to_regclass('public.bot_users') IS NOT NULL AND to_regclass('public.wallets') IS NOT NULL THEN
    INSERT INTO users(id,telegram_id,first_name,username,wallet_cents)
    SELECT b.user_id,b.user_id::text,b.full_name,b.username,COALESCE(w.balance_cents,0)
    FROM bot_users b LEFT JOIN wallets w ON w.user_id=b.user_id
    ON CONFLICT (telegram_id) DO NOTHING;
    PERFORM setval(pg_get_serial_sequence('users','id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM users),1),1),true);
  END IF;
END $legacy$;

-- Older wallet_transactions used kind/description and text timestamps.
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS type TEXT;
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS reference TEXT;
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS note TEXT;
DO $legacy$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_transactions' AND column_name='kind') THEN
    EXECUTE 'UPDATE wallet_transactions SET type=COALESCE(type,kind)';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_transactions' AND column_name='description') THEN
    EXECUTE 'UPDATE wallet_transactions SET note=COALESCE(note,description)';
  END IF;
  EXECUTE 'UPDATE wallet_transactions SET reference=COALESCE(reference,''legacy-wallet-tx-''||id::text)';
END $legacy$;
ALTER TABLE wallet_transactions ALTER COLUMN type SET NOT NULL;
ALTER TABLE wallet_transactions ALTER COLUMN reference SET NOT NULL;
DO $legacy$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_transactions' AND column_name='kind') THEN
    ALTER TABLE wallet_transactions ALTER COLUMN kind DROP NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_transactions' AND column_name='description') THEN
    ALTER TABLE wallet_transactions ALTER COLUMN description DROP NOT NULL;
  END IF;
END $legacy$;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_reference_unique ON wallet_transactions(reference);
DO $legacy$
BEGIN
  IF (SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='wallet_transactions' AND column_name='created_at')='text' THEN
    ALTER TABLE wallet_transactions ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at::timestamptz;
  END IF;
END $legacy$;
ALTER TABLE wallet_transactions ALTER COLUMN created_at SET DEFAULT NOW();

CREATE TABLE IF NOT EXISTS payment_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('deposit','withdrawal')),
  method TEXT NOT NULL CHECK (method IN ('telebirr','cbe')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  sender_reference TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  admin_telegram_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS round_tickets_round_idx ON round_tickets(round_id);
CREATE INDEX IF NOT EXISTS drawn_balls_round_idx ON drawn_balls(round_id);
CREATE INDEX IF NOT EXISTS wallet_transactions_user_idx ON wallet_transactions(user_id, created_at DESC);
-- Preserve any legacy duplicate submissions for audit, while removing the
-- duplicate value from later rows so the unique index can be created safely.
ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS duplicate_reference_audit TEXT;
WITH ranked_references AS (
  SELECT id, sender_reference,
         ROW_NUMBER() OVER (PARTITION BY lower(btrim(sender_reference)) ORDER BY id) AS row_number
  FROM payment_requests
  WHERE kind = 'deposit' AND sender_reference IS NOT NULL AND btrim(sender_reference) <> ''
)
UPDATE payment_requests AS p
SET duplicate_reference_audit = ranked_references.sender_reference,
    sender_reference = NULL
FROM ranked_references
WHERE p.id = ranked_references.id AND ranked_references.row_number > 1;

CREATE INDEX IF NOT EXISTS payment_requests_status_idx ON payment_requests(status, created_at);
-- A Telebirr deposit transaction reference may belong to only one request/player.
-- Normalize case and surrounding whitespace so cosmetic differences cannot bypass the rule.
CREATE UNIQUE INDEX IF NOT EXISTS payment_requests_deposit_reference_unique
  ON payment_requests (lower(btrim(sender_reference)))
  WHERE kind = 'deposit' AND sender_reference IS NOT NULL AND btrim(sender_reference) <> '';

ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS payout_account TEXT;

ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS proof_file_id TEXT;

-- Store a SHA-256 fingerprint for every submitted deposit screenshot.
-- This prevents the exact same image file from being submitted again,
-- even when the player changes the Transaction ID / Reference Number.
ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS proof_sha256 TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS payment_requests_deposit_proof_unique
  ON payment_requests (proof_sha256)
  WHERE kind='deposit' AND proof_sha256 IS NOT NULL;



-- Admin controls: pause/resume state and persistent runtime game settings.
ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS paused_from_status TEXT;
ALTER TABLE game_rounds ADD COLUMN IF NOT EXISTS paused_remaining_ms BIGINT;
ALTER TABLE game_rounds DROP CONSTRAINT IF EXISTS game_rounds_status_check;
ALTER TABLE game_rounds ADD CONSTRAINT game_rounds_status_check CHECK (status IN ('waiting','drawing','paused','completed'));
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO app_settings(key,value) VALUES
  ('ticket_price_cents','1000'),('countdown_seconds','30'),('ball_interval_ms','6000'),('max_tickets_per_user','2')
ON CONFLICT(key) DO NOTHING;

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_number TEXT;

ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS admin_telegram_chat_id TEXT;
ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS admin_telegram_message_id BIGINT;


-- Super Bingo is isolated from VIP rounds and ticket constraints.
CREATE TABLE IF NOT EXISTS super_game_rounds (
  id BIGSERIAL PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('scheduled','waiting','drawing','completed')),
  scheduled_for TIMESTAMPTZ NOT NULL,
  countdown_ends_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  last_ball_at TIMESTAMPTZ,
  winners JSONB NOT NULL DEFAULT '[]'::jsonb,
  prize_pool_cents BIGINT NOT NULL DEFAULT 0,
  house_cents BIGINT NOT NULL DEFAULT 0,
  carryover_cents BIGINT NOT NULL DEFAULT 0 CHECK (carryover_cents >= 0),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE super_game_rounds ADD COLUMN IF NOT EXISTS carryover_cents BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS super_round_tickets (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES super_game_rounds(id),
  user_id BIGINT NOT NULL REFERENCES users(id),
  card_number INTEGER NOT NULL CHECK (card_number BETWEEN 1 AND 1250),
  card JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(round_id,card_number)
);
CREATE TABLE IF NOT EXISTS super_drawn_balls (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL REFERENCES super_game_rounds(id),
  number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 75),
  draw_order INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(round_id,number), UNIQUE(round_id,draw_order)
);
CREATE INDEX IF NOT EXISTS super_tickets_round_idx ON super_round_tickets(round_id);
CREATE INDEX IF NOT EXISTS super_balls_round_idx ON super_drawn_balls(round_id);

-- Isolated Super Bingo House Wallet and auditable, one-time round settlements.
CREATE TABLE IF NOT EXISTS super_house_wallet (
  id SMALLINT PRIMARY KEY CHECK (id=1),
  balance_cents BIGINT NOT NULL DEFAULT 0 CHECK (balance_cents>=0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO super_house_wallet(id,balance_cents) VALUES(1,0) ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS super_house_transactions (
  id BIGSERIAL PRIMARY KEY,
  round_id BIGINT NOT NULL UNIQUE REFERENCES super_game_rounds(id),
  amount_cents BIGINT NOT NULL CHECK (amount_cents>=0),
  reference TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
