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
