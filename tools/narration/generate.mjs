/* ============================================================
   הקלטת הקריינות של "ההצגה המודרכת" ב-ElevenLabs.

   קורא את src/narration/script.js, ולכל קטע שעוד לא הוקלט שולח את
   הטקסט ל-ElevenLabs (עם חותמות זמן לכל תו), שומר את ה-mp3 תחת
   public/narration/ ואת זמני המילים ב-src/narration/timings.json.
   שם הקובץ הוא גיבוב של (קול + מודל + טקסט) — לכן הרצה חוזרת
   מקליטה רק מה שהשתנה, והקלטות שכבר לא בשימוש נמחקות.

     npm run narration              הקלטת מה שחסר
     npm run narration -- --dry     רק ספירה (לא עולה כלום)

   המפתח נלקח מ---key-file=<קובץ env>, ממשתנה הסביבה
   ELEVEN_LABS_API_KEY, או מ-.env.local / config.env בשורש הפרויקט
   (שניהם ב-.gitignore). המפתח לעולם לא מגיע לדפדפן.
   ============================================================ */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NARRATION } from "../../src/narration/script.js";
import {
  VOICE,
  anchorToken,
  audioKey,
  parseText,
} from "../../src/narration/parse.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AUDIO_DIR = path.join(root, "public", "narration");
const TIMINGS = path.join(root, "src", "narration", "timings.json");
const FORMAT = "mp3_44100_128";
const BITRATE = 128000;

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const keyFileArg = args.find((a) => a.startsWith("--key-file="));

function readKey() {
  const files = [
    keyFileArg && keyFileArg.slice("--key-file=".length),
    path.join(root, ".env.local"),
    path.join(root, "config.env"),
  ].filter(Boolean);
  for (const f of files) {
    try {
      const m = fs
        .readFileSync(f, "utf8")
        .match(/^\s*ELEVEN_LABS_API_KEY\s*=\s*(.+?)\s*$/m);
      if (m) return m[1].replace(/^["']|["']$/g, "");
    } catch {
      /* הקובץ לא קיים — ממשיכים לבא */
    }
  }
  return process.env.ELEVEN_LABS_API_KEY || null;
}

/* ---------- איסוף הקטעים + בדיקת תקינות התסריט ---------- */
const segs = [];
let problems = 0;
for (const [slideId, list] of Object.entries(NARRATION)) {
  let step = 0;
  list.forEach((seg, n) => {
    const where = `${slideId}[${n}]`;
    const parsed = parseText(seg.text);
    if (!parsed.say) {
      console.error(`✗ ${where}: טקסט ריק`);
      problems++;
    }
    if (seg.step != null) {
      if (seg.step < step) {
        console.error(`✗ ${where}: step ${seg.step} קטן מהשלב הקודם (${step})`);
        problems++;
      }
      step = seg.step;
    }
    for (const cue of seg.cues || []) {
      if (anchorToken(parsed.tokens, cue.at) < 0) {
        console.error(`✗ ${where}: העוגן "${cue.at}" לא נמצא בטקסט`);
        problems++;
      }
      if (cue.step != null) {
        if (cue.step < step) {
          console.error(`✗ ${where}: cue step ${cue.step} הולך אחורה`);
          problems++;
        }
        step = cue.step;
      }
    }
    segs.push({ where, ...parsed, key: audioKey(parsed.say) });
  });
}
if (problems) process.exit(1);

let timings = { voice: VOICE, format: FORMAT, segs: {} };
try {
  const old = JSON.parse(fs.readFileSync(TIMINGS, "utf8"));
  if (old.voice?.id === VOICE.id && old.voice?.model === VOICE.model) {
    timings.segs = old.segs || {};
  }
} catch {
  /* אין עדיין קובץ זמנים */
}

const fileOf = (key) => path.join(AUDIO_DIR, `${key}.mp3`);
const unique = [...new Map(segs.map((s) => [s.key, s])).values()];
const jobs = unique.filter(
  (s) => !timings.segs[s.key] || !fs.existsSync(fileOf(s.key)),
);
const chars = jobs.reduce((n, j) => n + j.say.length, 0);
console.log(
  `${segs.length} קטעים (${unique.length} ייחודיים) · חסרות ${jobs.length} הקלטות · ${chars} תווים`,
);

/* ---------- הקלטה ---------- */
async function synthesize(key, say) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${VOICE.id}/with-timestamps?output_format=${FORMAT}`,
      {
        method: "POST",
        headers: { "xi-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({
          text: say,
          model_id: VOICE.model,
          language_code: "he",
        }),
      },
    );
    if (r.ok) return r.json();
    if ((r.status === 429 || r.status >= 500) && attempt < 4) {
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      continue;
    }
    throw new Error(`ElevenLabs ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

const round = (n) => Math.round(n * 100) / 100;

/** זמני התחלה/סיום לכל מילה מתוך חותמות הזמן של התווים */
function wordTimes(seg, alignment, dur) {
  const a = alignment || {};
  const starts = a.character_start_times_seconds || [];
  const ends = a.character_end_times_seconds || [];
  const exact = (a.characters || []).join("") === seg.say;
  const out = [];
  let last = 0;
  for (const t of seg.tokens) {
    if (!t.r) {
      out.push(round(last), round(last));
      continue;
    }
    let s;
    let e;
    if (exact) {
      s = starts[t.r[0]];
      e = ends[t.r[1] - 1];
    } else {
      /* הטקסט נורמל בצד השרת — מחלקים את הזמן יחסית לאורך */
      s = (t.r[0] / seg.say.length) * dur;
      e = (t.r[1] / seg.say.length) * dur;
    }
    out.push(round(s), round(e));
    last = e;
  }
  return { w: out, exact };
}

if (!dry && jobs.length) {
  const key = readKey();
  if (!key) {
    console.error(
      "לא נמצא ELEVEN_LABS_API_KEY (--key-file=..., משתנה סביבה, .env.local או config.env)",
    );
    process.exit(1);
  }
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  let done = 0;
  let failed = 0;
  const queue = [...jobs];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        const res = await synthesize(key, job.say);
        const buf = Buffer.from(res.audio_base64, "base64");
        fs.writeFileSync(fileOf(job.key), buf);
        const dur = (buf.length * 8) / BITRATE;
        const { w, exact } = wordTimes(job, res.alignment, dur);
        timings.segs[job.key] = { d: round(dur), w };
        if (!exact) console.warn(`! ${job.where}: יישור משוער (הטקסט נורמל)`);
      } catch (e) {
        failed++;
        console.error(`✗ ${job.where}: ${e.message}`);
      }
      if (++done % 10 === 0) console.log(`  ${done}/${jobs.length}...`);
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  console.log(`הוקלטו ${done - failed}, נכשלו ${failed}`);
  if (failed) process.exitCode = 1;
}

/* ---------- ניקוי: רק מה שהתסריט הנוכחי צריך ---------- */
if (!dry) {
  const used = new Set(unique.map((s) => s.key));
  for (const k of Object.keys(timings.segs)) {
    if (!used.has(k)) delete timings.segs[k];
  }
  if (fs.existsSync(AUDIO_DIR)) {
    for (const f of fs.readdirSync(AUDIO_DIR)) {
      if (f.endsWith(".mp3") && !used.has(f.slice(0, -4))) {
        fs.unlinkSync(path.join(AUDIO_DIR, f));
      }
    }
  }
  /* סדר קבוע לפי התסריט — diff נקי ב-git */
  const ordered = {};
  for (const s of unique) {
    if (timings.segs[s.key]) ordered[s.key] = timings.segs[s.key];
  }
  timings.segs = ordered;
  fs.writeFileSync(
    TIMINGS,
    JSON.stringify(timings).replace(/("[0-9a-f]{16}":)/g, "\n$1") + "\n",
  );
  const total = Object.values(ordered).reduce((n, s) => n + s.d, 0);
  console.log(
    `סה"כ ${Object.keys(ordered).length} הקלטות · ${Math.floor(total / 60)}:${String(Math.round(total % 60)).padStart(2, "0")} דקות דיבור`,
  );
}
