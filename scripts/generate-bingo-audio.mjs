import { Communicate } from "edge-tts-universal";
import { mkdir, writeFile, stat, readdir } from "node:fs/promises";
import path from "node:path";

const OUT = path.resolve("public/audio/balls");
const VOICE = process.env.AMHARIC_TTS_VOICE || "am-ET-AmehaNeural";
const PAUSE_MS = 250;

const ones = ["", "አንድ", "ሁለት", "ሶስት", "አራት", "አምስት", "ስድስት", "ሰባት", "ስምንት", "ዘጠኝ"];
const tens = { 20: "ሃያ", 30: "ሰላሳ", 40: "አርባ", 50: "ሃምሳ", 60: "ስልሳ", 70: "ሰባ" };
const columns = [
  { key: "B", spoken: "ቢ", start: 1, end: 15 },
  { key: "I", spoken: "አይ", start: 16, end: 30 },
  { key: "N", spoken: "ኤን", start: 31, end: 45 },
  { key: "G", spoken: "ጂ", start: 46, end: 60 },
  { key: "O", spoken: "ኦ", start: 61, end: 75 },
];

function amharicNumber(n) {
  if (n <= 9) return ones[n];
  if (n === 10) return "አስር";
  if (n < 20) return "አስራ " + ones[n - 10];
  const base = Math.floor(n / 10) * 10;
  return tens[base] + (n % 10 ? " " + ones[n % 10] : "");
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function saveSpeech(text, filename) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log(`Generating ${filename} (attempt ${attempt}/3) with ${VOICE}...`);
      const communicate = new Communicate(text, {
        voice: VOICE,
        rate: "-12%",
        volume: "+0%",
        pitch: "-2Hz",
        connectionTimeout: 20000,
      });
      const chunks = [];
      for await (const chunk of communicate.stream()) {
        if (chunk.type === "audio" && chunk.data?.length) chunks.push(Buffer.from(chunk.data));
      }
      const audio = Buffer.concat(chunks);
      if (audio.length < 1000) {
        throw new Error(`No usable audio for ${filename}; received ${audio.length} bytes`);
      }
      await writeFile(path.join(OUT, filename), audio);
      const saved = await stat(path.join(OUT, filename));
      console.log(`Saved ${filename}: ${saved.size} bytes`);
      return;
    } catch (error) {
      lastError = error;
      console.error(`Attempt ${attempt} failed for ${filename}:`, error?.message || error);
      if (attempt < 3) await wait(1500 * attempt);
    }
  }
  throw new Error(`Failed to generate ${filename} after 3 attempts: ${lastError?.message || lastError}`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  let generated = 0;
  for (const col of columns) {
    await saveSpeech(col.spoken, col.key + ".mp3");
    generated++;
    await wait(PAUSE_MS);
    for (let n = col.start; n <= col.end; n++) {
      await saveSpeech(col.spoken + " " + amharicNumber(n), col.key + n + ".mp3");
      generated++;
      await wait(PAUSE_MS);
    }
  }
  const files = (await readdir(OUT)).filter(name => name.endsWith(".mp3"));
  if (generated !== 80 || files.length !== 80) {
    throw new Error(`Expected exactly 80 MP3s; generated=${generated}, found=${files.length}`);
  }
  console.log(`SUCCESS: verified ${files.length} MP3 files. Voice: ${VOICE}`);
}
// Keep Node's event loop alive while the TTS WebSocket is waiting for audio.
const keepAlive = setInterval(() => {}, 1000);
try {
  await main();
} catch (error) {
  console.error("Amharic audio generation FAILED:", error);
  process.exitCode = 1;
} finally {
  clearInterval(keepAlive);
}