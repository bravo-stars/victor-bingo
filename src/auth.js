const crypto = require("crypto");
const { pool } = require("./db");

// Telegram initData is the identity proof; never trust a user object sent separately.
function verifyTelegramInitData(initData) {
  const token = process.env.BOT_TOKEN;
  if (!token || typeof initData !== "string" || !initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const entries = [...params.entries()];
  // Duplicate keys can create parser/signature ambiguity.
  if (new Set(entries.map(([key]) => key)).size !== entries.length) return null;
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(token).digest();
  const expected = crypto.createHmac("sha256", secret).update(dataCheckString).digest();
  const actual = Buffer.from(hash, "hex");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  const authDate = Number(params.get("auth_date") || 0);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate <= 0 || now - authDate > 86400 || authDate > now + 60) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) return null;
    return user;
  } catch {
    return null;
  }
}

// Per-Telegram-account request throttle for authenticated Mini App APIs.
// This is intentionally process-local and supplements (not replaces) server-side checks.
const requestWindows = new Map();
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 120;
function allowUserRequest(userId) {
  const now = Date.now();
  let entry = requestWindows.get(String(userId));
  if (!entry || now - entry.startedAt >= WINDOW_MS) {
    entry = { startedAt: now, count: 0 };
    requestWindows.set(String(userId), entry);
  }
  entry.count += 1;
  if (requestWindows.size > 5000) {
    for (const [key, value] of requestWindows) {
      if (now - value.startedAt >= WINDOW_MS) requestWindows.delete(key);
    }
  }
  return entry.count <= MAX_REQUESTS_PER_WINDOW;
}

async function requireTelegramUser(req, res, next) {
  try {
    const tg = verifyTelegramInitData(req.get("X-Telegram-Init-Data") || "");
    if (!tg?.id) return res.status(401).json({ error: "Open the Mini App from the Victor Bingo Telegram bot." });
    if (!allowUserRequest(tg.id)) {
      res.set("Retry-After", "60");
      return res.status(429).json({ error: "Too many requests. Please wait one minute and try again." });
    }
    const result = await pool.query(
      "INSERT INTO users(telegram_id,first_name,username) VALUES($1,$2,$3) ON CONFLICT(telegram_id) DO UPDATE SET first_name=EXCLUDED.first_name,username=EXCLUDED.username RETURNING id,telegram_id,first_name,username,phone_number",
      [String(tg.id), String(tg.first_name || "Player").slice(0, 100), tg.username ? String(tg.username).slice(0, 100) : null]
    );
    if (!result.rows[0].phone_number) {
      return res.status(403).json({ error: "Please share your phone number with the Victor Bingo bot using /start before playing." });
    }
    req.victorUser = result.rows[0];
    return next();
  } catch (error) {
    console.error("Telegram auth failed:", error.message);
    return res.status(500).json({ error: "Authentication service error." });
  }
}

module.exports = { requireTelegramUser, verifyTelegramInitData, allowUserRequest };