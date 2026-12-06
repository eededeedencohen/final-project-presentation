/* ============================================================
   ציר הזמן של "ההצגה המודרכת": מחבר את התסריט (script.js) לשקפים
   ולהקלטות (timings.json) לרשימה שטוחה אחת של קטעים, לפי סדר
   המצגת. מכאן הנגן יודע מה לומר, מתי ללחוץ ולאן להצביע.
   ============================================================ */
import { NARRATION } from "./script.js";
import timings from "./timings.json";
import { anchorToken, audioKey, parseText } from "./parse.js";

/* קטע בלי הקלטה (טקסט ששונה ועוד לא הוקלט) מתנגן "אילם" בקצב משוער */
const SECONDS_PER_CHAR = 0.09;

/* השהיות ברירת מחדל (מילי-שניות) — גם הנגן וגם חישוב משך ההצגה */
export const PACE = {
  slideLead: 1150 /* שקף עלה → מתחילים לדבר */,
  seekLead: 650 /* קפיצה ידנית לשקף אחר */,
  clickLead: 420 /* לחיצה → מתחילים לדבר, תוך כדי האנימציה */,
  sameLead: 140 /* משפט נוסף באותו מצב מסך */,
  tail: 380 /* נשימה אחרי משפט */,
  slideTail: 780 /* נשימה לפני מעבר שקף */,
  stepDwell: 1900 /* חבילה מסיימת לנסוע לפני הלחיצה הבאה */,
};

const SUB_MAX = 78; /* אורך שורת כתובית */

/** חלוקת קטע לשורות כתובית בנקודות עצירה טבעיות */
function phrasesOf(tokens) {
  const out = [];
  let start = 0;
  let len = 0;
  for (let i = 0; i < tokens.length; i++) {
    const d = tokens[i].d;
    len += d.length + 1;
    const last = i === tokens.length - 1;
    const hard = /[.?!:;…]["')]?$/.test(d);
    const soft = d === "-" || /,["')]?$/.test(d);
    const nextLen = last ? 0 : tokens[i + 1].d.length + 1;
    if (
      last ||
      (hard && len >= 18) ||
      (soft && len >= 42) ||
      len + nextLen > SUB_MAX
    ) {
      out.push([start, i + 1]);
      start = i + 1;
      len = 0;
    }
  }
  /* זנב קצרצר מצטרף לשורה שלפניו */
  for (let i = out.length - 1; i > 0; i--) {
    const [a, b] = out[i];
    const size = tokens.slice(a, b).reduce((n, t) => n + t.d.length + 1, 0);
    const prev = tokens
      .slice(out[i - 1][0], out[i - 1][1])
      .reduce((n, t) => n + t.d.length + 1, 0);
    if (size < 14 && prev + size <= SUB_MAX + 14) {
      out[i - 1][1] = b;
      out.splice(i, 1);
    }
  }
  return out;
}

export function buildTimeline(slides) {
  const base = import.meta.env.BASE_URL || "./";
  const flat = [];
  slides.forEach((slide, slideIndex) => {
    const list = NARRATION[slide.id] || [];
    const steps = slide.Component.steps || 0;
    let step = 0;
    list.forEach((seg, n) => {
      const { tokens, say } = parseText(seg.text);
      const key = audioKey(say);
      const rec = timings.segs?.[key];
      const dur = rec ? rec.d : Math.max(1.2, say.length * SECONDS_PER_CHAR);
      const words = tokens.map((t, i) => {
        if (rec) return [rec.w[i * 2], rec.w[i * 2 + 1]];
        const r = t.r || [0, 0];
        return [(r[0] / say.length) * dur, (r[1] / say.length) * dur];
      });
      const entryStep = seg.step ?? step;
      step = entryStep;
      const cues = (seg.cues || [])
        .map((c) => {
          const ti = anchorToken(tokens, c.at);
          return { time: ti >= 0 ? words[ti][0] : 0, step: c.step, spot: c.spot };
        })
        .sort((a, b) => a.time - b.time);
      for (const c of cues) if (c.step != null) step = c.step;
      flat.push({
        slideIndex,
        slideId: slide.id,
        label: slide.label,
        n,
        of: list.length,
        steps,
        tokens,
        words,
        phrases: phrasesOf(tokens),
        key,
        src: rec ? `${base}narration/${key}.mp3` : null,
        dur,
        entryStep,
        exitStep: step,
        spot: seg.spot || null,
        cues,
        lead: seg.lead,
        tail: seg.tail,
      });
    });
  });

  /* זמן התחלה נומינלי לכל קטע — לפס ההתקדמות ולשעון */
  let t = 0;
  flat.forEach((seg, k) => {
    const prev = flat[k - 1];
    const newSlide = !prev || prev.slideIndex !== seg.slideIndex;
    const clicked = prev && !newSlide && prev.exitStep !== seg.entryStep;
    const lead =
      seg.lead ??
      (newSlide ? PACE.slideLead : clicked ? PACE.clickLead : PACE.sameLead);
    seg.at = t + lead / 1000;
    const next = flat[k + 1];
    const tail =
      seg.tail ??
      (next && next.slideIndex !== seg.slideIndex ? PACE.slideTail : PACE.tail);
    t = seg.at + seg.dur + tail / 1000;
  });

  const firstOfSlide = new Map();
  flat.forEach((seg, k) => {
    if (!firstOfSlide.has(seg.slideIndex)) firstOfSlide.set(seg.slideIndex, k);
  });

  return { flat, total: t, firstOfSlide };
}
