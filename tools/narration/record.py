# -*- coding: utf-8 -*-
"""Record the guided show ("הצגה מודרכת") to an MP4 file.

Opens the deck in recording mode (?narrate=rec), lets the narrator run the whole
presentation in real time while grabbing the screen through the DevTools screencast,
then lays every narration clip (public/narration/*.mp3) and every "click" tick on the
exact moment the page logged it, and muxes video + audio with ffmpeg.

    npm run build
    npx vite preview --port 4173        (keep it running in another terminal)
    python tools/narration/record.py    (takes as long as the show itself, ~22 min)

Needs: Python Playwright with Chromium, numpy, and ffmpeg on PATH.
"""
import argparse
import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import wave

import numpy as np
from playwright.async_api import async_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
AUDIO_DIR = os.path.join(ROOT, "public", "narration")
SR = 44100
W, H = 1920, 1080


def parse_args():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:4173/")
    ap.add_argument("--out", default=os.path.join(ROOT, "SmartCart-guided-show.mp4"))
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--work", default=None, help="folder for the temporary frames")
    ap.add_argument("--keep", action="store_true", help="keep the temporary frames")
    ap.add_argument("--limit", type=float, default=0, help="stop after N seconds (test run)")
    return ap.parse_args()


async def capture(args, work):
    """Run the show once; returns (frames [(timestamp, file)], narrator log, timeline)."""
    frames = []
    min_gap = 1.0 / args.fps * 0.9
    async with async_playwright() as p:
        # full Chromium in the new headless mode with the real GPU: smooth 30+ fps
        browser = await p.chromium.launch(
            channel="chromium",
            args=["--enable-gpu", "--use-angle=d3d11", "--ignore-gpu-blocklist"],
        )
        ctx = await browser.new_context(viewport={"width": W, "height": H}, device_scale_factor=1)
        page = await ctx.new_page()
        sep = "&" if "?" in args.url else "?"
        await page.goto(f"{args.url}{sep}narrate=rec#/1")
        await page.wait_for_selector(".preloader", state="detached", timeout=120000)
        await page.evaluate("document.fonts.ready")
        await page.wait_for_function("typeof window.__narStart === 'function'")
        await page.wait_for_timeout(1200)
        timeline = await page.evaluate("window.__narTimeline")
        print(f"show length ≈ {timeline['total'] / 60:.1f} min, {len(timeline['segs'])} clips", flush=True)

        cdp = await ctx.new_cdp_session(page)

        def on_frame(ev):
            ts = ev["metadata"]["timestamp"]
            if not frames or ts - frames[-1][0] >= min_gap:
                name = f"f{len(frames):06d}.jpg"
                with open(os.path.join(work, name), "wb") as f:
                    f.write(base64.b64decode(ev["data"]))
                frames.append((ts, name))
            asyncio.ensure_future(cdp.send("Page.screencastFrameAck", {"sessionId": ev["sessionId"]}))

        cdp.on("Page.screencastFrame", on_frame)
        await cdp.send(
            "Page.startScreencast",
            {"format": "jpeg", "quality": 94, "maxWidth": W, "maxHeight": H, "everyNthFrame": 1},
        )
        await page.wait_for_timeout(400)
        await page.evaluate("window.__narStart()")

        started = time.time()
        deadline = started + (args.limit or timeline["total"] + 180)
        last_report = 0
        while time.time() < deadline:
            await page.wait_for_timeout(500)
            done = await page.evaluate("(window.__narLog || []).some((e) => e.type === 'end')")
            if done:
                break
            elapsed = time.time() - started
            if elapsed - last_report >= 60:
                last_report = elapsed
                print(f"  {elapsed / 60:4.1f} min · {len(frames)} frames", flush=True)
        await page.wait_for_timeout(1500)
        await cdp.send("Page.stopScreencast")
        log = await page.evaluate("window.__narLog || []")
        end_ts = await page.evaluate("Date.now()") / 1000
        await browser.close()
    return frames, log, timeline, end_ts


def decode(path):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"],
        check=True,
        capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0


def click_tick():
    """The same short mouse-click blip the live mode plays (see clickSound in Narrator.jsx)."""
    n = int(SR * 0.08)
    t = np.arange(n) / SR
    freq = 1900 * (700 / 1900) ** np.clip(t / 0.045, 0, 1)
    phase = 2 * np.pi * np.cumsum(freq) / SR
    tri = 2 / np.pi * np.arcsin(np.sin(phase))
    env = 0.16 * (0.0008 / 0.16) ** np.clip(t / 0.07, 0, 1)
    return (tri * env).astype(np.float32)


def build_audio(log, t0, t_end, path):
    buf = np.zeros(int((t_end - t0 + 1.0) * SR), dtype=np.float32)
    tick = click_tick()

    def add(samples, at):
        off = max(0, int((at - t0) * SR))
        end = min(len(buf), off + len(samples))
        if end > off:
            buf[off:end] += samples[: end - off]

    clips = 0
    for ev in log:
        at = ev["t"] / 1000.0
        if ev["type"] == "seg":
            add(decode(os.path.join(AUDIO_DIR, ev["key"] + ".mp3")), at)
            clips += 1
        elif ev["type"] == "click":
            add(tick, at)
    pcm = (np.clip(buf, -1, 1) * 32767).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    return clips


def write_chapters(log, timeline, t0, t_end, path):
    """One MP4 chapter per slide, so a player can jump straight to a slide."""
    labels = {s["slide"]: s["label"] for s in timeline["segs"]}
    starts = []
    for ev in log:
        if ev["type"] == "seg" and (not starts or starts[-1][0] != ev["slide"]):
            starts.append((ev["slide"], ev["t"] / 1000.0 - t0))
    lines = [";FFMETADATA1", "title=Smart Cart - הצגה מודרכת"]
    for i, (slide, at) in enumerate(starts):
        begin = 0 if i == 0 else max(0, at - 1.0)
        end = (starts[i + 1][1] - 1.0) if i + 1 < len(starts) else (t_end - t0)
        lines += [
            "[CHAPTER]",
            "TIMEBASE=1/1000",
            f"START={int(begin * 1000)}",
            f"END={int(end * 1000)}",
            f"title={slide + 1} · {labels.get(slide, '')}",
        ]
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return len(starts)


def main():
    args = parse_args()
    work = args.work or tempfile.mkdtemp(prefix="narration-rec-")
    os.makedirs(work, exist_ok=True)
    print("frames →", work, flush=True)

    frames, log, timeline, end_ts = asyncio.run(capture(args, work))
    if not frames:
        sys.exit("no frames captured")
    t0 = frames[0][0]
    t_end = max(end_ts, frames[-1][0] + 0.2)
    print(f"captured {len(frames)} frames over {(t_end - t0) / 60:.1f} min", flush=True)
    with open(os.path.join(work, "log.json"), "w", encoding="utf-8") as f:
        json.dump({"t0": t0, "t_end": t_end, "log": log}, f)

    # video: every frame stays on screen until the next one arrived
    concat = os.path.join(work, "frames.txt")
    with open(concat, "w", encoding="utf-8") as f:
        f.write("ffconcat version 1.0\n")
        for i, (ts, name) in enumerate(frames):
            nxt = frames[i + 1][0] if i + 1 < len(frames) else t_end
            f.write(f"file {name}\nduration {max(0.001, nxt - ts):.4f}\n")
        f.write(f"file {frames[-1][1]}\n")

    wav = os.path.join(work, "audio.wav")
    clips = build_audio(log, t0, t_end, wav)
    meta = os.path.join(work, "chapters.txt")
    chapters = write_chapters(log, timeline, t0, t_end, meta)
    print(f"audio: {clips} clips · {chapters} chapters", flush=True)

    tmp_out = os.path.join(work, "out.mp4")
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "concat", "-safe", "0", "-i", concat,
            "-i", wav,
            "-i", meta,
            "-map", "0:v", "-map", "1:a", "-map_metadata", "2", "-map_chapters", "2",
            "-vf", f"fps={args.fps},scale={W}:{H}:flags=lanczos,format=yuv420p",
            "-c:v", "libx264", "-preset", "medium", "-crf", "19",
            "-c:a", "aac", "-b:a", "160k",
            "-movflags", "+faststart",
            "-t", f"{t_end - t0:.3f}",
            tmp_out,
        ],
        check=True,
        cwd=work,
    )
    shutil.move(tmp_out, args.out)
    print("mp4:", args.out, f"({os.path.getsize(args.out) / 1e6:.0f} MB)")
    if not args.keep and not args.work:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
