const express = require("express");
const { pool } = require("./db");
const { requireTelegramUser } = require("./auth");
const crypto = require("crypto");

const router = express.Router();
const PRICE_CENTS = 5000;
const BALL_INTERVAL_MS = 6000;
const RESULT_SECONDS = 30;
const TIME_ZONE = "Africa/Addis_Ababa";

function localParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

function nextStartAt(now = new Date()) {
  const p = localParts(now);
  const localMidnight = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(localMidnight + offset * 86400000);
    if (![0, 6].includes(day.getUTCDay())) continue;
    // Ethiopia is UTC+3: 11:30 local = 08:30 UTC.
    const candidate = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 8, 30));
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error("Could not calculate the next Super Bingo schedule.");
}

function makeCard(seed) {
  let state = 21621;
  for (const ch of String(seed)) state = (state * 31 + ch.charCodeAt(0)) >>> 0;
  const randomInt = max => { state = (state * 1664525 + 1013904223) >>> 0; return state % max; };
  const sample = (min, max, count) => {
    const values = Array.from({ length: max - min + 1 }, (_, i) => i + min);
    for (let i = values.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [values[i], values[j]] = [values[j], values[i]];
    }
    return values.slice(0, count).sort((a, b) => a - b);
  };
  const cols = [sample(1,15,5), sample(16,30,5), sample(31,45,5), sample(46,60,5), sample(61,75,5)];
  const card = Array.from({ length: 5 }, (_, r) => Array.from({ length: 5 }, (_, c) => cols[c][r]));
  card[2][2] = 0;
  return card;
}

async function ensureUpcoming(client) {
  const existing = await client.query(
    "SELECT id FROM super_bingo_rounds WHERE status='scheduled' AND start_at>NOW() ORDER BY start_at LIMIT 1"
  );
  if (existing.rows[0]) return;
  const startAt = nextStartAt();
  await client.query(
    "INSERT INTO super_bingo_rounds(status,start_at) VALUES('scheduled',$1)",
    [startAt]
  );
}

async function drawNextBall(client, roundId) {
  const existing = await client.query("SELECT number FROM super_bingo_balls WHERE round_id=$1", [roundId]);
  const used = new Set(existing.rows.map(row => Number(row.number)));
  const remaining = Array.from({ length: 75 }, (_, i) => i + 1).filter(n => !used.has(n));
  if (!remaining.length) {
    await client.query(
      "UPDATE super_bingo_rounds SET status='completed',completed_at=NOW(),display_until=NOW()+($2 * INTERVAL '1 second') WHERE id=$1",
      [roundId, RESULT_SECONDS]
    );
    return;
  }
  const number = remaining[crypto.randomInt(remaining.length)];
  await client.query(
    "INSERT INTO super_bingo_balls(round_id,number,draw_order) VALUES($1,$2,$3)",
    [roundId, number, used.size + 1]
  );
  await client.query("UPDATE super_bingo_rounds SET last_ball_at=NOW() WHERE id=$1", [roundId]);
  if (used.size + 1 >= 75) await settleFullZigRound(client, roundId);
}

async function creditHouseShare(client, roundId, amountCents) {
  if (amountCents <= 0) return;
  const entry = await client.query(
    "INSERT INTO super_bingo_house_transactions(round_id,amount_cents,reference,note) VALUES($1,$2,$3,$4) ON CONFLICT(round_id) DO NOTHING RETURNING id",
    [roundId, amountCents, "super-house-round-" + roundId, "Super Bingo 20% House share · Round #" + roundId]
  );
  if (entry.rowCount === 1) {
    await client.query(
      "UPDATE super_bingo_house_wallet SET balance_cents=balance_cents+$1,updated_at=NOW() WHERE id=1",
      [amountCents]
    );
  }
}

async function settleFullZigRound(client, roundId) {
  const ballsResult = await client.query("SELECT number FROM super_bingo_balls WHERE round_id=$1", [roundId]);
  const called = new Set(ballsResult.rows.map(row => Number(row.number)));
  const allTickets = await client.query(
    "SELECT t.id,t.card_number,t.card,u.id AS user_id,u.first_name FROM super_bingo_tickets t JOIN users u ON u.id=t.user_id WHERE t.round_id=$1 ORDER BY t.id FOR UPDATE OF t,u",
    [roundId]
  );
  const isFull = card => card.flat().filter(n => Number(n) !== 0).every(n => called.has(Number(n)));
  const winners = allTickets.rows.filter(t => isFull(t.card));
  const sales = await client.query(
    "SELECT COALESCE(SUM(-w.amount_cents),0)::bigint AS total FROM super_bingo_tickets t JOIN wallet_transactions w ON w.reference='super-ticket-'||t.id WHERE t.round_id=$1",
    [roundId]
  );
  const totalSales = Number(sales.rows[0].total);
  const prizePool = Math.floor(totalSales * 0.80);
  const houseCents = totalSales - prizePool;
  await creditHouseShare(client, roundId, houseCents);
  const eachPrize = winners.length ? Math.floor(prizePool / winners.length) : 0;
  let remainder = winners.length ? prizePool - eachPrize * winners.length : 0;
  const winnerData = [];
  for (const w of winners) {
    const prize = eachPrize + (remainder-- > 0 ? 1 : 0);
    // Create the unique ledger entry first; only a newly inserted entry
    // may credit the wallet. This makes prize settlement safe against retries.
    const credit = await client.query(
      "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_bingo_prize',$2,$3,$4) ON CONFLICT(reference) DO NOTHING RETURNING id",
      [w.user_id, prize, "super-round-" + roundId + "-ticket-" + w.id, "Super Bingo Full Zig prize · Cartela #" + w.card_number]
    );
    if (credit.rowCount === 1) {
      await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2", [prize, w.user_id]);
    }
    winnerData.push({ name: w.first_name || "Player", cardNumber: Number(w.card_number), card: w.card, prizeCents: prize });
  }
  await client.query(
    "UPDATE super_bingo_rounds SET status='completed',winners=$2::jsonb,prize_pool_cents=$3,house_cents=$4,completed_at=NOW(),display_until=NOW()+($5 * INTERVAL '1 second') WHERE id=$1",
    [roundId, JSON.stringify(winnerData), prizePool, houseCents, RESULT_SECONDS]
  );
}

async function superBingoTick() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(782342)");
    let result = await client.query(
      "SELECT * FROM super_bingo_rounds WHERE status IN ('scheduled','drawing') ORDER BY start_at LIMIT 1 FOR UPDATE"
    );
    let round = result.rows[0];
    const now = Date.now();
    if (!round) {
      await ensureUpcoming(client);
    } else if (round.status === "scheduled" && new Date(round.start_at).getTime() <= now) {
      const sold = await client.query(
        "SELECT COUNT(*)::int AS n FROM super_bingo_tickets WHERE round_id=$1", [round.id]
      );
      if (!Number(sold.rows[0].n)) {
        await client.query("UPDATE super_bingo_rounds SET status='no_sales',completed_at=NOW() WHERE id=$1", [round.id]);
      } else {
        await client.query("UPDATE super_bingo_rounds SET status='drawing',started_at=NOW() WHERE id=$1", [round.id]);
        await drawNextBall(client, round.id);
      }
    } else if (round.status === "drawing") {
      const lastAt = round.last_ball_at ? new Date(round.last_ball_at).getTime() : new Date(round.started_at).getTime();
      if (now - lastAt >= BALL_INTERVAL_MS) await drawNextBall(client, round.id);
    }
    await ensureUpcoming(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Super Bingo scheduler failed:", error.message);
  } finally {
    client.release();
  }
}

async function getState(user) {
  const [roundResult, walletResult, resultResult] = await Promise.all([
    pool.query("SELECT * FROM super_bingo_rounds WHERE status IN ('scheduled','drawing') ORDER BY CASE WHEN status='drawing' THEN 0 ELSE 1 END,start_at DESC LIMIT 1"),
    pool.query("SELECT wallet_cents FROM users WHERE id=$1", [user.id]),
    pool.query("SELECT id,winners,prize_pool_cents,house_cents,completed_at FROM super_bingo_rounds WHERE status='completed' ORDER BY start_at DESC LIMIT 1")
  ]);
  const last = resultResult.rows[0] || null;
  const lastResult = last ? { id: Number(last.id), winners: last.winners || [], prizePoolCents: Number(last.prize_pool_cents || 0), houseCents: Number(last.house_cents || 0), completedAt: last.completed_at } : null;
  const round = roundResult.rows[0] || null;
  if (!round) return { round: null, tickets: [], balls: [], soldCardNumbers: [], lastResult, balanceCents: Number(walletResult.rows[0]?.wallet_cents || 0) };
  const [tickets, balls, sold] = await Promise.all([
    pool.query("SELECT id,card_number,card FROM super_bingo_tickets WHERE round_id=$1 AND user_id=$2 ORDER BY id", [round.id, user.id]),
    pool.query("SELECT number FROM super_bingo_balls WHERE round_id=$1 ORDER BY draw_order", [round.id]),
    pool.query("SELECT card_number FROM super_bingo_tickets WHERE round_id=$1", [round.id])
  ]);
  const called = balls.rows.map(row => Number(row.number));
  const now = Date.now();
  const countdown = round.status === "scheduled"
    ? Math.max(0, Math.ceil((new Date(round.start_at).getTime() - now) / 1000))
    : round.status === "completed" && round.display_until
      ? Math.max(0, Math.ceil((new Date(round.display_until).getTime() - now) / 1000)) : null;
  const drawBase = round.last_ball_at || round.started_at;
  const drawCountdown = round.status === "drawing"
    ? Math.max(0, Math.ceil((new Date(drawBase).getTime() + BALL_INTERVAL_MS - now) / 1000))
    : null;
  const soldCount = sold.rows.length;
  const sales = await pool.query(
    "SELECT COALESCE(SUM(-w.amount_cents),0)::bigint AS total FROM super_bingo_tickets t JOIN wallet_transactions w ON w.reference='super-ticket-'||t.id WHERE t.round_id=$1",
    [round.id]
  );
  return {
    round: {
      id: Number(round.id), status: round.status, startAt: round.start_at,
      countdown, drawCountdown, sold: soldCount,
      prizePoolCents: Math.floor(Number(sales.rows[0].total) * 0.80),
      houseCents: Number(round.house_cents || 0), winners: round.winners || []
    },
    tickets: tickets.rows.map(t => ({ id: Number(t.id), cardNumber: Number(t.card_number), card: t.card })),
    balls: called, latestBall: called.length ? called[called.length - 1] : null,
    soldCardNumbers: sold.rows.map(row => Number(row.card_number)),
    lastResult,
    balanceCents: Number(walletResult.rows[0]?.wallet_cents || 0)
  };
}

router.get("/state", requireTelegramUser, async (req, res) => {
  try { res.json(await getState(req.victorUser)); }
  catch (error) { console.error(error); res.status(500).json({ error: "Could not load Super Bingo." }); }
});

router.get("/preview/:cardNumber", requireTelegramUser, async (req, res) => {
  const number = Number(req.params.cardNumber);
  if (!Number.isInteger(number) || number < 1 || number > 600) return res.status(400).json({ error: "Choose a Cartela from 1 to 600." });
  try {
    const round = await pool.query("SELECT id,start_at FROM super_bingo_rounds WHERE status='scheduled' ORDER BY start_at LIMIT 1");
    if (!round.rows[0] || new Date(round.rows[0].start_at).getTime() <= Date.now()) return res.status(400).json({ error: "Super Bingo sales are closed for this round." });
    const sold = await pool.query("SELECT 1 FROM super_bingo_tickets WHERE round_id=$1 AND card_number=$2", [round.rows[0].id, number]);
    if (sold.rowCount) return res.status(400).json({ error: "This Cartela has already been sold." });
    res.json({ cardNumber: number, card: makeCard(String(round.rows[0].id) + ":" + number) });
  } catch (error) { console.error(error); res.status(500).json({ error: "Could not preview this Cartela." }); }
});

router.post("/tickets", requireTelegramUser, async (req, res) => {
  const raw = req.body?.cardNumbers;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 600) return res.status(400).json({ error: "Select at least one Cartela." });
  const numbers = raw.map(Number);
  if (numbers.some(n => !Number.isInteger(n) || n < 1 || n > 600) || new Set(numbers).size !== numbers.length) {
    return res.status(400).json({ error: "Choose different Cartela numbers from 1 to 600." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const roundResult = await client.query("SELECT * FROM super_bingo_rounds WHERE status='scheduled' ORDER BY start_at LIMIT 1 FOR UPDATE");
    const round = roundResult.rows[0];
    if (!round || new Date(round.start_at).getTime() <= Date.now()) throw new Error("ROUND_CLOSED");
    const userResult = await client.query("SELECT * FROM users WHERE telegram_id=$1 FOR UPDATE", [String(req.victorUser.telegram_id)]);
    const user = userResult.rows[0];
    if (!user) throw new Error("USER_NOT_FOUND");
    const occupied = await client.query("SELECT card_number FROM super_bingo_tickets WHERE round_id=$1 AND card_number=ANY($2::int[])", [round.id, numbers]);
    if (occupied.rowCount) throw new Error("CARD_SOLD");
    const total = numbers.length * PRICE_CENTS;
    if (Number(user.wallet_cents) < total) throw new Error("INSUFFICIENT_BALANCE");
    const tickets = [];
    for (const number of numbers) {
      const card = makeCard(String(round.id) + ":" + number);
      const inserted = await client.query(
        "INSERT INTO super_bingo_tickets(round_id,user_id,card_number,card) VALUES($1,$2,$3,$4::jsonb) RETURNING id,card_number,card",
        [round.id, user.id, number, JSON.stringify(card)]
      );
      const ticket = inserted.rows[0];
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_ticket_purchase',$2,$3,$4)",
        [user.id, -PRICE_CENTS, "super-ticket-" + ticket.id, "Super Bingo Cartela #" + number]
      );
      tickets.push({ id: Number(ticket.id), cardNumber: Number(ticket.card_number), card: ticket.card });
    }
    await client.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2", [total, user.id]);
    await client.query("COMMIT");
    res.json({ ok: true, tickets, balanceCents: Number(user.wallet_cents) - total });
  } catch (error) {
    await client.query("ROLLBACK");
    const messages = {
      ROUND_CLOSED: "Super Bingo has started. Cartela sales are closed.",
      USER_NOT_FOUND: "Player account not found.",
      CARD_SOLD: "A selected Cartela has already been sold.",
      INSUFFICIENT_BALANCE: "Your Wallet balance is not enough. Please deposit first."
    };
    res.status(400).json({ error: messages[error.message] || "Could not buy Super Bingo Cartela." });
  } finally { client.release(); }
});

router.post("/claim", requireTelegramUser, async (req, res) => {
  const ticketId = Number(req.body?.ticketId);
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) return res.status(400).json({ error: "Invalid BINGO claim." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(782342)");
    const roundResult = await client.query("SELECT * FROM super_bingo_rounds WHERE status='drawing' ORDER BY start_at DESC LIMIT 1 FOR UPDATE");
    const round = roundResult.rows[0];
    if (!round) throw new Error("ROUND_CLOSED");
    const userResult = await client.query("SELECT id,first_name FROM users WHERE telegram_id=$1 FOR UPDATE", [String(req.victorUser.telegram_id)]);
    const user = userResult.rows[0];
    if (!user) throw new Error("USER_NOT_FOUND");
    const ticketResult = await client.query("SELECT id,card_number,card FROM super_bingo_tickets WHERE id=$1 AND round_id=$2 AND user_id=$3 FOR UPDATE", [ticketId, round.id, user.id]);
    const ticket = ticketResult.rows[0];
    if (!ticket) throw new Error("TICKET_NOT_FOUND");
    const ballsResult = await client.query("SELECT number FROM super_bingo_balls WHERE round_id=$1 ORDER BY draw_order", [round.id]);
    const called = new Set(ballsResult.rows.map(row => Number(row.number)));
    const isFull = card => card.flat().filter(n => Number(n) !== 0).every(n => called.has(Number(n)));
    if (!isFull(ticket.card)) throw new Error("NOT_WINNER");
    const allTickets = await client.query(
      "SELECT t.id,t.card_number,t.card,u.id AS user_id,u.first_name FROM super_bingo_tickets t JOIN users u ON u.id=t.user_id WHERE t.round_id=$1 ORDER BY t.id FOR UPDATE OF t,u",
      [round.id]
    );
    const winners = allTickets.rows.filter(t => isFull(t.card));
    if (!winners.length) throw new Error("NOT_WINNER");
    const sales = await client.query(
      "SELECT COALESCE(SUM(-w.amount_cents),0)::bigint AS total FROM super_bingo_tickets t JOIN wallet_transactions w ON w.reference='super-ticket-'||t.id WHERE t.round_id=$1",
      [round.id]
    );
    const totalSales = Number(sales.rows[0].total);
    const prizePool = Math.floor(totalSales * 0.80);
    const houseCents = totalSales - prizePool;
    await creditHouseShare(client, round.id, houseCents);
    const eachPrize = Math.floor(prizePool / winners.length);
    let remainder = prizePool - eachPrize * winners.length;
    const winnerData = [];
    for (const w of winners) {
      const prize = eachPrize + (remainder-- > 0 ? 1 : 0);
      // The unique ledger reference is the idempotency guard for each prize.
      const credit = await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_bingo_prize',$2,$3,$4) ON CONFLICT(reference) DO NOTHING RETURNING id",
        [w.user_id, prize, "super-round-" + round.id + "-ticket-" + w.id, "Super Bingo Full Zig prize · Cartela #" + w.card_number]
      );
      if (credit.rowCount === 1) {
        await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2", [prize, w.user_id]);
      }
      winnerData.push({ name: w.first_name || "Player", cardNumber: Number(w.card_number), card: w.card, prizeCents: prize });
    }
    await client.query(
      "UPDATE super_bingo_rounds SET status='completed',winners=$2::jsonb,prize_pool_cents=$3,house_cents=$4,completed_at=NOW(),display_until=NOW()+($5 * INTERVAL '1 second') WHERE id=$1",
      [round.id, JSON.stringify(winnerData), prizePool, houseCents, RESULT_SECONDS]
    );
    await client.query("COMMIT");
    res.json({ ok: true, winners: winnerData, prizePoolCents: prizePool });
  } catch (error) {
    await client.query("ROLLBACK");
    const messages = {
      ROUND_CLOSED: "This Super Bingo round is no longer accepting claims.",
      USER_NOT_FOUND: "Player account not found.",
      TICKET_NOT_FOUND: "This Cartela is not yours.",
      NOT_WINNER: "NOT A WINNER! All 24 numbered cells must be called. The FREE center is automatic."
    };
    res.status(400).json({ error: messages[error.message] || "Could not verify Super Bingo claim." });
  } finally { client.release(); }
});

module.exports = { router, superBingoTick };
