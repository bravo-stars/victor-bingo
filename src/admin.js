const express = require("express");
const { pool } = require("./db");
const { verifyTelegramInitData } = require("./auth");
const { TICKET_PRICE_CENTS, COUNTDOWN_SECONDS, BALL_INTERVAL_MS, MAX_TICKETS_PER_USER, getGameConfig } = require("./game");
const router = express.Router();
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_ID || "").trim();
let adminWindowStartedAt = 0;
let adminWindowCount = 0;
router.use((req,res,next) => {
  const tg = verifyTelegramInitData(req.get("X-Telegram-Init-Data") || "");
  if (!tg?.id || !ADMIN_ID || String(tg.id) !== ADMIN_ID) {
    return res.status(403).json({error:"Admin access denied. Open this page from the authorized Victor Bingo admin Telegram account."});
  }
  const now = Date.now();
  if (now - adminWindowStartedAt >= 60000) {
    adminWindowStartedAt = now;
    adminWindowCount = 0;
  }
  adminWindowCount += 1;
  if (adminWindowCount > 300) {
    res.set("Retry-After", "60");
    return res.status(429).json({error:"Too many admin requests. Wait one minute and try again."});
  }
  req.adminTelegramId = String(tg.id);
  return next();
});
router.get("/overview", async (req,res) => {
  try {
    const [users,active,wallets,pending,sales,house,superHouse,winners,round,chart] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS total FROM users"),
      pool.query("SELECT COUNT(DISTINCT user_id)::int AS total FROM round_tickets WHERE created_at > NOW() - INTERVAL '24 hours'"),
      pool.query("SELECT COALESCE(SUM(wallet_cents),0)::bigint AS total FROM users"),
      pool.query("SELECT COUNT(*)::int AS total FROM payment_requests WHERE status='pending'"),
      pool.query("SELECT COALESCE(SUM(-amount_cents),0)::bigint AS total FROM wallet_transactions WHERE type='ticket_purchase'"),
      pool.query("SELECT COALESCE(SUM(house_cents),0)::bigint AS total FROM game_rounds"),
      pool.query("SELECT COALESCE(balance_cents,0)::bigint AS total FROM super_bingo_house_wallet WHERE id=1"),
      pool.query("SELECT COALESCE(SUM(jsonb_array_length(winners)),0)::int AS total FROM game_rounds"),
      pool.query("SELECT id,status,prize_pool_cents,house_cents,(SELECT COUNT(*) FROM round_tickets t WHERE t.round_id=r.id)::int AS sold FROM game_rounds r ORDER BY id DESC LIMIT 1"),
      pool.query("SELECT to_char(day,'Dy') AS day, COALESCE(SUM(-amount_cents),0)::bigint AS total FROM generate_series(date_trunc('day',NOW()) - INTERVAL '6 days',date_trunc('day',NOW()),INTERVAL '1 day') AS days(day) LEFT JOIN wallet_transactions w ON date_trunc('day',w.created_at)=days.day AND w.type='ticket_purchase' GROUP BY days.day ORDER BY days.day")
    ]);
    res.json({totalUsers:users.rows[0].total,activePlayers:active.rows[0].total,walletTotalCents:Number(wallets.rows[0].total),pendingRequests:pending.rows[0].total,ticketSalesCents:Number(sales.rows[0].total),houseRevenueCents:Number(house.rows[0].total),superBingoHouseWalletCents:Number(superHouse.rows[0]?.total||0),totalWinners:winners.rows[0].total,currentRound:round.rows[0]||null,weeklySales:chart.rows.map(x=>({day:x.day,amountCents:Number(x.total)}))});
  } catch(error) { console.error("Admin overview failed:",error); res.status(500).json({error:"Could not load dashboard overview."}); }
});
router.get("/payments",async(req,res)=>{
  try { const status=["pending","approved","rejected"].includes(req.query.status)?req.query.status:"pending";
    const result=await pool.query("SELECT p.id,p.kind,p.method,p.amount_cents,p.sender_reference,p.payout_account,p.proof_file_id,p.status,p.created_at,u.telegram_id,u.first_name,u.username,u.phone_number FROM payment_requests p JOIN users u ON u.id=p.user_id WHERE p.status=$1 ORDER BY p.id DESC LIMIT 100",[status]);
    res.json({payments:result.rows});
  } catch(error){res.status(500).json({error:"Could not load payment requests."});}
});

router.get("/payments/:id/proof",async(req,res)=>{
  try{
    const id=Number(req.params.id);
    if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid request ID."});
    const found=await pool.query("SELECT proof_file_id FROM payment_requests WHERE id=$1",[id]);
    const fileId=found.rows[0]?.proof_file_id;
    if(!fileId)return res.status(404).json({error:"No payment screenshot is attached to this request."});
    const token=process.env.BOT_TOKEN;
    if(!token)return res.status(503).json({error:"Bot file service is not configured."});
    const metaResponse=await fetch("https://api.telegram.org/bot"+token+"/getFile?file_id="+encodeURIComponent(fileId));
    const meta=await metaResponse.json();
    if(!metaResponse.ok||!meta.ok||!meta.result?.file_path)throw new Error("Telegram could not retrieve this screenshot.");
    const imageResponse=await fetch("https://api.telegram.org/file/bot"+token+"/"+meta.result.file_path);
    if(!imageResponse.ok)throw new Error("Could not download the payment screenshot.");
    res.set("Content-Type",imageResponse.headers.get("content-type")||"image/jpeg");
    res.set("Cache-Control","private, no-store");
    res.send(Buffer.from(await imageResponse.arrayBuffer()));
  }catch(error){console.error("Admin payment proof failed:",error);res.status(502).json({error:error.message||"Could not load screenshot."});}
});

router.post("/payments/:id/review",async(req,res)=>{
  const id=Number(req.params.id),action=req.body?.action;
  if(!Number.isSafeInteger(id)||id<1||!["approve","reject"].includes(action))return res.status(400).json({error:"Invalid payment review request."});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const found=await client.query("SELECT p.*,u.telegram_id,u.first_name FROM payment_requests p JOIN users u ON u.id=p.user_id WHERE p.id=$1 FOR UPDATE",[id]),p=found.rows[0];
    if(!p||p.status!=="pending")throw new Error("This request was already reviewed or does not exist.");
    if(action==="approve"&&p.kind==="deposit"){
      await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[p.amount_cents,p.user_id]);
      await client.query("INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'deposit',$2,$3,$4)",[p.user_id,p.amount_cents,"deposit-request-"+p.id,"Approved "+p.method+" deposit"]);
    }
    if(action==="reject"&&p.kind==="withdrawal"){
      await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[p.amount_cents,p.user_id]);
      await client.query("INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'withdrawal_refund',$2,$3,$4)",[p.user_id,p.amount_cents,"withdrawal-refund-"+p.id,"Rejected withdrawal returned to Wallet"]);
    }
    await client.query("UPDATE payment_requests SET status=$2,admin_telegram_id=$3,reviewed_at=NOW() WHERE id=$1",[id,action==="approve"?"approved":"rejected",req.adminTelegramId]);
    await client.query("COMMIT");
    if(p.admin_telegram_chat_id && p.admin_telegram_message_id && process.env.BOT_TOKEN){
      const finalLabel=action==="approve"?"✅ APPROVED ON DASHBOARD":"❌ REJECTED ON DASHBOARD";
      const originalText="💸 WITHDRAWAL REQUEST #"+p.id+
        "\nPlayer Telegram ID: "+p.telegram_id+
        "\nAmount: "+(Number(p.amount_cents)/100).toFixed(2)+" ETB"+
        "\nMethod: "+p.method+
        (p.payout_account?"\nReceiving account: "+p.payout_account:"")+
        "\n\n"+finalLabel;
      try{
        const edited=await fetch("https://api.telegram.org/bot"+process.env.BOT_TOKEN+"/editMessageText",{
          method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({chat_id:p.admin_telegram_chat_id,message_id:Number(p.admin_telegram_message_id),text:originalText,reply_markup:{inline_keyboard:[]}})
        });
        if(!edited.ok) console.error("Could not sync Telegram withdrawal message:",await edited.text());
      }catch(syncError){console.error("Telegram withdrawal sync failed:",syncError.message);}
    }
    const amount=(Number(p.amount_cents)/100).toFixed(2);
    const playerMessage=action==="approve"
      ? (p.kind==="deposit" ? "✅ DEPOSIT APPROVED!\\nYour Victor Bingo Wallet has been credited with "+amount+" ETB.\\nRequest: #"+p.id : "✅ WITHDRAWAL APPROVED.\\nYour withdrawal request #"+p.id+" for "+amount+" ETB has been approved. The admin will send the payout.")
      : (p.kind==="deposit" ? "❌ DEPOSIT REJECTED.\\nYour deposit request #"+p.id+" for "+amount+" ETB was not approved. Please contact Victor Bingo admin." : "❌ WITHDRAWAL REJECTED.\\n"+amount+" ETB has been returned to your Victor Bingo Wallet.\\nRequest: #"+p.id);
    try {
      if(process.env.BOT_TOKEN) {
        const notice=await fetch("https://api.telegram.org/bot"+process.env.BOT_TOKEN+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:String(p.telegram_id),text:playerMessage})});
        if(!notice.ok) console.error("Player payment notification failed:",await notice.text());
        const paymentLabel = String(p.kind||"payment").toUpperCase();
        const adminStatus = (action==="approve" ? "✅ " + paymentLabel + " APPROVED ON DASHBOARD" : "❌ " + paymentLabel + " REJECTED ON DASHBOARD") +
          "\nRequest: #" + p.id +
          "\nPlayer: " + (p.first_name||"Player") +
          "\nPlayer Telegram ID: " + p.telegram_id +
          "\nAmount: " + amount + " ETB" +
          "\nMethod: " + p.method +
          (p.payout_account ? "\nReceiving account: " + p.payout_account : "") +
          "\nStatus is now synchronized with Victor Bingo.";
        const adminNotice=await fetch("https://api.telegram.org/bot"+process.env.BOT_TOKEN+"/sendMessage",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({chat_id:ADMIN_ID,text:adminStatus})
        });
        if(!adminNotice.ok) console.error("Admin dashboard review notification failed:",await adminNotice.text());
      }
    } catch(notifyError) { console.error("Payment review Telegram notification failed:",notifyError.message); }
    res.json({ok:true,id,status:action==="approve"?"approved":"rejected"});
  }catch(error){await client.query("ROLLBACK");res.status(400).json({error:error.message||"Could not review payment."});}
  finally{client.release();}
});
router.get("/players",async(req,res)=>{
  try{const q=String(req.query.q||"").trim().slice(0,80);
    const result=await pool.query("SELECT u.id,u.telegram_id,u.first_name,u.username,u.phone_number,u.wallet_cents,u.created_at,COUNT(t.id)::int AS tickets FROM users u LEFT JOIN round_tickets t ON t.user_id=u.id WHERE ($1='' OR u.telegram_id ILIKE $1 OR COALESCE(u.username,'') ILIKE $1 OR u.first_name ILIKE $1) GROUP BY u.id ORDER BY u.id DESC LIMIT 100",[q?"%"+q+"%":""]);
    res.json({players:result.rows});
  }catch(error){res.status(500).json({error:"Could not load players."});}
});
router.post("/players/:id/adjust",async(req,res)=>{
  const userId=Number(req.params.id);
  const amount=Number(req.body?.amountEtb);
  const cents=Math.round(amount*100);
  if(!Number.isSafeInteger(userId)||userId<1||!Number.isSafeInteger(cents)||cents===0||Math.abs(cents)>100000000)return res.status(400).json({error:"Enter a valid adjustment amount between -1,000,000 and +1,000,000 ETB."});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const found=await client.query("SELECT id,wallet_cents,first_name,telegram_id FROM users WHERE id=$1 FOR UPDATE",[userId]);
    const player=found.rows[0];
    if(!player)throw new Error("Player not found.");
    if(Number(player.wallet_cents)+cents<0)throw new Error("Adjustment rejected: Wallet cannot become negative.");
    await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[cents,userId]);
    await client.query("INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'admin_adjustment',$2,$3,$4)",[userId,cents,"dashboard-adjust-"+Date.now()+"-"+req.adminTelegramId,"Dashboard adjustment by admin "+req.adminTelegramId]);
    await client.query("COMMIT");
    res.json({ok:true,player:player.first_name,telegramId:player.telegram_id,balanceCents:Number(player.wallet_cents)+cents});
  }catch(error){await client.query("ROLLBACK");res.status(400).json({error:error.message||"Could not adjust player Wallet."});}
  finally{client.release();}
});

router.get("/transactions",async(req,res)=>{
  try{const result=await pool.query("SELECT w.id,w.type,w.amount_cents,w.reference,w.note,w.created_at,u.telegram_id,u.first_name FROM wallet_transactions w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 100");res.json({transactions:result.rows});}
  catch(error){res.status(500).json({error:"Could not load transactions."});}
});
router.get("/winners",async(req,res)=>{
  try{const result=await pool.query("SELECT id,winners,completed_at FROM game_rounds WHERE status='completed' AND winners <> '[]'::jsonb ORDER BY id DESC LIMIT 30");
    res.json({winners:result.rows.flatMap(r=>(r.winners||[]).map(w=>({roundId:r.id,name:w.name||"Player",cardNumber:w.cardNumber||"—",prizeCents:Number(w.prizeCents||0),pattern:w.pattern||"Bingo",completedAt:r.completed_at})))});
  }catch(error){res.status(500).json({error:"Could not load winners."});}
});

router.post("/game/pause",async(req,res)=>{
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const found=await client.query("SELECT * FROM game_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE");
    const round=found.rows[0];
    if(!round||!["waiting","drawing"].includes(round.status)) throw new Error("There is no active round to pause.");
    const config=await getGameConfig();
    const now=Date.now();
    const base=round.status==="waiting" ? new Date(round.countdown_ends_at).getTime() : new Date(round.last_ball_at||round.started_at).getTime()+config.ballIntervalMs;
    const remaining=Math.max(0,base-now);
    await client.query("UPDATE game_rounds SET paused_from_status=status,paused_remaining_ms=$2,status='paused' WHERE id=$1",[round.id,remaining]);
    await client.query("COMMIT");
    res.json({ok:true,status:"paused",roundId:Number(round.id),remainingMs:remaining});
  }catch(error){await client.query("ROLLBACK");res.status(400).json({error:error.message||"Could not pause game."});}
  finally{client.release();}
});
router.post("/game/resume",async(req,res)=>{
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const found=await client.query("SELECT * FROM game_rounds ORDER BY id DESC LIMIT 1 FOR UPDATE");
    const round=found.rows[0];
    if(!round||round.status!=="paused"||!["waiting","drawing"].includes(round.paused_from_status)) throw new Error("There is no paused round to resume.");
    const config=await getGameConfig();
    const remaining=Math.max(0,Number(round.paused_remaining_ms||0));
    if(round.paused_from_status==="waiting"){
      await client.query("UPDATE game_rounds SET status='waiting',countdown_ends_at=NOW()+($2 * INTERVAL '1 millisecond'),paused_from_status=NULL,paused_remaining_ms=NULL WHERE id=$1",[round.id,remaining]);
    }else{
      const elapsed=Math.max(0,config.ballIntervalMs-remaining);
      await client.query("UPDATE game_rounds SET status='drawing',last_ball_at=NOW()-($2 * INTERVAL '1 millisecond'),paused_from_status=NULL,paused_remaining_ms=NULL WHERE id=$1",[round.id,elapsed]);
    }
    await client.query("COMMIT");
    res.json({ok:true,status:round.paused_from_status,roundId:Number(round.id)});
  }catch(error){await client.query("ROLLBACK");res.status(400).json({error:error.message||"Could not resume game."});}
  finally{client.release();}
});

router.get("/game",async(req,res)=>{
  try{
    const [current,balls,rounds]=await Promise.all([
      pool.query("SELECT r.id,r.status,r.countdown_ends_at,r.started_at,r.last_ball_at,r.prize_pool_cents,r.house_cents,r.completed_at,(SELECT COUNT(*)::int FROM round_tickets t WHERE t.round_id=r.id) AS sold,(SELECT COUNT(DISTINCT user_id)::int FROM round_tickets t WHERE t.round_id=r.id) AS players,(SELECT COUNT(*)::int FROM drawn_balls b WHERE b.round_id=r.id) AS balls FROM game_rounds r ORDER BY r.id DESC LIMIT 1"),
      pool.query("SELECT number,draw_order,created_at FROM drawn_balls WHERE round_id=(SELECT id FROM game_rounds ORDER BY id DESC LIMIT 1) ORDER BY draw_order"),
      pool.query("SELECT id,status,created_at,started_at,completed_at,prize_pool_cents,house_cents,(SELECT COUNT(*)::int FROM round_tickets t WHERE t.round_id=r.id) AS sold,(SELECT COUNT(*)::int FROM drawn_balls b WHERE b.round_id=r.id) AS balls FROM game_rounds r ORDER BY id DESC LIMIT 20")
    ]);
    res.json({current:current.rows[0]||null,drawnBalls:balls.rows,rounds:rounds.rows});
  }catch(error){console.error("Admin game view failed:",error);res.status(500).json({error:"Could not load game control data."});}
});
router.get("/reports",async(req,res)=>{
  try{
    const [totals,daily,methods,topPlayers]=await Promise.all([
      pool.query("SELECT COALESCE(SUM(CASE WHEN type='ticket_purchase' THEN -amount_cents ELSE 0 END),0)::bigint AS ticket_sales,COALESCE(SUM(CASE WHEN type='deposit' THEN amount_cents ELSE 0 END),0)::bigint AS deposits,COALESCE(SUM(CASE WHEN type='prize' THEN amount_cents ELSE 0 END),0)::bigint AS prizes,COUNT(*) FILTER(WHERE type='ticket_purchase')::int AS tickets FROM wallet_transactions"),
      pool.query("SELECT to_char(d.day,'YYYY-MM-DD') AS day,COALESCE(SUM(-w.amount_cents) FILTER(WHERE w.type='ticket_purchase'),0)::bigint AS sales,COUNT(w.id) FILTER(WHERE w.type='ticket_purchase')::int AS tickets FROM generate_series(date_trunc('day',NOW())-INTERVAL '29 days',date_trunc('day',NOW()),INTERVAL '1 day') d(day) LEFT JOIN wallet_transactions w ON date_trunc('day',w.created_at)=d.day GROUP BY d.day ORDER BY d.day"),
      pool.query("SELECT method,kind,status,COUNT(*)::int AS requests,COALESCE(SUM(amount_cents),0)::bigint AS amount FROM payment_requests GROUP BY method,kind,status ORDER BY method,kind,status"),
      pool.query("SELECT u.first_name,u.telegram_id,(SELECT COUNT(*)::int FROM round_tickets t WHERE t.user_id=u.id) AS tickets,COALESCE((SELECT SUM(-w.amount_cents) FROM wallet_transactions w WHERE w.user_id=u.id AND w.type='ticket_purchase'),0)::bigint AS spent FROM users u ORDER BY tickets DESC LIMIT 10")
    ]);
    res.json({totals:totals.rows[0],daily:daily.rows,paymentBreakdown:methods.rows,topPlayers:topPlayers.rows});
  }catch(error){console.error("Admin reports failed:",error);res.status(500).json({error:"Could not load reports."});}
});
router.get("/settings",async(req,res)=>{
  try{
    const [users,round,config]=await Promise.all([pool.query("SELECT COUNT(*)::int AS total FROM users"),pool.query("SELECT id,status FROM game_rounds ORDER BY id DESC LIMIT 1"),getGameConfig()]);
    res.json({service:"Victor Bingo",adminTelegramId:ADMIN_ID?"Configured":"Missing",database:process.env.DATABASE_URL?"Configured":"Missing",bot:process.env.BOT_TOKEN?"Configured":"Missing",baseUrl:process.env.RENDER_EXTERNAL_URL||"https://victor-bingo.onrender.com",...config,totalUsers:users.rows[0].total,currentRound:round.rows[0]||null});
  }catch(error){res.status(500).json({error:"Could not load system settings."});}
});
router.put("/settings",async(req,res)=>{
  try{
    const input=req.body||{};
    const values={ticket_price_cents:Math.round(Number(input.ticketPriceEtb)*100),countdown_seconds:Number(input.countdownSeconds),ball_interval_ms:Number(input.ballIntervalSeconds)*1000,max_tickets_per_user:Number(input.maxTicketsPerPlayer)};
    if(!Number.isSafeInteger(values.ticket_price_cents)||values.ticket_price_cents<100||values.ticket_price_cents>1000000)throw new Error("Cartela price must be between 1 and 10,000 ETB.");
    if(!Number.isInteger(values.countdown_seconds)||values.countdown_seconds<5||values.countdown_seconds>300)throw new Error("Selection timer must be between 5 and 300 seconds.");
    if(!Number.isInteger(values.ball_interval_ms)||values.ball_interval_ms<1000||values.ball_interval_ms>60000)throw new Error("Ball interval must be between 1 and 60 seconds.");
    if(![1,2].includes(values.max_tickets_per_user))throw new Error("Maximum Cartelas per player must be 1 or 2.");
    const client=await pool.connect();
    try{await client.query("BEGIN");for(const [key,value] of Object.entries(values))await client.query("INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[key,String(value)]);await client.query("COMMIT");}
    catch(error){await client.query("ROLLBACK");throw error;}finally{client.release();}
    res.json({ok:true,settings:await getGameConfig()});
  }catch(error){res.status(400).json({error:error.message||"Could not save settings."});}
});

module.exports=router;
