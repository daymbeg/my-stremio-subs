# SubMatch VAD — Stremio Subtitle Matcher for Google TV

A lightweight, **zero-dependency** Node.js Stremio addon that scans available subtitles, listens to **when people actually speak** using pure-JS **Voice Activity Detection (VAD)**, ranks every candidate subtitle by how closely it aligns with the conversation, and serves an **auto-synced #1 track** — built specifically for **Google TV (Android TV)** and **cross-language subtitles** (e.g., English or Japanese audio with translated subtitles).

---

## How It Works

1. **Stream Wrapper with Zero Playback Overhead (302 Redirect)**
   Stremio's protocol does not send the video URL to standalone subtitle addons. When you paste your stream addon URL (e.g. Torrentio, Comet, MediaFusion) into `/configure`, SubMatch wraps direct HTTP/Debrid streams with a tiny `/play/:token` endpoint.
   - When you press **Play** on Google TV, SubMatch immediately sends a **302 Redirect** to the real video URL (zero video proxying!).
   - In the background, `ffmpeg` uses fast HTTP byte-range seeking (`-ss` before `-i`) to sample 3 short audio windows (only a few MB total) and pipes 16 kHz mono PCM straight into the built-in DSP VAD engine.

2. **Language-Agnostic Voice Activity Detection (`src/vad.js`)**
   Instead of transcribing words (which breaks when audio and subtitles are in different languages), the VAD engine detects **human speech rhythm**:
   - Cascaded 300–3400 Hz biquad bandpass filter (strips bass/explosions & hiss)
   - Voice-to-broadband energy ratio + zero-crossing rate
   - Syllabic 2–8 Hz envelope modulation (separates speech from steady drones/music)
   - Adaptive ambient noise floor + morphological hangover smoothing

3. **Speech-Timing Alignment, Drift Correction & Auto-Sync (`src/matcher.js`)**
   - Strips SDH sound effects (`[music]`, `(laughter)`) and uploader credits from candidate SRT/VTT/ASS files before matching.
   - Scores every candidate subtitle against the detected speech timeline at `0 ms` offset AND sweeps `±20 s` (configurable) at 100 ms resolution.
   - Checks multi-window framerate drift (`23.976 ↔ 25 fps`, `23.976 ↔ 24 fps`).
   - Serves a freshly re-timed **#1 subtitle** with an optional 4-second TV status banner (e.g. `[SubMatch VAD • 92% match • synced +1.8s]`), followed by all ranked raw subtitles as fallbacks.
   - **Graceful Fallback:** If you play an unwrapped P2P torrent or install SubMatch in subtitle-only mode, it automatically falls back to **Inter-Subtitle Timing Consensus + Release Metadata Scoring**.

---

## Quick Start (2 Ways to Run for Google TV)

### Option A: Cloud Hosting (Recommended for Google TV — Always-On HTTPS)
Stremio on Google TV works smoothest with an always-on HTTPS addon URL (no need to keep your PC awake).

- **Render (Free Docker tier):** Push this folder to a GitHub repo and connect it to [Render](https://render.com) — `render.yaml` and `Dockerfile` (with `ffmpeg` pre-installed!) are already included.
- **Docker / Home Server / NAS:**
  ```bash
  docker build -t stremio-submatch-vad .
  docker run -d -p 7000:7000 --name submatch-vad stremio-submatch-vad
  ```

### Option B: Run Locally on Your Windows PC
1. Install Node.js LTS and FFmpeg (one PowerShell command):
   ```powershell
   winget install OpenJS.NodeJS.LTS Gyan.FFmpeg
   ```
2. Double-click `start-windows.bat` or run:
   ```powershell
   node src/server.js
   ```
3. Open `http://localhost:7000/configure` in your browser.
   - *(Tip for Google TV)* If Google TV needs an HTTPS URL to sync from Stremio Web/Desktop, run a quick free tunnel like `cloudflared tunnel --url http://localhost:7000` and open the `https://....trycloudflare.com/configure` link!

---

## Installing Into Google TV Stremio

1. Open `/configure` on your PC or phone.
2. Pick your **Preferred Subtitle Language(s)**.
3. Paste your **Stream Addon Manifest URL** (e.g., Torrentio / Comet / MediaFusion) so Audio VAD can hear the stream.
4. Keep or add your **Subtitle Addon URLs** (OpenSubtitles v3 is pre-configured).
5. Click **Install in Stremio** while logged into your Stremio account — Stremio automatically syncs installed addons to your **Google TV** app!
6. On Google TV, pick a stream tagged `[VAD]`, open the Subtitles menu, and select **SubMatch VAD #1**.

---

## Running Tests

```bash
npm test
```
Runs unit & integration tests covering:
- SRT / WebVTT / ASS parsing, SDH filtering, and timing/FPS re-timing
- Pure-JS DSP Voice Activity Detection on synthetic speech vs. bass rumble & silence
- Subtitle ranking, exact offset recovery (`+3.4s`, `-6.2s`), 25→23.976 fps drift detection, and inter-subtitle consensus fallback
- Full HTTP Stremio addon server protocol (`/manifest.json`, `/stream`, `/play` 302 redirect, `/subtitles`, `/sub/*.srt`)
