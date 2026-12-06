/* ============================================================
   פענוח טקסט קריינות — משותף לאפליקציה (דפדפן) ולכלי ההקלטה
   (Node), כדי ששניהם יסכימו תמיד איזה קובץ שמע שייך לאיזה משפט
   ואיזו מילה נאמרת באיזה רגע.

   תחביר הטקסט ב-script.js:
     **מודגש**          מילים מודגשות בכתוביות (לא משפיע על הקול)
     {מוצג|נאמר}        מה שרואים בכתובית מול מה שהקריין אומר
                        (למשל {5.40|חמש ארבעים}); {...|} = מוצג בלבד
   ============================================================ */

/** טקסט → מילים לתצוגה + המחרוזת שנשלחת לקריין + טווח התווים של כל מילה בה */
export function parseText(text) {
  const tokens = [];
  let d = "";
  let s = "";
  let bold = false;
  let tokenBold = false;
  const flush = () => {
    if (d || s) tokens.push({ d, s: s.trim(), b: tokenBold });
    d = "";
    s = "";
    tokenBold = false;
  };
  const src = String(text || "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "*" && src[i + 1] === "*") {
      bold = !bold;
      i++;
      continue;
    }
    if (ch === "{") {
      const end = src.indexOf("}", i);
      const [shown, said = ""] = src.slice(i + 1, end).split("|");
      d += shown;
      s += said;
      if (bold) tokenBold = true;
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    d += ch;
    s += ch;
    if (bold) tokenBold = true;
  }
  flush();

  let say = "";
  for (const t of tokens) {
    if (!t.s) {
      t.r = null; /* מילה שמוצגת בלבד — אין לה תווים בקול */
      continue;
    }
    if (say) say += " ";
    t.r = [say.length, say.length + t.s.length];
    say += t.s;
  }
  return { tokens, say, plain: tokens.map((t) => t.d).join(" ") };
}

/** אינדקס המילה שבה מתחיל העוגן (מחרוזת מתוך הטקסט המוצג); -1 אם לא נמצא */
export function anchorToken(tokens, anchor) {
  const plain = tokens.map((t) => t.d).join(" ");
  const at = plain.indexOf(anchor);
  if (at < 0) return -1;
  let pos = 0;
  for (let i = 0; i < tokens.length; i++) {
    const end = pos + tokens[i].d.length;
    if (at <= end && at >= pos) return i;
    if (at < pos) return i;
    pos = end + 1;
  }
  return tokens.length - 1;
}

/** גיבוב קצר ומהיר (cyrb53) → 16 תווי hex. שם קובץ השמע של משפט */
export function hashText(str) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

/** הקול והמודל — חלק ממפתח הקובץ, כך שהחלפת קול מקליטה הכול מחדש */
export const VOICE = {
  id: "l7Q9rbdCC6j3J5dNlOOg",
  name: "Itamar",
  model: "eleven_v4",
};

export const audioKey = (say) =>
  hashText(`${VOICE.id}|${VOICE.model}|${say}`);
