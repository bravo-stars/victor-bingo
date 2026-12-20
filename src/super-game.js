const { pool } = require("./db");
const crypto = require("crypto");
const PRICE_CENTS = 5000;
const MAX_PER_PLAYER = 2;
const INTERVAL_MS = Math.max(1000, Number(process.env.SUPER_BALL_INTERVAL_MS || 6000));
function makeCard(seed) {
  let state=21621; for(const ch of String(seed)) state=(state*31+ch.charCodeAt(0))>>>0;
  const pick=(min,max,count)=>{const a=Array.from({length:max-min+1},(_,i)=>i+min);for(let i=a.length-1;i>0;i--){state=(state*1664525+1013904223)>>>0;const j=state%(i+1);[a[i],a[j]]=[a[j],a[i]];}return a.slice(0,count).sort((x,y)=>x-y);};
  const cols=[pick(1,15,5),pick(16,30,5),pick(31,45,5),pick(46,60,5),pick(61,75,5)];
  const card=Array.from({length:5},(_,r)=>Array.from({length:5},(_,c)=>cols[c][r]));card[2][2]=0;return card;
}
function nextWeekendSlot(from=new Date()) {
  const d=new Date(from); d.setUTCHours(8,30,0,0); // 11:30 Ethiopia (UTC+3)
  const day=d.getUTCDay();
  let add=day===6?0:day===0?0:6-day;
  if(add===0 && d<=from && day===6) add=1;
  if(day===0) { d.setUTCDate(d.getUTCDate()+6); }
  else d.setUTCDate(d.getUTCDate()+add);
  if(d<=from) d.setUTCDate(d.getUTCDate()+7);
  return d;
}
async function ensureRound(client=pool) {
  const q=await client.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1");
  let r=q.rows[0];
  if(!r || (r.status==="completed" && r.scheduled_for < new Date(Date.now()-86400000))) {
    const at=nextWeekendSlot();
    const ins=await client.query("INSERT INTO super_game_rounds(status,scheduled_for) VALUES('scheduled',$1) RETURNING *",[at]);
    r=ins.rows[0];
  }
  return r;
}
async function tick() {
  const c=await pool.connect();
  try {
    await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(782342)");
    let r=(await c.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE")).rows[0];
    if(!r) r=await ensureRound(c);
    const now=Date.now();
    if(r.status==="scheduled" && new Date(r.scheduled_for).getTime()<=now) {
      await c.query("UPDATE super_game_rounds SET status='waiting',countdown_ends_at=NOW()+INTERVAL '30 seconds' WHERE id=$1",[r.id]);
    } else if(r.status==="waiting" && new Date(r.countdown_ends_at).getTime()<=now) {
      const n=await c.query("SELECT COUNT(*)::int n FROM super_round_tickets WHERE round_id=$1",[r.id]);
      if(!Number(n.rows[0].n)) await c.query("UPDATE super_game_rounds SET status='scheduled',scheduled_for=$2,countdown_ends_at=NULL WHERE id=$1",[r.id,nextWeekendSlot()]);
      else {await c.query("UPDATE super_game_rounds SET status='drawing',started_at=NOW() WHERE id=$1",[r.id]);await draw(c,r.id);}
    } else if(r.status==="drawing") {
      const last=r.last_ball_at?new Date(r.last_ball_at).getTime():new Date(r.started_at).getTime();
      if(now-last>=INTERVAL_MS) await draw(c,r.id);
    }
    await c.query("COMMIT");
  } catch(e) {await c.query("ROLLBACK");console.error("Super Bingo tick:",e.message);}
  finally {c.release();}
}
async function draw(c,id) {
  const q=await c.query("SELECT number FROM super_drawn_balls WHERE round_id=$1",[id]);
  const used=new Set(q.rows.map(x=>Number(x.number)));
  const rest=Array.from({length:75},(_,i)=>i+1).filter(n=>!used.has(n));
  if(!rest.length){await c.query("UPDATE super_game_rounds SET status='completed',completed_at=NOW() WHERE id=$1",[id]);return;}
  const n=rest[crypto.randomInt(rest.length)];
  await c.query("INSERT INTO super_drawn_balls(round_id,number,draw_order) VALUES($1,$2,$3)",[id,n,used.size+1]);
  await c.query("UPDATE super_game_rounds SET last_ball_at=NOW() WHERE id=$1",[id]);
}
async function state(user) {
  const r=(await pool.query("SELECT * FROM super_game_rounds ORDER BY id DESC LIMIT 1")).rows[0] || await ensureRound();
  const [tickets,balls,sold,soldCards,wallet]=await Promise.all([
    pool.query("SELECT id,card_number,card FROM super_round_tickets WHERE round_id=$1 AND user_id=$2 ORDER BY id",[r.id,user.id]),
    pool.query("SELECT number FROM super_drawn_balls WHERE round_id=$1 ORDER BY draw_order",[r.id]),
    pool.query("SELECT COUNT(*)::int n FROM super_round_tickets WHERE round_id=$1",[r.id]),
    pool.query("SELECT wallet_cents FROM users WHERE id=$1",[user.id])
  ]);
  return {round:{id:Number(r.id),status:r.status,scheduledFor:r.scheduled_for,countdown:r.countdown_ends_at?Math.max(0,Math.ceil((new Date(r.countdown_ends_at)-Date.now())/1000)):null,sold:Number(sold.rows[0].n),soldCardNumbers:soldCards.rows.map(x=>Number(x.card_number)),prizePoolCents:Number(r.prize_pool_cents),houseCents:Number(r.house_cents)},tickets:tickets.rows.map(t=>({id:Number(t.id),cardNumber:Number(t.card_number),card:t.card})),balls:balls.rows.map(x=>Number(x.number)),balanceCents:Number(wallet.rows[0]?.wallet_cents||0)};
}
async function buy(telegramId, cardNumbers) {
  if(!Array.isArray(cardNumbers)||cardNumbers.length<1||cardNumbers.length>MAX_PER_PLAYER) throw new Error("INVALID_CARD");
  const nums=cardNumbers.map(Number);
  if(nums.some(n=>!Number.isInteger(n)||n<1||n>1250)||new Set(nums).size!==nums.length) throw new Error("INVALID_CARD");
  const c=await pool.connect();
  try {await c.query("BEGIN");await c.query("SELECT pg_advisory_xact_lock(782342)");
    const r=(await c.query("SELECT * FROM super_game_rounds WHERE status IN ('scheduled','waiting') ORDER BY id DESC LIMIT 1 FOR UPDATE")).rows[0];
    if(!r||r.status!=="waiting"||new Date(r.countdown_ends_at)<=new Date()) throw new Error("ROUND_CLOSED");
    const u=(await c.query("SELECT * FROM users WHERE telegram_id=$1 FOR UPDATE",[String(telegramId)])).rows[0];if(!u)throw new Error("USER_NOT_FOUND");
    const own=await c.query("SELECT COUNT(*)::int n FROM super_round_tickets WHERE round_id=$1 AND user_id=$2",[r.id,u.id]);
    if(Number(own.rows[0].n)+nums.length>2)throw new Error("MAX_TICKETS");
    const occupied=await c.query("SELECT card_number FROM super_round_tickets WHERE round_id=$1 AND card_number=ANY($2::int[])",[r.id,nums]);if(occupied.rowCount)throw new Error("CARD_SOLD");
    const cost=nums.length*PRICE_CENTS;if(Number(u.wallet_cents)<cost)throw new Error("INSUFFICIENT_BALANCE");
    const tickets=[];
    for(const n of nums){const card=makeCard(r.id+":"+n);const t=(await c.query("INSERT INTO super_round_tickets(round_id,user_id,card_number,card) VALUES($1,$2,$3,$4::jsonb) RETURNING id,card_number,card",[r.id,u.id,n,JSON.stringify(card)])).rows[0];
      await c.query("INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'super_ticket_purchase',$2,$3,$4)",[u.id,-PRICE_CENTS,"super-ticket-"+t.id,"Super Bingo Cartela #"+n]);tickets.push(t);}
    await c.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",[cost,u.id]);await c.query("COMMIT");return {tickets,balanceCents:Number(u.wallet_cents)-cost};
  } catch(e){await c.query("ROLLBACK");if(e.code==="23505")throw new Error("CARD_SOLD");throw e;}finally{c.release();}
}
module.exports={tick,state,buy,PRICE_CENTS};
