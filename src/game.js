const { pool } = require("./db");
const crypto = require("crypto");

const TICKET_PRICE_CENTS = 1000;
const COUNTDOWN_SECONDS = 30;
const BALL_INTERVAL_MS = Math.max(1000, Number(process.env.BALL_INTERVAL_MS || 6000));
const RESULT_SECONDS = 10;
const MAX_TICKETS_PER_USER = 2;

async function getGameConfig() {
  const result = await pool.query("SELECT key,value FROM app_settings WHERE key = ANY($1::text[])", [["ticket_price_cents","countdown_seconds","ball_interval_ms","max_tickets_per_user"]]);
  const values = Object.fromEntries(result.rows.map(row => [row.key, Number(row.value)]));
  return {
    ticketPriceCents: Number.isSafeInteger(values.ticket_price_cents) && values.ticket_price_cents > 0 ? values.ticket_price_cents : TICKET_PRICE_CENTS,
    countdownSeconds: Number.isSafeInteger(values.countdown_seconds) && values.countdown_seconds >= 5 ? values.countdown_seconds : COUNTDOWN_SECONDS,
    ballIntervalMs: Number.isSafeInteger(values.ball_interval_ms) && values.ball_interval_ms >= 1000 ? values.ball_interval_ms : BALL_INTERVAL_MS,
    maxTicketsPerUser: Number.isSafeInteger(values.max_tickets_per_user) && values.max_tickets_per_user >= 1 && values.max_tickets_per_user <= 2 ? values.max_tickets_per_user : MAX_TICKETS_PER_USER
  };
}

function shuffledSample(min, max, count) {
  const values = Array.from({ length: max - min + 1 }, (_, i) => min + i);
  for (let i = values.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values.slice(0, count).sort((a, b) => a - b);
}

function makeCard(seed) {
  let state = 21621;
  for (const ch of String(seed)) state = (state * 31 + ch.charCodeAt(0)) >>> 0;
  const randomInt = max => { state = (state * 1664525 + 1013904223) >>> 0; return state % max; };
  const sample = (min,max,count) => {
    const values=Array.from({length:max-min+1},(_,i)=>i+min);
    for(let i=values.length-1;i>0;i--){const j=randomInt(i+1);[values[i],values[j]]=[values[j],values[i]];}
    return values.slice(0,count).sort((a,b)=>a-b);
  };
  const cols = [sample(1,15,5),sample(16,30,5),sample(31,45,5),sample(46,60,5),sample(61,75,5)];
  const card = Array.from({ length: 5 }, (_, r) =>
    Array.from({ length: 5 }, (_, c) => cols[c][r])
  );
  card[2][2] = 0;
  return card;
}

function winningPattern(card, called, marked = called, requiredLastBall = null) {
  // A cell is valid only when it is both player-marked and actually drawn.
  const hit = (r, c) => card[r][c] === 0 || (marked.has(Number(card[r][c])) && called.has(Number(card[r][c])));
  const includesLastBall = cells => requiredLastBall == null ||
    (marked.has(Number(requiredLastBall)) && cells.some(([r, c]) => Number(card[r][c]) === Number(requiredLastBall)));
  for (let r = 0; r < 5; r++) {
    const cells = [0, 1, 2, 3, 4].map(c => [r, c]);
    if (cells.every(([row, col]) => hit(row, col)) && includesLastBall(cells)) return "horizontal";
  }
  for (let c = 0; c < 5; c++) {
    const cells = [0, 1, 2, 3, 4].map(r => [r, c]);
    if (cells.every(([row, col]) => hit(row, col)) && includesLastBall(cells)) return "vertical";
  }
  const diagonalA = [0, 1, 2, 3, 4].map(i => [i, i]);
  if (diagonalA.every(([r, c]) => hit(r, c)) && includesLastBall(diagonalA)) return "diagonal";
  const diagonalB = [0, 1, 2, 3, 4].map(i => [i, 4 - i]);
  if (diagonalB.every(([r, c]) => hit(r, c)) && includesLastBall(diagonalB)) return "diagonal";
  const corners = [[0, 0], [0, 4], [4, 0], [4, 4]];
  if (corners.every(([r, c]) => hit(r, c)) && includesLastBall(corners)) return "corners";
  return null;
}

async function gameTick() {
  const config = await getGameConfig();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(782341)");
    let result = await client.query("SELECT * FROM game_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE");
    let round = result.rows[0];
    const now = Date.now();

    if (!round || (round.status === "completed" &&
        (!round.display_until || new Date(round.display_until).getTime() <= now))) {
      result = await client.query(
        "INSERT INTO game_rounds(status,countdown_ends_at) VALUES ('waiting', NOW() + ($1 * INTERVAL '1 second')) RETURNING *",
        [config.countdownSeconds]
      );
      round = result.rows[0];
    } else if (round.status === "waiting" &&
        new Date(round.countdown_ends_at).getTime() <= now) {
      const soldResult = await client.query(
        "SELECT COUNT(*)::int AS n FROM round_tickets WHERE round_id=$1",
        [round.id]
      );
      const sold = Number(soldResult.rows[0].n);

      if (sold === 0) {
        // Empty lobby: keep the same waiting round and restart its 30-second timer.
        await client.query(
          "UPDATE game_rounds SET countdown_ends_at=NOW()+($2 * INTERVAL '1 second') WHERE id=$1",
          [round.id, config.countdownSeconds]
        );
      } else {
        await client.query(
          "UPDATE game_rounds SET status='drawing',started_at=NOW() WHERE id=$1",
          [round.id]
        );
        await drawNextBall(client, round.id);
      }
    } else if (round.status === "drawing") {
      const lastAt = round.last_ball_at
        ? new Date(round.last_ball_at).getTime()
        : new Date(round.started_at).getTime();
      if (now - lastAt >= config.ballIntervalMs) await drawNextBall(client, round.id);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Game engine tick failed:", error.message);
  } finally {
    client.release();
  }
}

async function drawNextBall(client, roundId) {
  const existing = await client.query(
    "SELECT number FROM drawn_balls WHERE round_id=$1",
    [roundId]
  );
  const used = new Set(existing.rows.map(r => Number(r.number)));
  const remaining = Array.from({ length: 75 }, (_, i) => i + 1)
    .filter(n => !used.has(n));

  if (!remaining.length) {
    await client.query(
      "UPDATE game_rounds SET status='completed',winners='[]'::jsonb,display_until=NOW()+($2 * INTERVAL '1 second'),completed_at=NOW() WHERE id=$1",
      [roundId, RESULT_SECONDS]
    );
    return;
  }

  const number = remaining[crypto.randomInt(remaining.length)];
  await client.query(
    "INSERT INTO drawn_balls(round_id,number,draw_order) VALUES($1,$2,$3)",
    [roundId, number, used.size + 1]
  );
  await client.query("UPDATE game_rounds SET last_ball_at=NOW() WHERE id=$1", [roundId]);

  // In manual mode, drawing continues until a player presses BINGO.
  if (used.size + 1 >= 75) {
    await client.query(
      "UPDATE game_rounds SET status='completed',winners='[]'::jsonb,display_until=NOW()+($2 * INTERVAL '1 second'),completed_at=NOW() WHERE id=$1",
      [roundId, RESULT_SECONDS]
    );
  }
}

async function claimBingo(telegramId, requestedTicketId, requestedMarkedNumbers) {
  const config = await getGameConfig();
  const ticketId = Number(requestedTicketId);
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) throw new Error("INVALID_CLAIM");
  if (!Array.isArray(requestedMarkedNumbers)) throw new Error("INVALID_CLAIM");
  const marked = new Set(requestedMarkedNumbers.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 75));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(782341)");
    const roundResult = await client.query(
      "SELECT * FROM game_rounds WHERE status='drawing' ORDER BY id DESC LIMIT 1 FOR UPDATE"
    );
    const round = roundResult.rows[0];
    if (!round) throw new Error("ROUND_CLOSED");

    const userResult = await client.query(
      "SELECT id,first_name FROM users WHERE telegram_id=$1 FOR UPDATE",
      [String(telegramId)]
    );
    const user = userResult.rows[0];
    if (!user) throw new Error("USER_NOT_FOUND");

    const ballsResult = await client.query(
      "SELECT number FROM drawn_balls WHERE round_id=$1 ORDER BY draw_order",
      [round.id]
    );
    const called = new Set(ballsResult.rows.map(row => Number(row.number)));
    const ticketResult = await client.query(
      "SELECT id,card_number,card FROM round_tickets WHERE id=$1 AND round_id=$2 AND user_id=$3 FOR UPDATE",
      [ticketId,round.id,user.id]
    );
    const ticket = ticketResult.rows[0];
    if (!ticket) throw new Error("TICKET_NOT_FOUND");

    const lastBall = called.size ? ballsResult.rows[ballsResult.rows.length - 1].number : null;
    const pattern = winningPattern(ticket.card,called,marked,lastBall);
    if (!pattern) throw new Error("NOT_WINNER");

    const soldResult = await client.query(
      "SELECT COUNT(*)::int AS n FROM round_tickets WHERE round_id=$1",
      [round.id]
    );
    const salesResult = await client.query("SELECT COALESCE(SUM(-w.amount_cents),0)::bigint AS total FROM round_tickets t JOIN wallet_transactions w ON w.reference='ticket-'||t.id WHERE t.round_id=$1",[round.id]);
    const poolCents = Number(salesResult.rows[0].total);
    const prizeCents = Math.floor(poolCents * 0.80);
    const houseCents = poolCents - prizeCents;

    await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[prizeCents,user.id]);
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'prize',$2,$3,$4) ON CONFLICT(reference) DO NOTHING",
      [user.id,prizeCents,`round-${round.id}-ticket-${ticket.id}`,`Prize for Cartela #${ticket.card_number}`]
    );
    const winners=[{
      name:user.first_name||"Player",
      cardNumber:Number(ticket.card_number),
      card:ticket.card,
      prizeCents,
      pattern
    }];
    await client.query(
      "UPDATE game_rounds SET status='completed',winners=$2::jsonb,prize_pool_cents=$3,house_cents=$4,display_until=NOW()+($5 * INTERVAL '1 second'),completed_at=NOW() WHERE id=$1",
      [round.id,JSON.stringify(winners),poolCents,houseCents,RESULT_SECONDS]
    );
    await client.query("COMMIT");
    return {ok:true,prizeCents,cardNumber:Number(ticket.card_number),pattern};
  } catch(error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function buyTickets(telegramId, requestedCardNumbers) {
  const config = await getGameConfig();
  if (!Array.isArray(requestedCardNumbers) ||
      requestedCardNumbers.length < 1 ||
      requestedCardNumbers.length > 2) {
    throw new Error("INVALID_CARD");
  }
  const numbers = requestedCardNumbers.map(Number);
  if (numbers.some(n => !Number.isInteger(n) || n < 1 || n > 600) ||
      new Set(numbers).size !== numbers.length) {
    throw new Error("INVALID_CARD");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const roundResult = await client.query(
      "SELECT * FROM game_rounds WHERE status='waiting' ORDER BY id DESC LIMIT 1 FOR UPDATE"
    );
    const round = roundResult.rows[0];
    if (!round || new Date(round.countdown_ends_at).getTime() <= Date.now()) {
      throw new Error("ROUND_CLOSED");
    }

    const userResult = await client.query(
      "SELECT * FROM users WHERE telegram_id=$1 FOR UPDATE",
      [String(telegramId)]
    );
    const user = userResult.rows[0];
    if (!user) throw new Error("USER_NOT_FOUND");

    const ownedResult = await client.query(
      "SELECT COUNT(*)::int AS n FROM round_tickets WHERE round_id=$1 AND user_id=$2",
      [round.id, user.id]
    );
    if (Number(ownedResult.rows[0].n) + numbers.length > config.maxTicketsPerUser) {
      throw new Error("MAX_TICKETS");
    }

    const occupied = await client.query(
      "SELECT card_number FROM round_tickets WHERE round_id=$1 AND card_number=ANY($2::int[])",
      [round.id, numbers]
    );
    if (occupied.rowCount) throw new Error("CARD_SOLD");

    const totalCost = numbers.length * config.ticketPriceCents;
    if (Number(user.wallet_cents) < totalCost) throw new Error("INSUFFICIENT_BALANCE");

    const tickets = [];
    for (const cardNumber of numbers) {
      const card = makeCard(String(round.id) + ":" + String(cardNumber));
      const inserted = await client.query(
        "INSERT INTO round_tickets(round_id,user_id,card_number,card) VALUES($1,$2,$3,$4::jsonb) RETURNING id,card_number,card",
        [round.id, user.id, cardNumber, JSON.stringify(card)]
      );
      const ticket = inserted.rows[0];
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'ticket_purchase',$2,$3,$4)",
        [user.id, -config.ticketPriceCents, `ticket-${ticket.id}`, `Cartela #${cardNumber}`]
      );
      tickets.push(ticket);
    }

    await client.query(
      "UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",
      [totalCost, user.id]
    );
    await client.query("COMMIT");
    return {
      tickets,
      balanceCents: Number(user.wallet_cents) - totalCost
    };
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") throw new Error("CARD_SOLD");
    throw error;
  } finally {
    client.release();
  }
}

async function cancelTicket(telegramId, requestedTicketId) {
  const config = await getGameConfig();
  const ticketId = Number(requestedTicketId);
  if (!Number.isSafeInteger(ticketId) || ticketId < 1) throw new Error("INVALID_TICKET");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const latest = await client.query(
      "SELECT id FROM game_rounds WHERE status='waiting' ORDER BY id DESC LIMIT 1 FOR UPDATE"
    );
    if (!latest.rows[0]) throw new Error("ROUND_CLOSED");
    const ticketResult = await client.query(
      "SELECT t.id,t.round_id,t.user_id,t.card_number,(SELECT -amount_cents FROM wallet_transactions WHERE reference='ticket-'||t.id) AS paid_cents FROM round_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=$1 AND t.round_id=$2 AND u.telegram_id=$3 FOR UPDATE OF t",
      [ticketId, latest.rows[0].id, String(telegramId)]
    );
    const ticket = ticketResult.rows[0];
    if (!ticket) throw new Error("TICKET_NOT_FOUND");
    const refundCents = Number(ticket.paid_cents || config.ticketPriceCents);
    const userResult = await client.query(
      "SELECT id,wallet_cents FROM users WHERE id=$1 FOR UPDATE",
      [ticket.user_id]
    );
    await client.query("DELETE FROM round_tickets WHERE id=$1", [ticket.id]);
    await client.query(
      "UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",
      [refundCents, ticket.user_id]
    );
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'ticket_refund',$2,$3,$4)",
      [ticket.user_id, refundCents, "ticket-refund-"+ticket.id, "Refund for cancelled Cartela #"+ticket.card_number]
    );
    await client.query("COMMIT");
    return {balanceCents:Number(userResult.rows[0].wallet_cents)+refundCents};
  } catch(error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function buyTicket(telegramId, requestedCardNumber = null) {
  const numbers = requestedCardNumber === null || requestedCardNumber === undefined
    ? [] : [requestedCardNumber];
  if (!numbers.length) {
    throw new Error("INVALID_CARD");
  }
  const result = await buyTickets(telegramId, numbers);
  return {
    ticket: result.tickets[0],
    balanceCents: result.balanceCents
  };
}

async function previewCard(telegramId, requestedCardNumber) {
  const number=Number(requestedCardNumber);
  if(!Number.isInteger(number)||number<1||number>600) throw new Error("INVALID_CARD");
  const q=await pool.query("SELECT id,countdown_ends_at FROM game_rounds WHERE status='waiting' ORDER BY id DESC LIMIT 1");
  const round=q.rows[0];
  if(!round||new Date(round.countdown_ends_at).getTime()<=Date.now()) throw new Error("ROUND_CLOSED");
  const sold=await pool.query("SELECT 1 FROM round_tickets WHERE round_id=$1 AND card_number=$2",[round.id,number]);
  if(sold.rowCount) throw new Error("CARD_SOLD");
  return {cardNumber:number,card:makeCard(String(round.id)+':'+String(number))};
}

async function getGameState(user) {
  const config = await getGameConfig();
  const [roundResult, walletResult] = await Promise.all([
    pool.query("SELECT * FROM game_rounds ORDER BY id DESC LIMIT 1"),
    pool.query("SELECT wallet_cents FROM users WHERE id=$1", [user.id])
  ]);
  const round = roundResult.rows[0] || null;
  if (!round) {
    return {
      round: null, tickets: [], balls: [],
      balanceCents: Number(walletResult.rows[0]?.wallet_cents || 0)
    };
  }

  const [tickets, balls, sold, soldCards, players, sales] = await Promise.all([
    pool.query(
      "SELECT id,card_number,card FROM round_tickets WHERE round_id=$1 AND user_id=$2 ORDER BY id",
      [round.id, user.id]
    ),
    pool.query(
      "SELECT number FROM drawn_balls WHERE round_id=$1 ORDER BY draw_order",
      [round.id]
    ),
    pool.query(
      "SELECT COUNT(*)::int AS n FROM round_tickets WHERE round_id=$1",
      [round.id]
    ),
    pool.query("SELECT card_number FROM round_tickets WHERE round_id=$1", [round.id]),
    pool.query("SELECT COUNT(DISTINCT user_id)::int AS n FROM round_tickets WHERE round_id=$1", [round.id]),
    pool.query("SELECT COALESCE(SUM(-w.amount_cents),0)::bigint AS total FROM round_tickets t JOIN wallet_transactions w ON w.reference='ticket-'||t.id WHERE t.round_id=$1",[round.id])
  ]);

  let countdown = null;
  if (round.status === "waiting") {
    countdown = Math.max(0, Math.ceil((new Date(round.countdown_ends_at).getTime() - Date.now()) / 1000));
  } else if (round.status === "completed" && round.display_until) {
    countdown = Math.max(0, Math.ceil((new Date(round.display_until).getTime() - Date.now()) / 1000));
  }

  let drawCountdown = null;
  if (round.status === "drawing") {
    const base = round.last_ball_at || round.started_at;
    drawCountdown = Math.max(0, Math.ceil(
      (new Date(base).getTime() + config.ballIntervalMs - Date.now()) / 1000
    ));
  }

  const called = balls.rows.map(r => Number(r.number));
  const soldCount = Number(sold.rows[0].n);
  // DERASH is the players' 80% share of all Cartela sales.
  // Keep the same calculation during the round and after it completes.
  const derashCents = Math.floor(Number(sales.rows[0].total) * 0.80);

  return {
    round: {
      id: Number(round.id),
      status: round.status,
      countdown,
      drawCountdown,
      sold: soldCount,
      players: Number(players.rows[0].n),
      soldCardNumbers: soldCards.rows.map(r => Number(r.card_number)),
      winners: round.winners || [],
      prizePoolCents: derashCents,
      houseCents: Number(round.house_cents || 0)
    },
    tickets: tickets.rows.map(t => ({
      id: Number(t.id),
      cardNumber: Number(t.card_number),
      card: t.card
    })),
    balls: called,
    latestBall: called.length ? called[called.length - 1] : null,
    balanceCents: Number(walletResult.rows[0]?.wallet_cents || 0)
  };
}

module.exports = {
  gameTick, buyTicket, buyTickets, cancelTicket, previewCard, getGameState, claimBingo,
  TICKET_PRICE_CENTS, COUNTDOWN_SECONDS,
  BALL_INTERVAL_MS, RESULT_SECONDS, MAX_TICKETS_PER_USER, getGameConfig
};
