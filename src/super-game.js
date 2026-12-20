const { pool } = require("./db");
const crypto = require("crypto");

const PRICE_CENTS = 5000;
const MAX_PER_PLAYER = 2;
const INTERVAL_MS = Math.max(1000, Number(process.env.SUPER_BALL_INTERVAL_MS || 6000));
const ROUND_LOCK_ID = 782342;

function makeCard(seed) {
  let state = 21621;
  for (const ch of String(seed)) state = (state * 31 + ch.charCodeAt(0)) >>> 0;
  const pick = (min, max, count) => {
    const values = Array.from({length:max-min+1}, (_,i) => i + min);
    for (let i=values.length-1; i>0; i--) {
      state = (state * 1664525 + 1013904223) >>> 0;
      const j = state % (i+1);
      [values[i],values[j]] = [values[j],values[i]];
    }
    return values.slice(0,count).sort((a,b)=>a-b);
  };
  const cols = [pick(1,15,5),pick(16,30,5),pick(31,45,5),pick(46,60,5),pick(61,75,5)];
  const card = Array.from({length:5},(_,r)=>Array.from({length:5},(_,c)=>cols[c][r]));
  card[2][2] = 0;
  return card;
}

// Schedules the next Saturday or Sunday at 11:30 Africa/Addis_Ababa (08:30 UTC).
function nextWeekendSlot(from = new Date()) {
  for (let offset=0; offset<=7; offset++) {
    const candidate = new Date(from);
    candidate.setUTCDate(candidate.getUTCDate()+offset);
    candidate.setUTCHours(8,30,0,0);
    if ((candidate.getUTCDay()===6 || candidate.getUTCDay()===0) && candidate>from) return candidate;
  }
  throw new Error("Could not calculate the next Super Bingo schedule.");
}

async function ensureRound(client = pool) {
  const q = await client.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1");
  const latest = q.rows[0];
  if (!latest || latest.status === "completed") {
    const at = nextWeekendSlot();
    const carryover = Number(latest?.carryover_cents || 0);
    const inserted = await client.query(
      "INSERT INTO super_game_rounds(status,scheduled_for,prize_pool_cents,carryover_cents) VALUES('scheduled',$1,$2,$2) RETURNING *",
      [at, carryover]
    );
    return inserted.rows[0];
  }
  return latest;
}

function isPurchaseOpen(round, now = new Date()) {
  if (!round) return false;
  const current = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (round.status === "scheduled") return new Date(round.scheduled_for).getTime() > current;
  if (round.status === "waiting") return Boolean(round.countdown_ends_at) && new Date(round.countdown_ends_at).getTime() > current;
  return false;
}

function calculateNoWinnerSettlement(grossCents, existingCarryoverCents = 0) {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 ||
      !Number.isSafeInteger(existingCarryoverCents) || existingCarryoverCents < 0) {
    throw new Error("INVALID_SETTLEMENT");
  }
  const houseShareCents = Math.floor(grossCents * 20 / 100);
  return {
    grossCents,
    houseShareCents,
    carryoverCents: existingCarryoverCents + grossCents - houseShareCents
  };
}

function calculateSettlement(grossCents, winnerCount, carryoverCents = 0) {
  if (!Number.isSafeInteger(grossCents) || grossCents < 0 ||
      !Number.isSafeInteger(winnerCount) || winnerCount < 1 ||
      !Number.isSafeInteger(carryoverCents) || carryoverCents < 0) {
    throw new Error("INVALID_SETTLEMENT");
  }
  const houseShareCents = Math.floor(grossCents * 20 / 100);
  const winnerPoolCents = grossCents - houseShareCents + carryoverCents;
  const each = Math.floor(winnerPoolCents / winnerCount);
  let remainder = winnerPoolCents - each * winnerCount;
  const prizeSharesCents = Array.from({length:winnerCount}, () => {
    const share = each + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    return share;
  });
  return {grossCents,houseShareCents,winnerPoolCents,prizeSharesCents,carryoverCents:0};
}

function isFullZigWinner(card, called, latestBall) {
  if (!Array.isArray(card) || card.length!==5 || !latestBall) return false;
  const numbers = card.flat().filter(n => Number.isInteger(n) && n!==0);
  return numbers.length===24 && numbers.includes(latestBall) && numbers.every(n=>called.has(n));
}

async function settleWinners(client, roundId, latestBall) {
  const calledRows = await client.query(
    "SELECT number FROM super_drawn_balls WHERE round_id=$1 ORDER BY draw_order",
    [roundId]
  );
  const called = new Set(calledRows.rows.map(row=>Number(row.number)));
  const tickets = await client.query(
    "SELECT t.id,t.card_number,t.card,t.user_id,u.telegram_id,u.first_name FROM super_round_tickets t JOIN users u ON u.id=t.user_id WHERE t.round_id=$1 ORDER BY t.id",
    [roundId]
  );
  const winners = tickets.rows.filter(t=>isFullZigWinner(t.card,called,latestBall));
  if (!winners.length) return false;

  const roundData = (await client.query("SELECT prize_pool_cents,carryover_cents FROM super_game_rounds WHERE id=$1 FOR UPDATE",[roundId])).rows[0];
  const carryover = Number(roundData.carryover_cents || 0);
  const gross = Number(roundData.prize_pool_cents) - carryover;
  const settlement = calculateSettlement(gross,winners.length,carryover);
  const houseShare = settlement.houseShareCents;
  const walletWinners = [];
  for (let index=0; index<winners.length; index++) {
    const ticket = winners[index];
    const prize = settlement.prizeSharesCents[index];
    await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[prize,ticket.user_id]);
    await client.query(
      "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_prize',$2,$3,$4)",
      [ticket.user_id,prize,"super-prize-round-"+roundId+"-ticket-"+ticket.id,"Super Bingo Full Zig prize · Round #"+roundId]
    );
    walletWinners.push({
      userId:Number(ticket.user_id),
      telegramId:String(ticket.telegram_id),
      name:ticket.first_name || "Player",
      ticketId:Number(ticket.id),
      cardNumber:Number(ticket.card_number),
      prizeCents:prize,
      pattern:"Full Zig"
    });
  }

  await client.query(
    "INSERT INTO super_house_transactions(round_id,amount_cents,reference,note) VALUES($1,$2,$3,$4)",
    [roundId,houseShare,"super-house-round-"+roundId,"20% House share · Super Bingo Round #"+roundId]
  );
  await client.query(
    "UPDATE super_house_wallet SET balance_cents=balance_cents+$1,updated_at=NOW() WHERE id=1",
    [houseShare]
  );
  await client.query(
    "UPDATE super_game_rounds SET status='completed',winners=$2::jsonb,prize_pool_cents=$3,house_cents=$4,carryover_cents=0,completed_at=NOW() WHERE id=$1",
    [roundId,JSON.stringify(walletWinners),gross+carryover,houseShare]
  );
  return true;
}

async function settleNoWinner(client, roundId) {
  const round = (await client.query(
    "SELECT prize_pool_cents,carryover_cents FROM super_game_rounds WHERE id=$1 FOR UPDATE",
    [roundId]
  )).rows[0];
  const carryover = Number(round.carryover_cents || 0);
  const newSales = Number(round.prize_pool_cents || 0) - carryover;
  const settlement = calculateNoWinnerSettlement(newSales,carryover);
  if (settlement.houseShareCents > 0) {
    await client.query(
      "INSERT INTO super_house_transactions(round_id,amount_cents,reference,note) VALUES($1,$2,$3,$4)",
      [roundId,settlement.houseShareCents,"super-house-round-"+roundId,"20% House share · Super Bingo Round #"+roundId+" (no winner)"]
    );
    await client.query(
      "UPDATE super_house_wallet SET balance_cents=balance_cents+$1,updated_at=NOW() WHERE id=1",
      [settlement.houseShareCents]
    );
  }
  await client.query(
    "UPDATE super_game_rounds SET status='completed',winners='[]'::jsonb,house_cents=$2,carryover_cents=$3,completed_at=NOW() WHERE id=$1",
    [roundId,settlement.houseShareCents,settlement.carryoverCents]
  );
  return settlement;
}

async function draw(client, roundId) {
  const q = await client.query("SELECT number FROM super_drawn_balls WHERE round_id=$1",[roundId]);
  const used = new Set(q.rows.map(row=>Number(row.number)));
  const remaining = Array.from({length:75},(_,i)=>i+1).filter(n=>!used.has(n));
  if (!remaining.length) {
    await client.query("UPDATE super_game_rounds SET status='completed',completed_at=NOW() WHERE id=$1",[roundId]);
    return;
  }
  const number = remaining[crypto.randomInt(remaining.length)];
  await client.query(
    "INSERT INTO super_drawn_balls(round_id,number,draw_order) VALUES($1,$2,$3)",
    [roundId,number,used.size+1]
  );
  await client.query("UPDATE super_game_rounds SET last_ball_at=NOW() WHERE id=$1",[roundId]);
  const hasWinner = await settleWinners(client,roundId,number);
  if (!hasWinner && used.size + 1 >= 75) await settleNoWinner(client,roundId);
}

async function tick() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)",[ROUND_LOCK_ID]);
    let round = (await client.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE")).rows[0];
    if (!round || round.status==="completed") round = await ensureRound(client);
    const now = Date.now();

    if (round.status==="scheduled" && new Date(round.scheduled_for).getTime()<=now) {
      await client.query(
        "UPDATE super_game_rounds SET status='waiting',countdown_ends_at=NOW()+INTERVAL '30 seconds' WHERE id=$1",
        [round.id]
      );
    } else if (round.status==="waiting" && new Date(round.countdown_ends_at).getTime()<=now) {
      const count = await client.query("SELECT COUNT(*)::int AS n FROM super_round_tickets WHERE round_id=$1",[round.id]);
      if (!Number(count.rows[0].n)) {
        await client.query(
          "UPDATE super_game_rounds SET status='scheduled',scheduled_for=$2,countdown_ends_at=NULL WHERE id=$1",
          [round.id,nextWeekendSlot()]
        );
      } else {
        await client.query("UPDATE super_game_rounds SET status='drawing',started_at=NOW() WHERE id=$1",[round.id]);
        await draw(client,round.id);
      }
    } else if (round.status==="drawing") {
      const last = round.last_ball_at ? new Date(round.last_ball_at).getTime() : new Date(round.started_at).getTime();
      if (now-last>=INTERVAL_MS) await draw(client,round.id);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Super Bingo tick:",error.message);
  } finally {
    client.release();
  }
}

async function state(user) {
  const round = (await pool.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1")).rows[0] || await ensureRound();
  const [tickets,balls,sold,soldCards,wallet] = await Promise.all([
    pool.query("SELECT id,card_number,card FROM super_round_tickets WHERE round_id=$1 AND user_id=$2 ORDER BY id",[round.id,user.id]),
    pool.query("SELECT number FROM super_drawn_balls WHERE round_id=$1 ORDER BY draw_order",[round.id]),
    pool.query("SELECT COUNT(*)::int AS n FROM super_round_tickets WHERE round_id=$1",[round.id]),
    pool.query("SELECT card_number FROM super_round_tickets WHERE round_id=$1",[round.id]),
    pool.query("SELECT wallet_cents FROM users WHERE id=$1",[user.id])
  ]);
  return {
    round:{
      id:Number(round.id),
      status:round.status,
      scheduledFor:round.scheduled_for,
      countdown:round.countdown_ends_at ? Math.max(0,Math.ceil((new Date(round.countdown_ends_at)-Date.now())/1000)) : null,
      sold:Number(sold.rows[0].n),
      soldCardNumbers:soldCards.rows.map(row=>Number(row.card_number)),
      prizePoolCents:Number(round.prize_pool_cents),
      houseCents:Number(round.house_cents),
      winners:round.winners || []
    },
    tickets:tickets.rows.map(t=>({id:Number(t.id),cardNumber:Number(t.card_number),card:t.card})),
    balls:balls.rows.map(row=>Number(row.number)),
    balanceCents:Number(wallet.rows[0]?.wallet_cents||0)
  };
}

async function buy(telegramId, cardNumbers) {
  if (!Array.isArray(cardNumbers)||cardNumbers.length<1||cardNumbers.length>MAX_PER_PLAYER) throw new Error("INVALID_CARD");
  const numbers = cardNumbers.map(Number);
  if (numbers.some(n=>!Number.isInteger(n)||n<1||n>1250)||new Set(numbers).size!==numbers.length) throw new Error("INVALID_CARD");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)",[ROUND_LOCK_ID]);
    const round = (await client.query(
      "SELECT * FROM super_game_rounds WHERE status IN ('scheduled','waiting') ORDER BY id DESC LIMIT 1 FOR UPDATE"
    )).rows[0];
    if (!isPurchaseOpen(round)) throw new Error("ROUND_CLOSED");
    const user = (await client.query("SELECT * FROM users WHERE telegram_id=$1 FOR UPDATE",[String(telegramId)])).rows[0];
    if (!user) throw new Error("USER_NOT_FOUND");
    const own = await client.query(
      "SELECT COUNT(*)::int AS n FROM super_round_tickets WHERE round_id=$1 AND user_id=$2",
      [round.id,user.id]
    );
    if (Number(own.rows[0].n)+numbers.length>MAX_PER_PLAYER) throw new Error("MAX_TICKETS");
    const occupied = await client.query(
      "SELECT card_number FROM super_round_tickets WHERE round_id=$1 AND card_number=ANY($2::int[])",
      [round.id,numbers]
    );
    if (occupied.rowCount) throw new Error("CARD_SOLD");
    const cost = numbers.length*PRICE_CENTS;
    if (Number(user.wallet_cents)<cost) throw new Error("INSUFFICIENT_BALANCE");

    const tickets = [];
    for (const number of numbers) {
      const card = makeCard(round.id+":"+number);
      const ticket = (await client.query(
        "INSERT INTO super_round_tickets(round_id,user_id,card_number,card) VALUES($1,$2,$3,$4::jsonb) RETURNING id,card_number,card",
        [round.id,user.id,number,JSON.stringify(card)]
      )).rows[0];
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_ticket_purchase',$2,$3,$4)",
        [user.id,-PRICE_CENTS,"super-ticket-"+ticket.id,"Super Bingo Cartela #"+number+" · Round #"+round.id]
      );
      tickets.push(ticket);
    }
    await client.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",[cost,user.id]);
    await client.query(
      "UPDATE super_game_rounds SET prize_pool_cents=prize_pool_cents+$1 WHERE id=$2",
      [cost,round.id]
    );
    await client.query("COMMIT");
    return {tickets,balanceCents:Number(user.wallet_cents)-cost};
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code==="23505") throw new Error("CARD_SOLD");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {tick,state,buy,PRICE_CENTS,nextWeekendSlot,isFullZigWinner,isPurchaseOpen,calculateSettlement,calculateNoWinnerSettlement};
