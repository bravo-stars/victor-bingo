const express = require("express");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Bot, InlineKeyboard, Keyboard, InputFile } = require("grammy");
const { pool, testDbConnection, migrateDatabase } = require("./db");
const { requireTelegramUser, verifyTelegramInitData, allowUserRequest } = require("./auth");
const { gameTick, buyTickets, cancelTicket, previewCard, getGameState, claimBingo } = require("./game");
const superGame = require("./super-game");

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_ID || "").trim();
let bot = null;
const BASE_URL = process.env.RENDER_EXTERNAL_URL || "https://victor-bingo.onrender.com";

app.use(express.json({ limit: "10mb" }));
app.use(express.static("public"));
app.use("/api/admin", require("./admin"));

app.get("/health", (req,res) => res.json({ok:true,service:"victor-bingo"}));
app.get("/api/config", (req,res) => res.json({
  ticketPriceCents:1000,
  paymentName:"Samuel",
  telebirrNumber:"0905061445",
  botUrl:process.env.BOT_USERNAME ? "https://t.me/" + process.env.BOT_USERNAME.replace(/^@/,"") : null
}));

app.get("/super", (req,res) => res.sendFile(require("path").join(__dirname,"..","public","super.html")));
app.get("/api/super/state", requireTelegramUser, async (req,res) => { try { res.json(await superGame.state(req.victorUser)); } catch(e) { console.error(e); res.status(500).json({error:"Could not load Super Bingo state."}); } });
app.post("/api/super/tickets", requireTelegramUser, async (req,res) => { try { const result=await superGame.buy(req.victorUser.telegram_id,req.body?.cardNumbers||[]); res.json({ok:true,tickets:result.tickets,balanceCents:result.balanceCents}); } catch(e) { const messages={INVALID_CARD:"Choose 1 or 2 different Cartelas from 1 to 1250.",ROUND_CLOSED:"Super Bingo is not accepting Cartela purchases now.",MAX_TICKETS:"You can buy a maximum of 2 Cartelas per Super Bingo round.",CARD_SOLD:"A selected Cartela has already been sold.",INSUFFICIENT_BALANCE:"Your Wallet balance is not enough. Please deposit first."}; res.status(400).json({error:messages[e.message]||"Could not buy Super Bingo Cartela."}); } });

app.get("/api/state", requireTelegramUser, async (req,res) => {
  try { res.json(await getGameState(req.victorUser)); }
  catch(error) { console.error(error); res.status(500).json({error:"Could not load game state."}); }
});

app.get("/api/card-preview/:cardNumber", requireTelegramUser, async (req,res) => {
  try { res.json(await previewCard(req.victorUser.telegram_id, req.params.cardNumber)); }
  catch(error) {
    const messages={INVALID_CARD:"Choose a valid Cartela number from 1 to 600.",CARD_SOLD:"This Cartela has already been sold.",ROUND_CLOSED:"Game in progress. Please wait for the next buying round to join."};
    res.status(400).json({error:messages[error.message]||"Could not preview Cartela."});
  }
});

app.post("/api/tickets", requireTelegramUser, async (req,res) => {
  try {
    const result = await buyTickets(
      req.victorUser.telegram_id,
      req.body?.cardNumbers || []
    );
    res.json({
      ok: true,
      tickets: result.tickets.map(t => ({
        id: t.id,
        cardNumber: t.card_number,
        card: t.card
      })),
      balanceCents: result.balanceCents
    });
  } catch(error) {
    const messages = {
      USER_NOT_FOUND:"Player account not found.",
      ROUND_CLOSED:"Game in progress. Please wait for the next buying round to join.",
      INSUFFICIENT_BALANCE:"Your Wallet balance is not enough. Please deposit first.",
      ROOM_FULL:"All Cartela numbers are sold for this round.",
      MAX_TICKETS:"You can buy a maximum of 2 Cartelas per round.",
      INVALID_CARD:"Choose 1 or 2 different Cartelas from 1 to 600.",
      CARD_SOLD:"A selected Cartela has already been sold. Choose another one."
    };
    res.status(400).json({error:messages[error.message] || "Could not buy Cartelas."});
  }
});

app.post("/api/bingo/claim", requireTelegramUser, async (req,res) => {
  try {
    const result = await claimBingo(req.victorUser.telegram_id, req.body?.ticketId, req.body?.markedNumbers);
    res.json(result);
  } catch(error) {
    const messages = {
      ROUND_CLOSED:"This round is no longer accepting BINGO claims.",
      USER_NOT_FOUND:"Player account not found.",
      NOT_WINNER:"NOT A WINNER! Your marked numbers must form a valid pattern completed by the latest called ball. The game continues — keep playing.",
      INVALID_CLAIM:"Invalid BINGO claim. Please mark your Cartela and try again.",
      TICKET_NOT_FOUND:"This Cartela is not yours or is no longer active."
    };
    res.status(400).json({error:messages[error.message]||"Could not verify your BINGO claim."});
  }
});

app.post("/api/tickets/:ticketId/cancel", requireTelegramUser, async (req,res) => {
  try {
    const result = await cancelTicket(req.victorUser.telegram_id, req.params.ticketId);
    res.json({ok:true,balanceCents:result.balanceCents});
  } catch(error) {
    const messages = {
      ROUND_CLOSED:"The game has started. Cartela can no longer be changed.",
      TICKET_NOT_FOUND:"Cartela not found or it is not yours.",
      INVALID_TICKET:"Invalid Cartela request."
    };
    res.status(400).json({error:messages[error.message] || "Could not cancel Cartela."});
  }
});

app.get("/api/wallet/history", requireTelegramUser, async (req,res) => {
  try {
    const result = await pool.query(
      "SELECT type,amount_cents,note,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY id DESC LIMIT 30",
      [req.victorUser.id]
    );
    res.json({transactions:result.rows});
  } catch(error) { res.status(500).json({error:"Could not load wallet history."}); }
});

app.get("/api/payments/pending-deposit", requireTelegramUser, async (req,res) => {
  try {
    const result = await pool.query(
      "SELECT id,status,amount_cents,created_at FROM payment_requests WHERE user_id=$1 AND kind='deposit' AND status='pending' ORDER BY id DESC LIMIT 1",
      [req.victorUser.id]
    );
    res.json({pending:result.rows[0] || null});
  } catch(error) {
    console.error("Could not check pending deposit:",error);
    res.status(500).json({error:"Could not check your deposit request."});
  }
});

app.post("/api/payments", requireTelegramUser, async (req,res) => {
  const {kind,method,amount,payoutAccount,senderReference,proofData} = req.body || {};
  const cents = Math.round(Number(amount) * 100);
  if (!["deposit","withdrawal"].includes(kind) || method !== "telebirr" ||
      !Number.isSafeInteger(cents) || (kind === "deposit" ? cents < 2000 : cents < 10000) || cents > 100000000) {
    return res.status(400).json({error:kind === "deposit" ? "Minimum deposit is 20 ETB." : "Minimum withdrawal is 100 ETB."});
  }
  if (kind === "deposit" && !String(senderReference || "").trim() && !proofData) return res.status(400).json({error:"Enter a Transaction ID or upload a payment screenshot."});
  if (kind === "deposit" && proofData && (typeof proofData!=="string" || !/^data:image\/(png|jpe?g|webp);base64,/i.test(proofData) || proofData.length>9500000)) return res.status(400).json({error:"Attach a valid image smaller than 7 MB."});
  let proofSha256 = null;
  if (kind === "deposit" && proofData) {
    const imageMatch = proofData.match(/^data:image\/(?:png|jpe?g|webp);base64,(.+)$/i);
    if (!imageMatch) return res.status(400).json({error:"Attach a valid payment screenshot smaller than 7 MB."});
    proofSha256 = crypto.createHash("sha256").update(Buffer.from(imageMatch[1],"base64")).digest("hex");
  }
  if (kind === "withdrawal" && (!payoutAccount || String(payoutAccount).trim().length < 5)) {
    return res.status(400).json({error:"Enter the account or phone number for the withdrawal."});
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (kind === "deposit") {
      // Serialize this player's requests and globally serialize a supplied Telebirr reference.
      await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE",[req.victorUser.id]);
      const reference = String(senderReference || "").trim().toLowerCase().slice(0,120);
      if (reference) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[ "victor-deposit-ref:" + reference ]);
        const duplicate = await client.query(
          "SELECT id FROM payment_requests WHERE kind='deposit' AND lower(btrim(sender_reference))=$1 LIMIT 1",
          [reference]
        );
        if (duplicate.rows[0]) throw new Error("DUPLICATE_PAYMENT_REFERENCE");
      }
      if (proofSha256) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[ "victor-deposit-proof:" + proofSha256 ]);
        const duplicateProof = await client.query(
          "SELECT id FROM payment_requests WHERE kind='deposit' AND proof_sha256=$1 LIMIT 1",
          [proofSha256]
        );
        if (duplicateProof.rows[0]) throw new Error("DUPLICATE_PAYMENT_PROOF");
      }
      // Multiple pending deposit requests are allowed when each uses new payment proof.
      // Reuse of any previously submitted reference or screenshot remains blocked above.
    }
    if (kind === "withdrawal") {
      const wallet = await client.query("SELECT wallet_cents FROM users WHERE id=$1 FOR UPDATE",[req.victorUser.id]);
      if (!wallet.rows[0] || Number(wallet.rows[0].wallet_cents) < cents) throw new Error("INSUFFICIENT_BALANCE");
      await client.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",[cents,req.victorUser.id]);
    }
    const result = await client.query(
      "INSERT INTO payment_requests(user_id,kind,method,amount_cents,payout_account,sender_reference,proof_sha256) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,status",
      [req.victorUser.id,kind,method,cents,kind==="withdrawal"?String(payoutAccount).trim():null,senderReference?String(senderReference).trim().slice(0,120):null,kind==="deposit"?proofSha256:null]
    );
    if (kind === "withdrawal") {
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'withdrawal_hold',$2,$3,$4)",
        [req.victorUser.id,-cents,`withdrawal-request-${result.rows[0].id}`,"Withdrawal request pending review"]
      );
    }
    await client.query("COMMIT");
    if(kind==="deposit"){
      const requestId=result.rows[0].id;
      try {
        if (proofData) {
          const match=proofData.match(/^data:(image\/(?:png|jpe?g|webp));base64,(.+)$/i);
          if(!match) throw new Error("Invalid payment screenshot data.");
          const buffer=Buffer.from(match[2],"base64");
          const sent=await bot.api.sendPhoto(ADMIN_ID,new InputFile(buffer,"payment-proof"),{caption:"📷 Deposit screenshot for request #"+requestId});
          const photoId=sent.photo?.[sent.photo.length-1]?.file_id;
          if(photoId) await pool.query("UPDATE payment_requests SET proof_file_id=$1 WHERE id=$2",[photoId,requestId]);
        }
        await notifyAdminDeposit(requestId, {skipPhoto: Boolean(proofData)});
      } catch(notifyError) {
        // The payment request is already committed. Never tell the player it failed,
        // because retrying could create confusion or duplicate proof submissions.
        console.error("Deposit request #"+requestId+" was saved, but admin notification failed:",notifyError.message);
      }
    }
    if(kind==="withdrawal"){
      const requestId=result.rows[0].id;
      const adminText="💸 NEW WITHDRAWAL REQUEST #"+requestId+
        "\nPlayer: "+(req.victorUser.first_name||"Player")+
        "\nPlayer Telegram ID: "+req.victorUser.telegram_id+
        "\nMethod: Telebirr"+
        "\nAmount: "+(cents/100).toFixed(2)+" ETB"+
        "\nReceiving account: "+String(payoutAccount).trim();
      const kb=new InlineKeyboard().text("✅ Approve","payment:approve:"+requestId).text("❌ Reject","payment:reject:"+requestId);
      if(bot && ADMIN_ID){
        try{
          const sent=await bot.api.sendMessage(ADMIN_ID,adminText,{reply_markup:kb});
          await pool.query("UPDATE payment_requests SET admin_telegram_chat_id=$1,admin_telegram_message_id=$2 WHERE id=$3",[String(ADMIN_ID),sent.message_id,requestId]);
        }
        catch(notifyError){console.error("Could not notify admin about Mini App withdrawal:",notifyError.message);}
      }else{
        console.error("Withdrawal request #"+requestId+" saved, but Telegram admin notification is not configured.");
      }
    }
    res.json({ok:true,requestId:result.rows[0].id,status:"pending"});
  } catch(error) {
    await client.query("ROLLBACK");
    const duplicateReference = error.message==="DUPLICATE_PAYMENT_REFERENCE" || (error.code==="23505" && error.constraint==="payment_requests_deposit_reference_unique");
    const duplicateProof = error.message==="DUPLICATE_PAYMENT_PROOF" || (error.code==="23505" && error.constraint==="payment_requests_deposit_proof_unique");
    res.status(400).json({error:duplicateReference || duplicateProof
      ?"❌ This Transaction ID or payment screenshot has already been used. Please submit a new payment with a new Transaction ID and screenshot."
      :error.message==="INSUFFICIENT_BALANCE"?"Insufficient Wallet balance."
      :error.message==="PENDING_DEPOSIT_EXISTS"?"You already have a deposit request waiting for admin review. Please wait for the result before sending another screenshot or reference number."
      :"Could not create payment request."});
  } finally { client.release(); }
});

async function reviewPayment(requestId, action, adminId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT p.*,u.telegram_id,u.first_name FROM payment_requests p JOIN users u ON u.id=p.user_id WHERE p.id=$1 FOR UPDATE",[requestId]);
    const request = found.rows[0];
    if (!request || request.status !== "pending") throw new Error("Request not found or already reviewed.");
    if (action === "approve" && request.kind === "deposit") {
      await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[request.amount_cents,request.user_id]);
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'deposit',$2,$3,$4)",
        [request.user_id,request.amount_cents,`deposit-request-${request.id}`,`Approved ${request.method} deposit`]
      );
    }
    if (action === "reject" && request.kind === "withdrawal") {
      await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[request.amount_cents,request.user_id]);
      await client.query(
        "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'withdrawal_refund',$2,$3,$4)",
        [request.user_id,request.amount_cents,`withdrawal-refund-${request.id}`,"Rejected withdrawal returned to Wallet"]
      );
    }
    await client.query(
      "UPDATE payment_requests SET status=$2,admin_telegram_id=$3,reviewed_at=NOW() WHERE id=$1",
      [request.id,action==="approve"?"approved":"rejected",String(adminId)]
    );
    await client.query("COMMIT");
    if (bot && request.telegram_id) {
      const amount = (Number(request.amount_cents)/100).toFixed(2);
      const kindLabel = request.kind === "deposit" ? "DEPOSIT" : "WITHDRAWAL";
      const playerMessage = action === "approve"
        ? (request.kind === "deposit"
          ? "✅ DEPOSIT APPROVED!\\nYour Victor Bingo Wallet has been credited with " + amount + " ETB.\\nRequest: #" + request.id
          : "✅ WITHDRAWAL APPROVED.\\nYour withdrawal request #" + request.id + " for " + amount + " ETB has been approved. The admin will send the payout.")
        : (request.kind === "deposit"
          ? "❌ DEPOSIT REJECTED.\\nYour deposit request #" + request.id + " for " + amount + " ETB was not approved. Please contact Victor Bingo admin."
          : "❌ WITHDRAWAL REJECTED.\\n" + amount + " ETB has been returned to your Victor Bingo Wallet.\\nRequest: #" + request.id);
      try { await bot.api.sendMessage(String(request.telegram_id), playerMessage); }
      catch (notifyError) { console.error("Could not notify player about reviewed payment:", notifyError.message); }
    }
    return request;
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

async function getTelegramPhotoSha256(fileId) {
  if (!bot || !BOT_TOKEN) throw new Error("Telegram photo verification is unavailable.");
  const file = await bot.api.getFile(fileId);
  if (!file.file_path) throw new Error("Could not retrieve the payment screenshot.");
  const response = await fetch("https://api.telegram.org/file/bot" + BOT_TOKEN + "/" + file.file_path);
  if (!response.ok) throw new Error("Could not download the payment screenshot for verification.");
  const bytes = Buffer.from(await response.arrayBuffer());
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function lockAndCheckDepositProof(client, senderReference, proofSha256) {
  const reference = String(senderReference || "").trim().toLowerCase().slice(0,120);
  if (reference) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",["victor-deposit-ref:" + reference]);
    const duplicateReference = await client.query(
      "SELECT id FROM payment_requests WHERE kind='deposit' AND lower(btrim(sender_reference))=$1 LIMIT 1",
      [reference]
    );
    if (duplicateReference.rows[0]) throw new Error("DUPLICATE_PAYMENT_REFERENCE");
  }
  if (proofSha256) {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",["victor-deposit-proof:" + proofSha256]);
    const duplicateProof = await client.query(
      "SELECT id FROM payment_requests WHERE kind='deposit' AND proof_sha256=$1 LIMIT 1",
      [proofSha256]
    );
    if (duplicateProof.rows[0]) throw new Error("DUPLICATE_PAYMENT_PROOF");
  }
  return reference || null;
}

async function notifyAdminDeposit(requestId, options = {}) {
  if (!bot || !ADMIN_ID) throw new Error("Admin Telegram notification is not configured.");
  const result = await pool.query(
    "SELECT p.id,p.method,p.amount_cents,p.sender_reference,p.proof_file_id,u.telegram_id,u.first_name,u.username,u.phone_number FROM payment_requests p JOIN users u ON u.id=p.user_id WHERE p.id=$1 AND p.kind='deposit'",
    [requestId]
  );
  const p = result.rows[0];
  if (!p) throw new Error("Deposit request not found.");
  const name = p.first_name || "Player";
  const player = name + (p.username ? " (@" + p.username + ")" : "");
  const caption = "📥 NEW DEPOSIT REQUEST #" + p.id +
    "\nPlayer: " + player +
    "\nPhone: " + (p.phone_number || "Not shared") +
    "\nTelegram ID: " + p.telegram_id +
    "\nMethod: " + String(p.method).toUpperCase() +
    "\nAmount: " + (Number(p.amount_cents)/100).toFixed(2) + " ETB" +
    "\nReference: " + (p.sender_reference || "Not provided") +
    "\nScreenshot: " + (p.proof_file_id ? "Attached" : "Not attached");
  const keyboard = new InlineKeyboard()
    .text("✅ Approve", "payment:approve:" + p.id)
    .text("❌ Reject", "payment:reject:" + p.id);
  if (p.proof_file_id && !options.skipPhoto) {
    await bot.api.sendPhoto(ADMIN_ID, p.proof_file_id, {caption, reply_markup:keyboard});
  } else {
    await bot.api.sendMessage(ADMIN_ID, caption, {reply_markup:keyboard});
  }
}

if (BOT_TOKEN) {
  bot = new Bot(BOT_TOKEN);
  const walletSteps = new Map();
  const adminSteps = new Map();
  const formatDailyWalletHistory = rows => {
    const days = new Map();
    for (const x of rows) {
      const date = new Date(x.created_at);
      const day = date.toLocaleDateString("en-GB", {timeZone:"Africa/Addis_Ababa", weekday:"long", day:"2-digit", month:"short", year:"numeric"});
      if (!days.has(day)) days.set(day, {items:[], income:0, expense:0});
      const group = days.get(day);
      const cents = Number(x.amount_cents);
      if (cents >= 0) group.income += cents;
      else group.expense += Math.abs(cents);
      const time = date.toLocaleTimeString("en-GB", {timeZone:"Africa/Addis_Ababa", hour:"2-digit", minute:"2-digit"});
      group.items.push(time + " · " + (cents >= 0 ? "+" : "") + (cents/100).toFixed(2) + " ETB · " + x.type + (x.note ? " · " + x.note : ""));
    }
    return [...days.entries()].map(([day,g]) =>
      "📅 " + day + "\n" + g.items.join("\n") +
      "\nDaily income: +" + (g.income/100).toFixed(2) + " ETB" +
      "\nDaily expenses: -" + (g.expense/100).toFixed(2) + " ETB" +
      "\n━━━━━━━━━━━━━━━━━━"
    ).join("\n");
  };
  const walletMenu = () => new InlineKeyboard()
    .text("💳 Deposit", "wallet:deposit").text("💸 Withdrawal", "wallet:withdrawal").row()
    .text("📜 Wallet History", "wallet:history").text("💰 Balance", "wallet:balance");
  const paymentMethodMenu = () => new InlineKeyboard()
    .text("📱 Telebirr", "method:telebirr");
  bot.command("myid", async ctx => {
    const configured = ADMIN_ID && String(ctx.from.id) === ADMIN_ID;
    return ctx.reply("🆔 Your Telegram Numeric ID: " + ctx.from.id + "\nAdmin access: " + (configured ? "✅ Enabled" : "❌ Not enabled") + "\n\nIf Admin access is not enabled, set Render Environment variable ADMIN_TELEGRAM_ID to the Numeric ID shown above, then redeploy.");
  });
  bot.command("wallet", async ctx => {
    const user = await pool.query("SELECT wallet_cents FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
    const balance = user.rows[0] ? (Number(user.rows[0].wallet_cents)/100).toFixed(2) : "0.00";
    await ctx.reply("💰 Victor Bingo Wallet\nBalance: " + balance + " ETB\n\nChoose an action:",{reply_markup:walletMenu()});
  });
  bot.command("balance", async ctx => {
    const user = await pool.query("SELECT wallet_cents FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
    const balance = user.rows[0] ? (Number(user.rows[0].wallet_cents)/100).toFixed(2) : "0.00";
    await ctx.reply("💰 Your Wallet balance: " + balance + " ETB");
  });

  // Keep only the four requested commands in Telegram's bot menu.
  bot.api.setMyCommands([
    {command:"start",description:"Start Victor Bingo"},
    {command:"play",description:"Open Bingo Game"},
    {command:"balance",description:"Check Wallet Balance"},
    {command:"deposit",description:"Deposit via Telebirr"},
    {command:"withdraw",description:"Withdraw Funds"},
    {command:"history",description:"Transaction History"},
    {command:"help",description:"How to Play"}
  ]).catch(error => console.error("Could not update Telegram command menu:",error.message));

  bot.command("deposit", async ctx => {
    walletSteps.set(String(ctx.from.id), {kind:"deposit",step:"method"});
    return ctx.reply("💳 Deposit method\\n\\n📱 Telebirr only\\n\\nChoose Telebirr to continue:",{reply_markup:paymentMethodMenu()});
  });

  bot.command("withdraw", async ctx => {
    walletSteps.set(String(ctx.from.id), {kind:"withdrawal",step:"amount"});
    return ctx.reply("💸 Withdrawal request\\n\\nEnter amount in ETB:");
  });

  bot.command("history", async ctx => {
    const user = await pool.query("SELECT id FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
    if (!user.rows[0]) return ctx.reply("No wallet transactions yet.");
    const h = await pool.query("SELECT type,amount_cents,note,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 30",[user.rows[0].id]);
    if (!h.rows.length) return ctx.reply("📜 Transaction History\n\nNo transactions yet.");
    return ctx.reply("📜 DAILY TRANSACTION HISTORY\n\n" + formatDailyWalletHistory(h.rows));
  });

  bot.command("play", async ctx => {
    return ctx.reply("🎮 Open Victor Bingo and join the game:", {
      reply_markup: new InlineKeyboard().webApp("🎮 Play Victor Bingo", BASE_URL + "/")
    });
  });

  bot.command("help", async ctx => {
    return ctx.reply(`ℹ️ የጨዋታ ህጎች (Game Rules)
━━━━━━━━━━━━━━━━━━

🎯 ለማሸነፍ በCartela ላይ ከሚከተሉት አንዱን ቀድሞ ማሟላት አለብህ፦

1️⃣ አንድ ሙሉ መስመር (አግድም፣ ቁልቁል ወይም ሰያፍ)
2️⃣ አራቱንም ኮርነሮች (4 Corners)

🟩 የአንድ መስመር ምሳሌ፦
B  I  N  G  O
✅ ✅ ✅ ✅ ✅
⬜ ⬜ ⬜ ⬜ ⬜
⬜ ⬜ ⬜ ⬜ ⬜
⬜ ⬜ ⬜ ⬜ ⬜
⬜ ⬜ ⬜ ⬜ ⬜

🟩 የአራቱ ኮርነሮች ምሳሌ፦
B  I  N  G  O
✅ ⬜ ⬜ ⬜ ✅
⬜ ⬜ ⬜ ⬜ ⬜
⬜ ⬜ ⬜ ⬜ ⬜
⬜ ⬜ ⬜ ⬜ ⬜
✅ ⬜ ⬜ ⬜ ✅

💰 ከአንድ በላይ አሸናፊ ከተገኘ፣ ደራሹ ገንዘብ በአሸናፊዎቹ መካከል እኩል ይከፋፈላል።

🎉 የተጠሩትን ቁጥሮች በCartelaህ ላይ ተከታተል፤ የማሸነፊያ ቅጥ ሲሟላ BINGO በማለት አሳውቅ!`);
  });
  bot.callbackQuery(/^wallet:(deposit|withdrawal|history|balance)$/, async ctx => {
    const action = ctx.match[1];
    await ctx.answerCallbackQuery();
    if (action === "balance") {
      const u = await pool.query("SELECT wallet_cents FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
      return ctx.reply("💰 Your Wallet balance: " + (u.rows[0] ? (Number(u.rows[0].wallet_cents)/100).toFixed(2) : "0.00") + " ETB");
    }
    if (action === "history") {
      const u = await pool.query("SELECT id FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
      if (!u.rows[0]) return ctx.reply("No wallet transactions yet.");
      const h = await pool.query("SELECT type,amount_cents,note,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 30",[u.rows[0].id]);
      if (!h.rows.length) return ctx.reply("📜 Wallet History\n\nNo transactions yet.");
      return ctx.reply("📜 DAILY TRANSACTION HISTORY\\n\\n" + formatDailyWalletHistory(h.rows));
    }
    if (action === "deposit") {
      walletSteps.set(String(ctx.from.id), {kind:"deposit",step:"method"});
      return ctx.reply("💳 Deposit method\n\n📱 Telebirr only\n\nChoose Telebirr to continue:",{reply_markup:paymentMethodMenu()});
    }
    walletSteps.set(String(ctx.from.id), {kind:action,step:"amount"});
    return ctx.reply("💸 Withdrawal request\n\nEnter amount in ETB:");
  });
  bot.callbackQuery(/^method:telebirr$/, async ctx => {
    const state = walletSteps.get(String(ctx.from.id));
    if (!state || state.step !== "method") return ctx.answerCallbackQuery({text:"Start a new Wallet request first."});
    state.method = "telebirr";
    state.step = state.kind === "withdrawal" ? "account" : "amount";
    await ctx.answerCallbackQuery();
    if (state.kind === "withdrawal") {
      return ctx.reply("Enter the Telebirr phone number where you want to receive the money:");
    }
    const paymentNumber = state.method === "telebirr"
      ? ("0905061445")
      : ("0905061445");
    return ctx.reply("💳 DEPOSIT · " + state.method.toUpperCase() +
      "\nAccount name: " + ("Samuel") +
      "\nPayment number: " + paymentNumber +
      "\n\nEnter the amount you paid in ETB:");
  });
  bot.on("message:photo", async (ctx,next) => {
    const state = walletSteps.get(String(ctx.from.id));
    if (!state || state.step !== "reference" || state.kind !== "deposit") return next();
    const photos = ctx.message.photo || [];
    const proofFileId = photos.length ? photos[photos.length - 1].file_id : null;
    if (!proofFileId) return ctx.reply("I could not read that image. Please send the screenshot again.");
    let proofSha256;
    try {
      proofSha256 = await getTelegramPhotoSha256(proofFileId);
    } catch (error) {
      console.error("Telegram deposit screenshot verification failed:",error.message);
      return ctx.reply("❌ I could not verify this screenshot. Please send the payment screenshot again.");
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query("SELECT id FROM users WHERE telegram_id=$1 FOR UPDATE",[String(ctx.from.id)]);
      if (!user.rows[0]) throw new Error("Open the game with /start first so your player account is created.");
      const senderReference = await lockAndCheckDepositProof(client,ctx.message.caption,proofSha256);
      const req = await client.query(
        "INSERT INTO payment_requests(user_id,kind,method,amount_cents,sender_reference,proof_file_id,proof_sha256) VALUES($1,'deposit',$2,$3,$4,$5,$6) RETURNING id",
        [user.rows[0].id,state.method,state.amount,senderReference,proofFileId,proofSha256]
      );
      await client.query("COMMIT");
      walletSteps.delete(String(ctx.from.id));
      try { await notifyAdminDeposit(req.rows[0].id); }
      catch (sendError) { console.error("Could not forward deposit proof to admin:",sendError.message); }
      return ctx.reply("✅ DEPOSIT request submitted.\nRequest ID: #" + req.rows[0].id +
        "\nAmount: " + (state.amount/100).toFixed(2) + " ETB\nStatus: Pending admin review.\n\nYour screenshot has been sent for verification. Your Wallet will be credited only after admin approval.");
    } catch(error) {
      await client.query("ROLLBACK");
      if (error.message === "DUPLICATE_PAYMENT_REFERENCE" || error.message === "DUPLICATE_PAYMENT_PROOF" || error.code === "23505") {
        return ctx.reply("❌ This Transaction ID or payment screenshot has already been used. Please submit a new payment with a new Transaction ID or screenshot.");
      }
      walletSteps.delete(String(ctx.from.id));
      return ctx.reply("❌ " + error.message);
    } finally { client.release(); }
  });
  bot.callbackQuery(/^admin:phone:(\\d{5,20})$/, async ctx => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({text:"Admin access denied.",show_alert:true});
    const telegramId = ctx.match[1];
    const result = await pool.query("SELECT phone_number FROM users WHERE telegram_id=$1",[telegramId]);
    const phone = result.rows[0]?.phone_number;
    await ctx.answerCallbackQuery({text:phone ? "📱 "+phone : "No phone number was shared.",show_alert:true});
  });
  bot.on("message:text", async (ctx,next) => {
    const state = walletSteps.get(String(ctx.from.id));
    if (!state) return next();
    const value = ctx.message.text.trim();
    if (value.startsWith("/")) return next();
    if (state.step === "amount") {
      const amount = Number(value);
      if (!Number.isFinite(amount) || amount < (state.kind === "deposit" ? 20 : 100) || amount > 1000000) return ctx.reply("Minimum is " + (state.kind === "deposit" ? "20" : "100") + " ETB. Enter a valid amount:");
      state.amount = Math.round(amount * 100);
      if (state.kind === "deposit") {
        state.step = "reference";
        return ctx.reply("Send your Telebirr Transaction ID, or upload your payment screenshot. Each Transaction ID or screenshot can be used only once.");
      }
      state.step = "method";
      return ctx.reply("Choose payment method:",{reply_markup:paymentMethodMenu()});
    }
    if (state.step === "account") {
      if (value.length < 5 || value.length > 80) return ctx.reply("Enter a valid receiving account or phone number:");
      state.payoutAccount = value;
      if (state.kind === "withdrawal") {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const user = await client.query("SELECT id,wallet_cents FROM users WHERE telegram_id=$1 FOR UPDATE",[String(ctx.from.id)]);
          if (!user.rows[0]) throw new Error("Open the game with /start first so your player account is created.");
          if (Number(user.rows[0].wallet_cents) < state.amount) throw new Error("Insufficient Wallet balance.");
          await client.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",[state.amount,user.rows[0].id]);
          const req = await client.query(
            "INSERT INTO payment_requests(user_id,kind,method,amount_cents,payout_account,sender_reference) VALUES($1,'withdrawal',$2,$3,$4,NULL) RETURNING id",
            [user.rows[0].id,state.method,state.amount,state.payoutAccount]
          );
          await client.query(
            "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'withdrawal_hold',$2,$3,$4)",
            [user.rows[0].id,-state.amount,"withdrawal-request-"+req.rows[0].id,"Withdrawal request pending review"]
          );
          await client.query("COMMIT");
          walletSteps.delete(String(ctx.from.id));
          const requestId = req.rows[0].id;
          if (ADMIN_ID) {
            const adminText = "💸 NEW WITHDRAWAL REQUEST #" + requestId +
              "\\nPlayer Telegram ID: " + ctx.from.id +
              "\\nMethod: " + state.method.toUpperCase() +
              "\\nAmount: " + (state.amount/100).toFixed(2) + " ETB" +
              "\\nReceiving account: " + state.payoutAccount;
            try {
              await bot.api.sendMessage(ADMIN_ID,adminText,{
                reply_markup:new InlineKeyboard().text("✅ Approve","payment:approve:"+requestId).text("❌ Reject","payment:reject:"+requestId)
              });
            } catch(sendError) { console.error("Could not notify admin about withdrawal:",sendError.message); }
          }
          return ctx.reply("✅ WITHDRAWAL request submitted.\\nRequest ID: #" + requestId + "\\nAmount: " + (state.amount/100).toFixed(2) + " ETB\\nPayout method: " + state.method.toUpperCase() + "\\nReceiving account: " + state.payoutAccount + "\\nStatus: Pending admin review.\\n\\nThe amount is held until your withdrawal is reviewed.");
        } catch(error) {
          await client.query("ROLLBACK");
          walletSteps.delete(String(ctx.from.id));
          return ctx.reply("❌ " + error.message);
        } finally { client.release(); }
      }
      state.step = "reference";
      return ctx.reply("Send the payment transaction/reference number, upload a payment screenshot, or type SKIP:");
    }
    if (state.step === "reference") {
      if (state.kind === "deposit" && value.toUpperCase() === "SKIP") {
        return ctx.reply("A Transaction ID or payment screenshot is required. Please send one to continue.");
      }
      state.reference = value.slice(0,120);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const user = await client.query("SELECT id,wallet_cents FROM users WHERE telegram_id=$1 FOR UPDATE",[String(ctx.from.id)]);
        if (!user.rows[0]) throw new Error("Open the game with /start first so your player account is created.");
        if (state.kind === "withdrawal" && Number(user.rows[0].wallet_cents) < state.amount) throw new Error("Insufficient Wallet balance.");
        if (state.kind === "withdrawal") await client.query("UPDATE users SET wallet_cents=wallet_cents-$1 WHERE id=$2",[state.amount,user.rows[0].id]);
        const normalizedReference = state.kind === "deposit"
          ? await lockAndCheckDepositProof(client,state.reference,null)
          : state.reference;
        const req = await client.query(
          "INSERT INTO payment_requests(user_id,kind,method,amount_cents,payout_account,sender_reference) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
          [user.rows[0].id,state.kind,state.method,state.amount,state.payoutAccount || null,normalizedReference]
        );
        if (state.kind === "withdrawal") await client.query(
          "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'withdrawal_hold',$2,$3,$4)",
          [user.rows[0].id,-state.amount,"withdrawal-request-"+req.rows[0].id,"Withdrawal request pending review"]
        );
        await client.query("COMMIT");
        walletSteps.delete(String(ctx.from.id));
        if (state.kind === "deposit") {
          try { await notifyAdminDeposit(req.rows[0].id); }
          catch (sendError) { console.error("Could not notify admin about Telegram deposit:",sendError.message); }
        }
        return ctx.reply("✅ " + state.kind.toUpperCase() + " request submitted.\nRequest ID: #" + req.rows[0].id + "\nAmount: " + (state.amount/100).toFixed(2) + " ETB\nStatus: Pending admin review.\n\n" + (state.kind === "deposit" ? "Your Wallet will be credited only after payment is verified." : "The amount is held until your withdrawal is reviewed."));
      } catch(error) {
        await client.query("ROLLBACK");
        if (error.message === "DUPLICATE_PAYMENT_REFERENCE" || error.message === "DUPLICATE_PAYMENT_PROOF" || error.code === "23505") {
          return ctx.reply("❌ This Transaction ID has already been used. Please enter a new Transaction ID or upload a new payment screenshot.");
        }
        walletSteps.delete(String(ctx.from.id));
        return ctx.reply("❌ " + error.message);
      } finally { client.release(); }
    }
  });
  const sendMainMenu = async ctx => {
    const keyboard = new InlineKeyboard().webApp("🎮 Play Victor Bingo", BASE_URL + "/").row()
      .webApp("🏆 Super Bingo", BASE_URL + "/super").row()
      .text("💰 My balance", "wallet:balance").row()
      .text("💳 Deposit", "wallet:deposit").row()
      .text("💸 Withdrawal", "wallet:withdrawal").row()
      .text("📜 Transaction history", "wallet:history").row()
      .text("📖 Instruction", "instruction").row()
      .text("👥 Invite Friends / ጓደኞችን ጋብዝ", "invite_friends").row()
      .text("📞 Victorbingo Support / የድጋፍ አገልግሎት", "support").row()
      .text("📝 Register", "register");
    return ctx.reply("🎉 Welcome to Victor Bingo!\n\nCartela: 10 ETB\nSelect an option from the menu below:",{reply_markup:keyboard});
  };
  bot.callbackQuery("invite_friends", async ctx => {
    await ctx.answerCallbackQuery();
    const inviteLink = "https://t.me/victorbingo1bot?start=invite_" + ctx.from.id;
    const shareText = "🎉 Join me on Victor Bingo! Play Bingo and enjoy the game.";
    const shareUrl = "https://t.me/share/url?url=" + encodeURIComponent(inviteLink) + "&text=" + encodeURIComponent(shareText);
    return ctx.reply(
      "👥 Invite Friends / ጓደኞችን ጋብዝ\\n\\n" +
      "Invite your friends to join Victor Bingo using your personal invite link:\\n" + inviteLink + "\\n\\n" +
      "Share the link with your friends on Telegram!\\n\\n" +
      "ጓደኞችዎን ወደ Victor Bingo በግብዣ ሊንክዎ ይጋብዙ።",
      {reply_markup:new InlineKeyboard().url("📤 Share Invite Link",shareUrl).row().url("🎮 Open Victor Bingo","https://t.me/victorbingo1bot")}
    );
  });
  bot.callbackQuery("support", async ctx => {
    await ctx.answerCallbackQuery();
    return ctx.reply(
      "📞 Victorbingo Support / የድጋፍ አገልግሎት\\n\\n" +
      "For account, deposit, withdrawal, or game help, contact our support team: @VictorbingoOfficial\\n\\n" +
      "ለሂሳብ፣ ተቀማጭ፣ የገንዘብ ማውጣት ወይም የጨዋታ እርዳታ የድጋፍ ቡድናችንን ያነጋግሩ።",
      {reply_markup:new InlineKeyboard().url("📞 Contact Support","https://t.me/VictorbingoOfficial")}
    );
  });
  bot.command("start", async ctx => {
    await pool.query(
      "INSERT INTO users(telegram_id,first_name,username) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET first_name=EXCLUDED.first_name,username=EXCLUDED.username",
      [String(ctx.from.id),ctx.from.first_name || "Player",ctx.from.username || null]
    );
    const player = await pool.query("SELECT phone_number FROM users WHERE telegram_id=$1",[String(ctx.from.id)]);
    if (!player.rows[0]?.phone_number) {
      const keyboard = new Keyboard().requestContact("📱 Share My Phone Number").resized().oneTime();
      return ctx.reply(
        "🎉 Welcome to Victor Bingo!\nእንኳን ወደ Victor Bingo በደህና መጡ!\n\nTo get started, please share your own phone number using the button below.\n\n📱 ለመጫወት የራስዎን ስልክ ቁጥር ያጋሩ።",
        {reply_markup:keyboard}
      );
    }
    return sendMainMenu(ctx);
  });
  bot.on("message:contact", async ctx => {
    const contact = ctx.message.contact;
    if (!contact || String(contact.user_id || "") !== String(ctx.from.id)) {
      const keyboard = new Keyboard().requestContact("📱 Share My Phone Number").resized().oneTime();
      return ctx.reply("Please tap the button to share your own phone number. Forwarded contacts are not accepted.",{reply_markup:keyboard});
    }
    const phone = String(contact.phone_number || "").replace(/[\s().-]/g,"").slice(0,32);
    if (!phone || phone.length < 7) return ctx.reply("I could not read a valid phone number. Please share it again.");
    await pool.query(
      "INSERT INTO users(telegram_id,first_name,username,phone_number) VALUES($1,$2,$3,$4) ON CONFLICT(telegram_id) DO UPDATE SET first_name=EXCLUDED.first_name,username=EXCLUDED.username,phone_number=EXCLUDED.phone_number",
      [String(ctx.from.id),ctx.from.first_name || "Player",ctx.from.username || null,phone]
    );
    await ctx.reply("✅ Phone number verified and saved. Welcome to Victor Bingo!",{reply_markup:{remove_keyboard:true}});
    return sendMainMenu(ctx);
  });
  bot.callbackQuery("instruction", async ctx => {
    await ctx.answerCallbackQuery();
    await ctx.reply("📖 Victor Bingo Instructions\n\n1. Press Play Victor Bingo to open the game.\n2. Register with your Telegram account.\n3. Deposit using Telebirr; admin verifies deposits.\n4. Each Cartela costs 10 ETB.\n5. Choose/buy Cartela before the 30-second countdown ends.\n6. Bingo numbers 1–75 are drawn automatically.\n7. Complete a row, column, diagonal, or four corners to win.\n8. 80% of ticket sales goes to winner(s); 20% is the house share.\n9. Withdrawals are reviewed by the admin.");
  });
  bot.callbackQuery("register", async ctx => {
    await pool.query(
      "INSERT INTO users(telegram_id,first_name,username) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET first_name=EXCLUDED.first_name,username=EXCLUDED.username",
      [String(ctx.from.id),ctx.from.first_name || "Player",ctx.from.username || null]
    );
    await ctx.answerCallbackQuery({text:"Registration successful!"});
    await ctx.reply("✅ You are registered in Victor Bingo!\nYour Telegram account is linked to your Wallet.");
  });
  const adminMenu = () => new InlineKeyboard()
    .webApp("📊 Open Admin Dashboard", BASE_URL + "/admin.html").row()
    .text("📊 Overview", "admin:dashboard").row()
    .text("👥 User Management", "admin:users").row()
    .text("➕➖ Manual Balance Adjustment", "admin:adjust").row()
    .text("📥 Pending Payments", "admin:pending").row()
    .text("🏆 Winners", "admin:winners").row()
    .text("💳 Transactions", "admin:transactions");
  const adminTable = (title, headers, rows) => {
    const clean = value => String(value ?? "—").replace(/[&<>]/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[ch])).replace(/\s+/g," ").trim();
    const widths = headers.map((h,i) => Math.min(18,Math.max(String(h).length,...rows.map(row => clean(row[i]).length))));
    const fit = (value,i) => {
      const s=clean(value);
      return s.length>widths[i] ? s.slice(0,Math.max(1,widths[i]-1))+"…" : s.padEnd(widths[i]);
    };
    const line = values => "│ "+values.map((v,i)=>fit(v,i)).join(" │ ")+" │";
    const rule = "├─"+widths.map(w=>"─".repeat(w)).join("─┼─")+"─┤";
    const top = "┌─"+widths.map(w=>"─".repeat(w)).join("─┬─")+"─┐";
    const bottom = "└─"+widths.map(w=>"─".repeat(w)).join("─┴─")+"─┘";
    return "<b>"+clean(title)+"</b>\n<pre>"+top+"\n"+line(headers)+"\n"+rule+"\n"+rows.map(line).join("\n")+"\n"+bottom+"</pre>";
  };
  const isAdmin = ctx => ADMIN_ID && String(ctx.from.id) === ADMIN_ID;
  const maskPhone = phone => { const p=String(phone || ""); return p.length < 5 ? (p ? "••••" : "Not shared") : p.slice(0,3)+"••••"+p.slice(-2); };
  bot.command("admin", async ctx => {
    if (!isAdmin(ctx)) return ctx.reply("⛔ Admin access denied.\\nYour Telegram ID: " + ctx.from.id + "\\nAdmin ID setting: " + (ADMIN_ID ? "configured but does not match" : "missing") + "\\nSend /myid and compare this ID with Render → Environment → ADMIN_TELEGRAM_ID.");
    await ctx.reply("🛠 VICTOR BINGO · ADMIN PANEL\n\nChoose what you want to manage:", {reply_markup:adminMenu()});
  });
  bot.callbackQuery(/^admin:(dashboard|pending|users|players|adjust|winners|transactions)$/, async ctx => {
    if (!isAdmin(ctx)) return ctx.answerCallbackQuery({text:"Admin access denied.",show_alert:true});
    const page = ctx.match[1];
    await ctx.answerCallbackQuery();
    try {
      if (page === "dashboard") {
        const [users, wallet, payments, round, sales] = await Promise.all([
          pool.query("SELECT COUNT(*)::int AS n FROM users"),
          pool.query("SELECT COALESCE(SUM(wallet_cents),0)::bigint AS n FROM users"),
          pool.query("SELECT kind,status,COUNT(*)::int AS n,COALESCE(SUM(amount_cents),0)::bigint AS total FROM payment_requests GROUP BY kind,status"),
          pool.query("SELECT id,status,prize_pool_cents,house_cents FROM game_rounds ORDER BY id DESC LIMIT 1"),
          pool.query("SELECT COUNT(*)::int AS n,COALESCE(SUM(amount_cents),0)::bigint AS total FROM wallet_transactions WHERE type='ticket_purchase'")
        ]);
        const rr = round.rows[0];
        const rows = [
          ["Players",users.rows[0].n],
          ["Total Wallets",(Number(wallet.rows[0].n)/100).toFixed(2)+" ETB"],
          ["Tickets Sold",sales.rows[0].n],
          ["Ticket Sales",(Number(sales.rows[0].total)/100).toFixed(2)+" ETB"],
          ["Current Round",rr ? "#"+rr.id+" "+rr.status : "Not started"],
          ["Prize Pool",rr ? (Number(rr.prize_pool_cents)/100).toFixed(2)+" ETB" : "0.00 ETB"],
          ["House Share",rr ? (Number(rr.house_cents)/100).toFixed(2)+" ETB" : "0.00 ETB"],
          ...payments.rows.map(x=>[x.kind+" "+x.status,x.n+" · "+(Number(x.total)/100).toFixed(2)+" ETB"])
        ];
        return ctx.reply(adminTable("📊 ADMIN DASHBOARD",["ITEM","VALUE"],rows),{parse_mode:"HTML",reply_markup:adminMenu()});
      }
      if (page === "pending") {
        const result = await pool.query("SELECT p.id,p.kind,p.method,p.amount_cents,p.sender_reference,p.payout_account,p.proof_file_id,u.telegram_id,u.phone_number FROM payment_requests p JOIN users u ON u.id=p.user_id WHERE p.status='pending' ORDER BY p.id LIMIT 20");
        if (!result.rows.length) return ctx.reply("✅ No pending payment requests.",{reply_markup:adminMenu()});
        for (const p of result.rows) {
          const msg = adminTable("📥 PAYMENT REQUEST #"+p.id,["FIELD","DETAIL"],[
            ["Type",p.kind.toUpperCase()],["Phone Number",p.phone_number || "Not shared"],
            ["Telegram ID",p.telegram_id],["Method",p.method.toUpperCase()],
            ["Amount",(Number(p.amount_cents)/100).toFixed(2)+" ETB"],
            ["Reference",p.sender_reference || "—"],["Payout",p.payout_account || "—"],
            ["Screenshot",p.proof_file_id ? "Attached" : "No"]
          ]);
          const kb = new InlineKeyboard().text("✅ Approve","payment:approve:"+p.id).text("❌ Reject","payment:reject:"+p.id);
          if (p.proof_file_id) await bot.api.sendPhoto(ctx.chat.id,p.proof_file_id,{caption:msg,parse_mode:"HTML",reply_markup:kb});
          else await ctx.reply(msg,{parse_mode:"HTML",reply_markup:kb});
        }
        return;
      }
      if (page === "users" || page === "players") {
        adminSteps.set(String(ctx.from.id),{kind:"user_lookup"});
        return ctx.reply("👥 USER MANAGEMENT\n\nSend the player's Telegram ID to view their profile and latest wallet transactions.\n\nUse /player TELEGRAM_ID anytime.",{reply_markup:adminMenu()});
      }
      if (page === "adjust") {
        adminSteps.set(String(ctx.from.id),{kind:"adjust_user"});
        return ctx.reply("➕➖ MANUAL BALANCE ADJUSTMENT\n\nSend the player's Telegram ID.\n\nExample: 123456789",{reply_markup:adminMenu()});
      }
      if (page === "winners") {
        const result = await pool.query("SELECT id,winners,prize_pool_cents,house_cents,completed_at FROM game_rounds WHERE status='completed' AND winners <> '[]'::jsonb ORDER BY id DESC LIMIT 10");
        const rows = result.rows.flatMap(r => (r.winners || []).map(w =>
          ["#"+r.id,w.name || "Player","#"+w.cardNumber,(Number(w.prizeCents || 0)/100).toFixed(2)+" ETB",w.pattern || "Bingo"]));
        return ctx.reply(rows.length ? adminTable("🏆 RECENT WINNERS",["ROUND","PLAYER","CARD","PRIZE","PATTERN"],rows) : "No winners recorded yet.",{parse_mode:"HTML",reply_markup:adminMenu()});
      }
      const result = await pool.query("SELECT w.type,w.amount_cents,w.reference,w.note,w.created_at,u.telegram_id,u.first_name FROM wallet_transactions w JOIN users u ON u.id=w.user_id ORDER BY w.id DESC LIMIT 20");
      const rows = result.rows.map(x => [
        (Number(x.amount_cents)>=0?"+":"")+(Number(x.amount_cents)/100).toFixed(2)+" ETB",
        x.type,x.first_name || "Player",x.telegram_id
      ]);
      return ctx.reply(rows.length ? adminTable("💳 RECENT WALLET TRANSACTIONS",["AMOUNT","TYPE","PLAYER","TELEGRAM ID"],rows) : "No transactions yet.",{parse_mode:"HTML",reply_markup:adminMenu()});
    } catch(error) {
      console.error("Admin panel error:",error);
      return ctx.reply("❌ Could not load this Admin Panel section. Please try again.");
    }
  });
  bot.on("message:text", async (ctx,next) => {
    if (!isAdmin(ctx)) return next();
    const state = adminSteps.get(String(ctx.from.id));
    if (!state) return next();
    const value = ctx.message.text.trim();
    if (value.startsWith("/")) return next();
    if (state.kind === "user_lookup" || state.kind === "adjust_user") {
      if (!/^\\d{5,20}$/.test(value)) return ctx.reply("Enter a valid Telegram ID (5–20 digits):");
      const found = await pool.query("SELECT id,telegram_id,first_name,username,phone_number,wallet_cents,created_at FROM users WHERE telegram_id=$1",[value]);
      if (!found.rows[0]) {
        adminSteps.delete(String(ctx.from.id));
        return ctx.reply("❌ Player not found. Check the Telegram ID and try again.",{reply_markup:adminMenu()});
      }
      const u = found.rows[0];
      if (state.kind === "adjust_user") {
        state.userId = u.id;
        state.telegramId = u.telegram_id;
        state.playerName = u.first_name;
        state.kind = "adjust_amount";
        return ctx.reply("👤 "+(u.first_name || "Player")+" · "+u.telegram_id+
          "\\nCurrent Wallet: "+(Number(u.wallet_cents)/100).toFixed(2)+" ETB"+
          "\\n\\nEnter adjustment amount with + or - sign. Example: +100 or -25");
      }
      adminSteps.delete(String(ctx.from.id));
      const tx = await pool.query("SELECT type,amount_cents,note,created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY id DESC LIMIT 10",[u.id]);
      const history = tx.rows.map(t=>(Number(t.amount_cents)>=0?"+":"")+(Number(t.amount_cents)/100).toFixed(2)+" ETB · "+t.type+(t.note?" · "+t.note:""));
      return ctx.reply("👤 USER PROFILE\\nName: "+(u.first_name || "Player")+
        "\\nUsername: "+(u.username ? "@"+u.username : "Not set")+
        "\\n📱 Phone Number: "+maskPhone(u.phone_number)+
        "\\nTelegram ID: "+u.telegram_id+
        "\\nWallet: "+(Number(u.wallet_cents)/100).toFixed(2)+" ETB"+
        "\\nJoined: "+new Date(u.created_at).toLocaleString()+
        "\\n\\nRecent transactions:\\n"+(history.join("\\n") || "No transactions."),
        {reply_markup:new InlineKeyboard().text("👁 Show Phone Number","admin:phone:"+u.telegram_id).row().text("🔙 Admin Menu","admin:users")});
    }
    if (state.kind === "adjust_amount") {
      if (!/^[+-]\\d+(?:\\.\\d{1,2})?$/.test(value)) return ctx.reply("Use a signed amount, e.g. +100 or -25.50 ETB:");
      const cents = Math.round(Number(value)*100);
      if (!Number.isSafeInteger(cents) || cents === 0 || Math.abs(cents)>100000000) return ctx.reply("Amount must be between 0.01 and 1,000,000 ETB:");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const locked = await client.query("SELECT wallet_cents FROM users WHERE id=$1 FOR UPDATE",[state.userId]);
        if (!locked.rows[0]) throw new Error("Player account not found.");
        if (Number(locked.rows[0].wallet_cents)+cents<0) throw new Error("Adjustment rejected: Wallet cannot become negative.");
        await client.query("UPDATE users SET wallet_cents=wallet_cents+$1 WHERE id=$2",[cents,state.userId]);
        await client.query(
          "INSERT INTO wallet_transactions(user_id,type,amount_cents,reference,note) VALUES($1,'admin_adjustment',$2,$3,$4)",
          [state.userId,cents,"manual-adjust-"+Date.now()+"-"+ctx.from.id,"Manual adjustment by admin "+ctx.from.id]
        );
        await client.query("COMMIT");
        adminSteps.delete(String(ctx.from.id));
        const balance = (Number(locked.rows[0].wallet_cents)+cents)/100;
        return ctx.reply("✅ WALLET UPDATED\\nPlayer: "+state.playerName+" ("+state.telegramId+")"+
          "\\nAdjustment: "+(cents>0?"+":"")+(cents/100).toFixed(2)+" ETB"+
          "\\nNew Balance: "+balance.toFixed(2)+" ETB",
          {reply_markup:adminMenu()});
      } catch(error) {
        await client.query("ROLLBACK");
        adminSteps.delete(String(ctx.from.id));
        return ctx.reply("❌ "+error.message,{reply_markup:adminMenu()});
      } finally { client.release(); }
    }
  });
  bot.command("player", async ctx => {
    if (!isAdmin(ctx)) return ctx.reply("⛔ Admin access denied.");
    const telegramId = String(ctx.match || "").trim();
    if (!/^\\d{5,20}$/.test(telegramId)) return ctx.reply("Usage: /player TELEGRAM_ID");
    const result = await pool.query("SELECT id,telegram_id,first_name,username,phone_number,wallet_cents,created_at FROM users WHERE telegram_id=$1",[telegramId]);
    if (!result.rows[0]) return ctx.reply("Player not found.");
    const u = result.rows[0];
    const tx = await pool.query("SELECT type,amount_cents,note FROM wallet_transactions WHERE user_id=$1 ORDER BY id DESC LIMIT 10",[u.id]);
    return ctx.reply("👤 PLAYER DETAILS\nName: "+u.first_name+
      "\n📱 Phone Number: "+(u.phone_number || "Not shared")+
      "\nTelegram ID: "+u.telegram_id+
      "\nWallet: "+(Number(u.wallet_cents)/100).toFixed(2)+" ETB"+
      "\nJoined: "+new Date(u.created_at).toLocaleString()+
      "\n\nRecent transactions:\n"+(tx.rows.map(t=>(Number(t.amount_cents)>=0?"+":"")+(Number(t.amount_cents)/100).toFixed(2)+" ETB · "+t.type+(t.note?" · "+t.note:"")).join("\n") || "None"));
  });
  bot.command("pending", async ctx => {
    if (!ADMIN_ID || String(ctx.from.id)!==ADMIN_ID) return ctx.reply("⛔ Admin access denied.");
    const result = await pool.query("SELECT id,kind,method,amount_cents,payout_account,sender_reference,proof_file_id FROM payment_requests WHERE status='pending' ORDER BY id LIMIT 30");
    if (!result.rows.length) return ctx.reply("No pending payment requests.");
    const lines = result.rows.map(r => `#${r.id} ${r.kind.toUpperCase()} ${r.method} ${(Number(r.amount_cents)/100).toFixed(2)} ETB${r.payout_account?" → "+r.payout_account:""}${r.sender_reference?" Ref: "+r.sender_reference:""}${r.proof_file_id?" 📷 Screenshot attached":""}`);
    await ctx.reply(lines.join("\n"));
  });
  for (const [command,action,kind] of [
    ["approve_deposit","approve","deposit"],["reject_deposit","reject","deposit"],
    ["approve_withdrawal","approve","withdrawal"],["reject_withdrawal","reject","withdrawal"]
  ]) {
    bot.command(command, async ctx => {
      if (!ADMIN_ID || String(ctx.from.id)!==ADMIN_ID) return ctx.reply("⛔ Admin access denied.");
      const id = Number(ctx.match);
      if (!Number.isSafeInteger(id) || id<1) return ctx.reply(`Usage: /${command} REQUEST_ID`);
      try {
        const request = await pool.query("SELECT kind FROM payment_requests WHERE id=$1",[id]);
        if (!request.rows[0] || request.rows[0].kind!==kind) return ctx.reply("Request not found.");
        const reviewed = await reviewPayment(id,action,ctx.from.id);
        await ctx.reply(`Request #${id} ${action === "approve" ? "approved" : "rejected"} successfully.`);
      } catch(error) { await ctx.reply(error.message); }
    });
  }
  bot.callbackQuery(/^payment:(approve|reject):(\d+)$/, async ctx => {
    if (!ADMIN_ID || String(ctx.from.id)!==ADMIN_ID) {
      await ctx.answerCallbackQuery({text:"Admin access denied.",show_alert:true});
      return;
    }
    const match = ctx.callbackQuery.data.match(/^payment:(approve|reject):(\d+)$/);
    const action = match[1];
    const id = Number(match[2]);
    try {
      const request = await pool.query("SELECT kind,status FROM payment_requests WHERE id=$1",[id]);
      if (!request.rows[0] || !["deposit","withdrawal"].includes(request.rows[0].kind)) {
        await ctx.answerCallbackQuery({text:"Payment request not found.",show_alert:true});
        return;
      }
      if (request.rows[0].status !== "pending") {
        await ctx.answerCallbackQuery({text:"This request has already been reviewed.",show_alert:true});
        return;
      }
      await reviewPayment(id,action,ctx.from.id);
      const kindLabel = request.rows[0].kind === "withdrawal" ? "Withdrawal" : "Deposit";
      await ctx.answerCallbackQuery({text:kindLabel + (action === "approve" ? " approved." : " rejected.")});
      const statusText = "\\n\\n" + (action === "approve" ? "✅ APPROVED by admin" : "❌ REJECTED by admin");
      if (ctx.callbackQuery.message.caption) {
        await ctx.editMessageCaption({caption:ctx.callbackQuery.message.caption + statusText,reply_markup:{inline_keyboard:[]}});
      } else {
        await ctx.editMessageText(ctx.callbackQuery.message.text + statusText,{reply_markup:{inline_keyboard:[]}});
      }
      await ctx.reply(kindLabel + " request #" + id + " " + (action === "approve" ? "approved" : "rejected") + " successfully." + (request.rows[0].kind === "withdrawal" && action === "approve" ? " Remember to send the payout to the player's receiving account." : ""));
    } catch(error) {
      await ctx.answerCallbackQuery({text:error.message.slice(0,180),show_alert:true});
    }
  });
  bot.catch(err => console.error("Telegram bot error:",err));
  bot.start().catch(err => console.error("Telegram polling failed:",err));
} else {
  console.log("BOT_TOKEN is not set yet; Telegram bot is disabled.");
}

app.get("/", (req,res) => res.sendFile(require("path").join(__dirname,"..","public","index.html")));

const server = app.listen(PORT,"0.0.0.0",async () => {
  console.log(`Victor Bingo server running on port ${PORT}`);
  const connected = await testDbConnection();
  if (connected) {
    try {
      await migrateDatabase();
      await gameTick();
      await superGame.tick();
      setInterval(async () => {
        await gameTick();
        await superGame.tick();
        for (const socket of io.sockets.sockets.values()) {
          try {
            const state = await getGameState(socket.data.victorUser);
            socket.emit("game:state", state);
          } catch (error) {
            console.error("Socket state broadcast failed:", error.message);
          }
        }
      },1000);
    } catch(error) {
      console.error("Victor Bingo startup migration failed:",error.message);
    }
  }
});


// Authenticated real-time updates. Each player receives only their own Cartelas.
const io = new Server(server, {
  cors: { origin: true, methods: ["GET"] }
});

io.use(async (socket, next) => {
  try {
    const tg = verifyTelegramInitData(socket.handshake.auth?.initData || "");
    if (!tg?.id) return next(new Error("Telegram authentication required"));
    if (!allowUserRequest(tg.id)) return next(new Error("Too many connections. Please wait one minute and try again."));
    const result = await pool.query(
      "INSERT INTO users(telegram_id,first_name,username) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET first_name=EXCLUDED.first_name,username=EXCLUDED.username RETURNING id,telegram_id,first_name,username,phone_number",
      [String(tg.id), String(tg.first_name || "Player").slice(0,100), tg.username ? String(tg.username).slice(0,100) : null]
    );
    if (!result.rows[0].phone_number) return next(new Error("Please share your phone number with the Victor Bingo bot using /start before playing."));
    socket.data.victorUser = result.rows[0];
    next();
  } catch (error) {
    console.error("Socket authentication failed:", error.message);
    next(new Error("Could not authenticate Telegram user"));
  }
});

io.on("connection", async socket => {
  try {
    socket.emit("game:state", await getGameState(socket.data.victorUser));
  } catch (error) {
    console.error("Initial socket state failed:", error.message);
  }
});