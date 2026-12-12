import { EdgeTTS } from "edge-tts-universal";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const OUT = path.resolve("public/audio/balls");
const VOICE = process.env.AMHARIC_TTS_VOICE || "am-ET-AmehaNeural";
const PAUSE_MS = 500;

const ones = ["", "አንድ", "ሁለት", "ሶስት", "አራት", "አምስት", "ስድስት", "ሰባት", "ስምንት", "ዘጠኝ"];
const tens = { 20: "ሃያ", 30: "ሰላሳ", 40: "አርባ", 50: "ሃምሳ", 60: "ስልሳ", 70: "ሰባ" };
const letters = [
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
  const tts = new EdgeTTS(text, VOICE, {
    rate: "-12%",
    volume: "+0%",
    pitch: "-2Hz",
  });
  const result = await tts.synthesize();
  const bytes = Buffer.from(await result.audio.arrayBuffer());
  if (!bytes.length) throw new Error("Empty audio generated for " + filename);
  await writeFile(path.join(OUT, filename), bytes);
  console.log("Saved", filename, "(" + bytes.length + " bytes)");
}

async function main() {
  await mkdir(OUT, { recursive: true });
  let generated = 0;

  // Five clear letter introductions, plus all 75 numbered calls = 80 MP3s.
  for (const column of letters) {
    await saveSpeech(column.spoken, column.key + ".mp3");
    generated++;
    await wait(PAUSE_MS);

    for (let n = column.start; n <= column.end; n++) {
      await saveSpeech(column.spoken + " " + amharicNumber(n), column.key + n + ".mp3");
      generated++;
      await wait(PAUSE_MS);
    }
  }

  if (generated !== 80) throw new Error("Expected 80 MP3 files; generated " + generated);
  console.log("Done: " + generated + " Amharic MP3 files in " + OUT);
  console.log("Voice: " + VOICE);
}

main().catch(error => {
  console.error("Audio generation failed:", error);
  process.exitCode = 1;
});
