import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PACE, buildTimeline } from "../../narration/index.js";
import "./styles.css";

/* ============================================================
   Narrator — "הצגה מודרכת": המצגת מציגה את עצמה כאילו מציג אחר
   עומד מולה. קריין (ElevenLabs, הוקלט מראש) אומר את הטקסט של
   פתקי הדובר, השקפים והלחיצות מתקדמים לבד ברגע הנכון, מצביע
   לייזר מקיף את מה שמדברים עליו, וכתובית מסמנת מילה-מילה.

   נועד ללמידה: רואים ושומעים בדיוק מה אומרים, מתי לוחצים ולאן
   מסתכלים. ?narrate בכתובת מפעיל את המצב עם טעינת העמוד;
   ?narrate=rec הוא מצב הקלטה לסרטון (tools/narration/record.py).
   ============================================================ */

const REC = /[?&]narrate=rec\b/.test(window.location.search);
const RATES = [0.75, 1, 1.25, 1.5];

const log = (entry) => {
  if (!REC) return;
  (window.__narLog ||= []).push({ ...entry, t: Date.now() });
};

/* "קליק" עכבר קצר — כדי לשמוע מתי המציג לוחץ */
let audioCtx = null;
function clickSound() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(1900, now);
    osc.frequency.exponentialRampToValueAtTime(700, now + 0.045);
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.07);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.08);
  } catch {
    /* אין WebAudio — מוותרים על הצליל */
  }
}

/* ---------- המנוע: מכונת מצבים קטנה מחוץ ל-React ----------
   לכל קטע שלושה שלבים: lead (לחיצה/כניסת שקף ← רגע לפני הדיבור),
   speak (השמע מתנגן; מילים ו-cues לפי השעון שלו), tail (נשימה).
   כל הזמנים נצברים רק בזמן ניגון — לכן השהיה עוצרת הכול במקום. */
class Engine {
  constructor(timeline, ui, jumpRef) {
    this.tl = timeline;
    this.flat = timeline.flat;
    this.ui = ui;
    this.jumpRef = jumpRef;
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.warm = new Audio(); /* מקדים-טוען את הקטע הבא */
    this.warm.preload = "auto";
    this.k = -1;
    this.phase = "idle";
    this.t = 0;
    this.simT = 0;
    this.fired = 0;
    this.word = -1;
    this.playing = false;
    this.rate = 1;
    this.loop = false;
    this.useAudio = false;
    this.clock = 0;
    this.lastClick = -1e9;
    this.deck = { index: 0, step: 0 };
    this.last = performance.now();
    this.onEnded = () => {
      if (this.phase === "speak" && this.useAudio) this.toTail();
    };
    this.onError = () => {
      /* קובץ חסר/פגום — ממשיכים "אילם" מאותה נקודה */
      if (this.phase === "speak" && this.useAudio) {
        this.simT = this.audio.currentTime || 0;
        this.useAudio = false;
      }
    };
    this.audio.addEventListener("ended", this.onEnded);
    this.audio.addEventListener("error", this.onError);
    this.timer = setInterval(() => this.tick(), 33);
  }

  destroy() {
    clearInterval(this.timer);
    this.audio.removeEventListener("ended", this.onEnded);
    this.audio.removeEventListener("error", this.onError);
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.warm.removeAttribute("src");
    this.phase = "idle";
  }

  go(index, step, opts) {
    this.deck = { index, step };
    this.jumpRef.current(index, step, opts);
  }

  click(kind) {
    this.lastClick = this.clock;
    this.ui.click(kind, this.deck.index);
    log({ type: "click", kind });
    if (!REC) clickSound();
  }

  start(k, replay) {
    this.playing = true;
    this.ui.playing(true);
    /* replay: השקף נכנס מחדש עם הנפשת הכניסה שלו, כמו בתחילת הרצאה */
    if (replay) this.go(this.flat[k].slideIndex, 0, { replay: true });
    this.enter(k, false, replay ? PACE.slideLead : 500);
  }

  enter(k, natural, leadOverride) {
    const seg = this.flat[k];
    this.audio.pause();
    this.k = k;
    this.phase = "lead";
    this.t = 0;
    this.simT = 0;
    this.fired = 0;
    this.word = -1;
    let lead;
    if (this.deck.index !== seg.slideIndex) {
      this.go(seg.slideIndex, seg.entryStep);
      lead = natural ? PACE.slideLead : PACE.seekLead;
      if (natural) this.click("slide");
    } else if (this.deck.step !== seg.entryStep) {
      const forward = seg.entryStep > this.deck.step;
      this.go(seg.slideIndex, seg.entryStep);
      lead = seg.lead ?? PACE.clickLead;
      if (natural && forward) this.click("step");
    } else {
      lead = seg.lead ?? PACE.sameLead;
    }
    this.leadMs = leadOverride ?? lead;
    this.useAudio = !REC && Boolean(seg.src);
    if (this.useAudio) {
      this.audio.src = seg.src;
      this.audio.load();
      const next = this.flat[k + 1];
      if (next?.src) {
        this.warm.src = next.src;
        this.warm.load();
      }
    }
    this.ui.seg(k);
    this.ui.phase("lead");
    this.ui.word(-1);
    this.ui.spot(seg.spot);
    this.ui.clock(seg.at);
  }

  speak() {
    const seg = this.flat[this.k];
    this.phase = "speak";
    this.ui.phase("speak");
    log({ type: "seg", key: seg.key, k: this.k, slide: seg.slideIndex });
    if (this.useAudio) this.playAudio(true);
  }

  playAudio(fromStart) {
    this.audio.playbackRate = this.rate;
    if (fromStart) this.audio.currentTime = 0;
    const p = this.audio.play();
    p?.catch((e) => {
      if (e.name === "NotAllowedError") {
        /* הדפדפן דורש לחיצה לפני שמע — ממתינים למשתמש */
        this.pause();
        this.ui.blocked(true);
      } else if (e.name !== "AbortError" && this.phase === "speak") {
        this.onError();
      }
    });
  }

  fire(seg, cue) {
    if (cue.step != null && cue.step !== this.deck.step) {
      this.go(seg.slideIndex, cue.step);
      this.click("step");
    }
    if (cue.spot !== undefined) this.ui.spot(cue.spot);
  }

  progress(seg, t) {
    while (this.fired < seg.cues.length && seg.cues[this.fired].time <= t + 0.04) {
      this.fire(seg, seg.cues[this.fired++]);
    }
    let w = this.word;
    while (w + 1 < seg.words.length && seg.words[w + 1][0] <= t) w++;
    if (w !== this.word) {
      this.word = w;
      this.ui.word(w);
      this.ui.clock(seg.at + t);
    }
  }

  toTail() {
    const seg = this.flat[this.k];
    while (this.fired < seg.cues.length) this.fire(seg, seg.cues[this.fired++]);
    const next = this.flat[this.k + 1];
    this.phase = "tail";
    this.t = 0;
    this.tailMs =
      seg.tail ??
      (next && next.slideIndex !== seg.slideIndex ? PACE.slideTail : PACE.tail);
    this.word = seg.tokens.length;
    this.ui.word(seg.tokens.length);
    this.ui.phase("tail");
    this.ui.clock(seg.at + seg.dur);
  }

  advance() {
    const seg = this.flat[this.k];
    const next = this.flat[this.k + 1];
    const leaving = !next || next.slideIndex !== seg.slideIndex;
    if (this.loop && leaving) {
      this.go(seg.slideIndex, 0, { replay: true });
      this.enter(this.tl.firstOfSlide.get(seg.slideIndex), false, PACE.slideLead);
      return;
    }
    if (!next) {
      this.phase = "ended";
      this.playing = false;
      this.ui.phase("ended");
      this.ui.playing(false);
      this.ui.spot(null);
      log({ type: "end" });
      return;
    }
    this.enter(this.k + 1, true);
  }

  tick() {
    const now = performance.now();
    const dt = Math.min(1500, now - this.last);
    this.last = now;
    if (!this.playing || this.phase === "idle" || this.phase === "ended") return;
    const scaled = dt * this.rate;
    this.clock += scaled;
    const seg = this.flat[this.k];
    if (this.phase === "lead") {
      this.t += scaled;
      if (this.t >= this.leadMs) this.speak();
    } else if (this.phase === "speak") {
      let t;
      if (this.useAudio) {
        t = this.audio.currentTime;
      } else {
        this.simT += scaled / 1000;
        t = this.simT;
      }
      this.progress(seg, t);
      if (!this.useAudio && t >= seg.dur) this.toTail();
    } else if (this.phase === "tail") {
      this.t += scaled;
      /* בשקפי האנימציה נותנים לחבילה לסיים לנסוע לפני הלחיצה הבאה */
      const dwell = seg.steps ? PACE.stepDwell - (this.clock - this.lastClick) : 0;
      if (this.t >= Math.max(this.tailMs, dwell)) this.advance();
    }
  }

  pause() {
    this.playing = false;
    this.audio.pause();
    this.ui.playing(false);
  }

  resume() {
    if (this.phase === "ended") {
      this.start(0, true);
      return;
    }
    this.playing = true;
    this.ui.playing(true);
    this.ui.blocked(false);
    if (this.phase === "speak" && this.useAudio) this.playAudio(false);
  }

  toggle() {
    if (this.playing) this.pause();
    else this.resume();
  }

  seek(k) {
    const target = Math.max(0, Math.min(this.flat.length - 1, k));
    if (this.phase === "ended") {
      this.playing = true;
      this.ui.playing(true);
    }
    this.enter(target, false);
  }

  seekSlide(dir) {
    const cur = this.flat[this.k]?.slideIndex ?? 0;
    const keys = [...this.tl.firstOfSlide.keys()];
    const pos = keys.indexOf(cur) + dir;
    if (pos < 0 || pos >= keys.length) return;
    this.seek(this.tl.firstOfSlide.get(keys[pos]));
  }

  setRate(rate) {
    this.rate = rate;
    this.audio.playbackRate = rate;
  }
}

const mmss = (sec) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const ringPath = ([cx, cy, rx, ry]) =>
  `M ${cx} ${cy - ry} A ${rx} ${ry} 0 1 1 ${cx} ${cy + ry} A ${rx} ${ry} 0 1 1 ${cx} ${cy - ry}`;

const Ico = ({ d, fill }) => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path
      d={d}
      fill={fill ? "currentColor" : "none"}
      stroke={fill ? "none" : "currentColor"}
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const MouseIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" className="nar-mouse">
    <rect
      x="6.5"
      y="2.5"
      width="11"
      height="19"
      rx="5.5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
    />
    <path d="M12 2.5v7.2H6.5V8a5.5 5.5 0 0 1 5.5-5.5Z" fill="currentColor" />
  </svg>
);

export default function Narrator({
  slides,
  index,
  step,
  jump,
  stageHost,
  onSubs,
  onExit,
}) {
  const timeline = useMemo(() => buildTimeline(slides), [slides]);
  const { flat, total, firstOfSlide } = timeline;

  const [k, setK] = useState(-1);
  const [phase, setPhase] = useState("idle");
  const [word, setWord] = useState(-1);
  const [spot, setSpot] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [rate, setRate] = useState(1);
  const [subs, setSubs] = useState(true);
  const [loop, setLoop] = useState(false);
  const [click, setClick] = useState({ id: 0, kind: null, slide: -1 });
  const [clock, setClock] = useState(0);
  const [uiOn, setUiOn] = useState(true);

  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  const engineRef = useRef(null);
  const deckRef = useRef({ index, step });
  deckRef.current = { index, step };
  const startIndexRef = useRef(index);
  const hideTimer = useRef(0);

  /* --- יצירת המנוע והתחלה מהשקף הנוכחי --- */
  useEffect(() => {
    const ui = {
      seg: setK,
      phase: setPhase,
      word: setWord,
      spot: setSpot,
      playing: setPlaying,
      blocked: setBlocked,
      clock: setClock,
      click: (kind, slide) =>
        setClick((c) => ({ id: c.id + 1, kind, slide })),
    };
    const engine = new Engine(timeline, ui, jumpRef);
    engine.deck = deckRef.current;
    engineRef.current = engine;
    const begin = () => {
      const from = REC ? 0 : startIndexRef.current;
      const keys = [...firstOfSlide.keys()];
      const slide = keys.find((s) => s >= from) ?? keys[0];
      engine.start(firstOfSlide.get(slide) ?? 0, REC);
    };
    let poll = 0;
    if (REC) {
      /* בהקלטה — כלי ההקלטה מחליט מתי מתחילים */
      window.__narStart = begin;
      window.__narTimeline = {
        total,
        segs: flat.map((s) => ({
          key: s.key,
          dur: s.dur,
          slide: s.slideIndex,
          label: s.label,
        })),
      };
    } else if (document.querySelector(".preloader")) {
      poll = setInterval(() => {
        if (document.querySelector(".preloader")) return;
        clearInterval(poll);
        begin();
      }, 120);
    } else {
      begin();
    }
    return () => {
      clearInterval(poll);
      engine.destroy();
      engineRef.current = null;
    };
  }, [timeline, flat, firstOfSlide, total]);

  /* המנוע צריך לדעת איפה ה-Deck באמת נמצא */
  if (engineRef.current) engineRef.current.deck = { index, step };

  const eng = () => engineRef.current;

  /* ה-Deck מכווץ את השקף ומפנה פס לכתוביות כל עוד הן מוצגות */
  useEffect(() => {
    onSubs(subs);
    return () => onSubs(false);
  }, [subs, onSubs]);

  /* --- פקדים: מופיעים בתזוזת עכבר ונעלמים לבד --- */
  const poke = useCallback(() => {
    setUiOn(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setUiOn(false), 2800);
  }, []);
  useEffect(() => {
    hideTimer.current = setTimeout(() => setUiOn(false), 5200);
    return () => clearTimeout(hideTimer.current);
  }, []);

  const changeRate = useCallback((dir) => {
    setRate((r) => {
      const i = Math.max(0, Math.min(RATES.length - 1, RATES.indexOf(r) + dir));
      eng()?.setRate(RATES[i]);
      return RATES[i];
    });
  }, []);

  const toggleLoop = useCallback(() => {
    setLoop((v) => {
      if (eng()) eng().loop = !v;
      return !v;
    });
  }, []);

  /* --- מקלדת: בשלב הלכידה, כדי שה-Deck והפתקים לא יגיבו גם הם --- */
  useEffect(() => {
    if (REC) return undefined;
    const onKey = (e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.target instanceof Element && e.target.closest("input, select, textarea")) {
        return;
      }
      const onButton =
        e.target instanceof Element && e.target.closest("button, a");
      let used = true;
      switch (e.code) {
        case "Space":
        case "KeyK":
          if (onButton && e.code === "Space") return;
          eng()?.toggle();
          break;
        case "ArrowRight":
          eng()?.seek(eng().k + 1);
          break;
        case "ArrowLeft":
          eng()?.seek(eng().k - 1);
          break;
        case "ArrowDown":
        case "PageDown":
          eng()?.seekSlide(1);
          break;
        case "ArrowUp":
        case "PageUp":
          eng()?.seekSlide(-1);
          break;
        case "Home":
          eng()?.seek(0);
          break;
        case "KeyC":
          setSubs((v) => !v);
          break;
        case "KeyL":
          toggleLoop();
          break;
        case "Period":
        case "Equal":
          changeRate(1);
          break;
        case "Comma":
        case "Minus":
          changeRate(-1);
          break;
        case "Escape":
        case "KeyP":
          onExit();
          break;
        case "Enter":
          if (onButton) return;
          eng()?.toggle();
          break;
        default:
          used = false;
      }
      if (used) {
        e.preventDefault();
        e.stopImmediatePropagation();
        poke();
      } else if (e.code !== "KeyF") {
        /* שאר מקשי המצגת (מבט-על, פתקים) כבויים בזמן ההצגה */
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [changeRate, toggleLoop, onExit, poke]);

  const seg = k >= 0 ? flat[k] : null;
  const interactive = Boolean(seg?.steps);

  /* --- שורת הכתובית של המילה הנוכחית --- */
  let phrase = null;
  if (seg) {
    const w = Math.max(0, Math.min(seg.tokens.length - 1, word));
    phrase = seg.phrases.find(([a, b]) => w >= a && w < b) || seg.phrases[0];
  }

  const spotSig = spot ? JSON.stringify(spot) : "";

  /* --- שכבת הבמה: לייזר, מונה לחיצות, כתוביות (בקואורדינטות 1920×1080) --- */
  const stageLayer = seg && (
    <div className={`nar-stage ${interactive ? "nar-x" : ""}`}>
      {spot && (
        <div className="nar-spots" key={spotSig}>
          <svg viewBox="0 0 1920 1080" aria-hidden="true">
            {spot.map((e, i) => (
              <g key={i} style={{ "--nd": `${i * 420}ms` }}>
                <path className="nar-ring-glow" d={ringPath(e)} pathLength="1" />
                <path className="nar-ring" d={ringPath(e)} pathLength="1" />
              </g>
            ))}
          </svg>
          {spot.map((e, i) => (
            <span
              key={i}
              className="nar-laser"
              style={{
                offsetPath: `path('${ringPath(e)}')`,
                "--nd": `${i * 420}ms`,
              }}
            />
          ))}
        </div>
      )}

      {interactive ? (
        <div className="nar-hud on" dir="rtl">
          <span className="nar-hud-pulse" key={click.id}>
            <MouseIcon />
          </span>
          {step === 0 ? (
            <span>
              לפני הלחיצה הראשונה <b dir="ltr">0 / {seg.steps}</b>
            </span>
          ) : (
            <span>
              לחיצה <b dir="ltr">{step} / {seg.steps}</b>
            </span>
          )}
        </div>
      ) : (
        click.kind === "slide" &&
        click.slide === index && (
          <div className="nar-hud flash" dir="rtl" key={click.id}>
            <span className="nar-hud-pulse">
              <MouseIcon />
            </span>
            <span>
              לחיצה ← שקף <b dir="ltr">{index + 1}</b>
            </span>
          </div>
        )
      )}

    </div>
  );

  /* --- פס הכתוביות: מתחת לשקף, מילה-מילה לפי הקול --- */
  const subtitle = subs && seg && phrase && (
    <div className="nar-subband">
      <div className="nar-sub" dir="rtl" key={`${k}-${phrase[0]}`}>
        {seg.tokens.slice(phrase[0], phrase[1]).map((t, i) => {
          const at = phrase[0] + i;
          const cls =
            phase === "tail" || (phase !== "lead" && at < word)
              ? "said"
              : phase === "speak" && at === word
                ? "now"
                : "";
          return (
            <span key={at} className={`${cls} ${t.b ? "b" : ""}`}>
              {t.d}{" "}
            </span>
          );
        })}
      </div>
    </div>
  );

  const slideMarks = useMemo(() => {
    const marks = [];
    for (const [slideIndex, first] of firstOfSlide) {
      marks.push({ slideIndex, at: flat[first].at, label: flat[first].label });
    }
    return marks;
  }, [flat, firstOfSlide]);

  const scrub = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    /* הפס ב-LTR: שמאל = התחלה */
    const frac = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    const t = frac * total;
    let target = 0;
    flat.forEach((s, i) => {
      if (s.at - 0.3 <= t) target = i;
    });
    eng()?.seek(target);
  };

  return (
    <>
      {stageHost && stageLayer && createPortal(stageLayer, stageHost)}
      {subtitle}

      {!REC && (
        <>
          <div
            className="nar-catcher"
            onClick={() => {
              eng()?.toggle();
              poke();
            }}
            onMouseMove={poke}
          />

          {!playing && phase !== "ended" && (
            <div className="nar-paused" dir="rtl">
              <div className="nar-paused-icon">
                <Ico fill d="M8 5.5v13l11-6.5z" />
              </div>
              <div className="nar-paused-text">
                {blocked ? "לחצו כדי להתחיל את ההצגה" : "מושהה · רווח להמשך"}
              </div>
            </div>
          )}

          {phase === "ended" && (
            <div className="nar-end" dir="rtl">
              <div className="nar-end-card">
                <h3>סוף ההצגה</h3>
                <p>
                  {mmss(total)} דקות · {flat.length} קטעי דיבור
                </p>
                <div className="nar-end-actions">
                  <button onClick={() => eng()?.start(0, true)}>מההתחלה</button>
                  <button className="ghost" onClick={onExit}>
                    חזרה למצגת
                  </button>
                </div>
              </div>
            </div>
          )}

          <div
            className={`nar-ui ${uiOn || !playing ? "show" : ""}`}
            onMouseMove={poke}
            /* כפתור שנלחץ לא שומר פוקוס — אחרת הרווח הבא היה מפעיל אותו
               במקום להשהות את ההצגה */
            onClick={(e) => e.target.closest?.("button")?.blur()}
            dir="rtl"
          >
            <div className="nar-bar">
              <button title="השקף הקודם (↑)" onClick={() => eng()?.seekSlide(-1)}>
                <Ico d="M6 5v14M19 5l-9 7 9 7z" />
              </button>
              <button title="המשפט הקודם (←)" onClick={() => eng()?.seek(k - 1)}>
                <Ico d="M9 5l7 7-7 7" />
              </button>
              <button
                className="nar-play"
                title={playing ? "השהיה (רווח)" : "המשך (רווח)"}
                onClick={() => eng()?.toggle()}
              >
                {playing ? (
                  <Ico fill d="M7 5h3.6v14H7zM13.4 5H17v14h-3.6z" />
                ) : (
                  <Ico fill d="M8 5.5v13l11-6.5z" />
                )}
              </button>
              <button title="המשפט הבא (→)" onClick={() => eng()?.seek(k + 1)}>
                <Ico d="M15 5l-7 7 7 7" />
              </button>
              <button title="השקף הבא (↓)" onClick={() => eng()?.seekSlide(1)}>
                <Ico d="M18 5v14M5 5l9 7-9 7z" />
              </button>

              <span className="nar-sep" />

              <button
                className="nar-text-btn"
                title="מהירות דיבור (, / .)"
                onClick={() => {
                  const i = (RATES.indexOf(rate) + 1) % RATES.length;
                  eng()?.setRate(RATES[i]);
                  setRate(RATES[i]);
                }}
              >
                <span dir="ltr">×{rate}</span>
              </button>
              <button
                className={`nar-text-btn ${subs ? "active" : ""}`}
                title="כתוביות (C)"
                onClick={() => setSubs((v) => !v)}
              >
                כתוביות
              </button>
              <button
                className={`nar-text-btn ${loop ? "active" : ""}`}
                title="חזרה על השקף הנוכחי שוב ושוב (L)"
                onClick={toggleLoop}
              >
                שינון שקף
              </button>

              <span className="nar-sep" />

              <span className="nar-time" dir="ltr">
                {mmss(clock)} / {mmss(total)}
              </span>
              <button title="יציאה מההצגה (Esc)" onClick={onExit}>
                <Ico d="M6 6l12 12M18 6L6 18" />
              </button>
            </div>

            <div className="nar-track" dir="ltr" onClick={scrub}>
              <div
                className="nar-track-fill"
                style={{ width: `${Math.min(100, (clock / total) * 100)}%` }}
              />
              {slideMarks.map((m) => (
                <span
                  key={m.slideIndex}
                  className={`nar-mark ${m.slideIndex === index ? "cur" : ""}`}
                  style={{ left: `${(m.at / total) * 100}%` }}
                  title={`${m.slideIndex + 1} · ${m.label}`}
                />
              ))}
            </div>

            <div className="nar-where">
              {seg && (
                <>
                  שקף {seg.slideIndex + 1} · {seg.label} · משפט {seg.n + 1} מתוך{" "}
                  {seg.of}
                </>
              )}
              <span className="nar-keys">
                רווח: השהיה · חצים: משפט / שקף · C: כתוביות · L: שינון · Esc: יציאה
              </span>
            </div>
          </div>
        </>
      )}
    </>
  );
}
