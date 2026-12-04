/**
 * Fast Multi-Window Audio Stream Prober for Voice Activity Detection (VAD).
 *
 * Uses ffmpeg with fast HTTP byte-range seeking (`-ss` BEFORE `-i`) to extract
 * 2-3 short mono 16kHz PCM audio windows from a playing video stream without
 * downloading the entire file, then feeds PCM directly into our pure-JS VAD.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { detectVoiceActivity, VAD_SAMPLE_RATE } from './vad.js';

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

// Default probe windows (seconds into video, duration in seconds).
// Window 1 starts early (3 min) for fast initial match; windows 2 & 3 verify
// sync stability and detect framerate drift (e.g. 23.976 vs 25 fps).
const DEFAULT_WINDOWS_MOVIE = [
  { startSec: 180, durationSec: 40 },
  { startSec: 780, durationSec: 35 },
  { startSec: 1620, durationSec: 35 },
];

const DEFAULT_WINDOWS_SERIES = [
  { startSec: 150, durationSec: 40 },
  { startSec: 540, durationSec: 35 },
  { startSec: 1020, durationSec: 35 },
];

const FALLBACK_EARLY_WINDOW = { startSec: 25, durationSec: 35 };

let cachedFfmpegAvailable = null;

/**
 * Check whether ffmpeg is installed and runnable.
 */
export function isFfmpegAvailable() {
  if (cachedFfmpegAvailable !== null) return cachedFfmpegAvailable;
  try {
    const res = spawnSync(FFMPEG_BIN, ['-version'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    cachedFfmpegAvailable = res.status === 0;
  } catch {
    cachedFfmpegAvailable = false;
  }
  return cachedFfmpegAvailable;
}

/**
 * Extract raw 16 kHz mono s16le PCM for a single time window from a video/audio URL
 * (or local file path) via ffmpeg.
 */
export function extractAudioWindowPcm(
  streamUrl,
  startSec,
  durationSec,
  { headers = {}, timeoutMs = 15000 } = {}
) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error'];

    // Optional HTTP headers for streams that require custom headers/User-Agent
    if (/^https?:\/\//i.test(streamUrl)) {
      args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2');
      const headerLines = Object.entries(headers || {})
        .filter(([k, v]) => k && v)
        .map(([k, v]) => `${k}: ${v}`);
      if (headerLines.length > 0) {
        args.push('-headers', headerLines.join('\r\n') + '\r\n');
      }
    }

    // Put -ss BEFORE -i so ffmpeg uses HTTP Range requests to jump straight to the offset
    args.push(
      '-ss',
      String(Math.max(0, startSec)),
      '-t',
      String(durationSec),
      '-i',
      streamUrl,
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '1',
      '-ar',
      String(VAD_SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1'
    );

    const proc = spawn(FFMPEG_BIN, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const chunks = [];
    const errChunks = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        // Return whatever partial PCM we managed to capture if >= 6 seconds
        const partial = Buffer.concat(chunks);
        const minBytes = VAD_SAMPLE_RATE * 2 * 6;
        if (partial.length >= minBytes) {
          resolve(partial);
        } else {
          reject(new Error(`ffmpeg audio probe timed out after ${timeoutMs}ms`));
        }
      }
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stderr.on('data', (chunk) => errChunks.push(chunk));

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const pcm = Buffer.concat(chunks);
      if (pcm.length >= VAD_SAMPLE_RATE * 2 * 4) {
        resolve(pcm);
      } else {
        const stderrMsg = Buffer.concat(errChunks).toString('utf8').trim();
        reject(
          new Error(
            `ffmpeg exited (${code}) with insufficient audio (${pcm.length} bytes)${
              stderrMsg ? ': ' + stderrMsg.slice(0, 200) : ''
            }`
          )
        );
      }
    });
  });
}

/**
 * Probe multiple windows of a stream and return detected VAD timelines.
 * Resolves progressively by updating `progressTarget.windows` as each window completes,
 * so Stremio subtitle requests can use Window 1 immediately without blocking on Windows 2–3.
 */
export async function probeStreamVad(
  streamUrl,
  { type = 'movie', headers = {}, onWindowReady = null, timeoutMs = 14000 } = {}
) {
  if (!isFfmpegAvailable()) {
    throw new Error('ffmpeg is not installed or not in PATH');
  }

  const plan = type === 'series' ? DEFAULT_WINDOWS_SERIES : DEFAULT_WINDOWS_MOVIE;
  const windows = [];

  for (const spec of plan) {
    try {
      const pcm = await extractAudioWindowPcm(streamUrl, spec.startSec, spec.durationSec, {
        headers,
        timeoutMs,
      });
      const vad = detectVoiceActivity(pcm);
      if (vad.frames.length >= 40) {
        const win = {
          startSec: spec.startSec,
          durationSec: vad.durationSec,
          frames: vad.frames,
          speechRatio: vad.speechRatio,
          noiseFloorDb: vad.noiseFloorDb,
        };
        windows.push(win);
        if (onWindowReady) onWindowReady(win, windows);
      }
    } catch {
      // If first window failed (e.g. video shorter than 3 minutes), try early fallback
      if (windows.length === 0 && spec === plan[0]) {
        try {
          const pcm = await extractAudioWindowPcm(
            streamUrl,
            FALLBACK_EARLY_WINDOW.startSec,
            FALLBACK_EARLY_WINDOW.durationSec,
            { headers, timeoutMs }
          );
          const vad = detectVoiceActivity(pcm);
          if (vad.frames.length >= 40) {
            const win = {
              startSec: FALLBACK_EARLY_WINDOW.startSec,
              durationSec: vad.durationSec,
              frames: vad.frames,
              speechRatio: vad.speechRatio,
              noiseFloorDb: vad.noiseFloorDb,
            };
            windows.push(win);
            if (onWindowReady) onWindowReady(win, windows);
          }
        } catch {
          // Give up on this stream
          break;
        }
      }
    }
  }

  return windows;
}

/**
 * In-memory Playback Session & VAD Probe Cache.
 *
 * Bridges Stremio's isolated /stream and /subtitles endpoints:
 *   1. When /stream wraps a direct HTTP stream, we issue a short opaque token.
 *   2. When Google TV hits /play/:token, we redirect (302) immediately AND
 *      register the active session + start background VAD probing.
 *   3. Moments later when Google TV hits /subtitles/:type/:id/:extra, we look up
 *      the active session by (id + filename/videoSize) or most-recent playback
 *      for that IMDB ID, and await up to `probeWaitMs` for VAD windows!
 */
export class SessionProbeManager {
  constructor({ maxSessions = 100, ttlMs = 2 * 60 * 60 * 1000 } = {}) {
    this.maxSessions = maxSessions;
    this.ttlMs = ttlMs;
    this.tokens = new Map(); // token -> stream meta
    this.probes = new Map(); // streamUrl -> probeRecord
    this.recentByMediaId = new Map(); // mediaId (tt12345 or tt12345:1:2) -> [probeRecord, ...]
    this.activityLog = []; // Recent matching events for the web diagnostics dashboard
  }

  /**
   * Register a stream candidate so /play/:token can redirect to it cleanly.
   */
  registerStreamToken({ type, id, streamUrl, filename = '', videoSize = 0, headers = {} }) {
    this._prune();
    const token = crypto.randomBytes(12).toString('base64url');
    this.tokens.set(token, {
      type,
      id,
      streamUrl,
      filename,
      videoSize,
      headers,
      createdAt: Date.now(),
    });
    return token;
  }

  getStreamToken(token) {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.tokens.delete(token);
      return null;
    }
    return entry;
  }

  /**
   * Called when playback starts via /play/:token.
   * Starts (or reuses) a background multi-window VAD probe for the stream URL.
   */
  startPlaybackProbe(tokenEntry) {
    this._prune();
    const { type, id, streamUrl, filename, videoSize, headers } = tokenEntry;

    let record = this.probes.get(streamUrl);
    if (!record || Date.now() - record.createdAt > this.ttlMs) {
      let resolveFirstWindow;
      const firstWindowPromise = new Promise((r) => {
        resolveFirstWindow = r;
      });

      record = {
        type,
        id,
        streamUrl,
        filename,
        videoSize,
        windows: [],
        status: 'probing',
        error: null,
        createdAt: Date.now(),
        lastAccessAt: Date.now(),
        firstWindowPromise,
        donePromise: null,
      };

      record.donePromise = probeStreamVad(streamUrl, {
        type,
        headers,
        onWindowReady: (_win, allWindows) => {
          record.windows = [...allWindows];
          if (allWindows.length === 1) {
            resolveFirstWindow(record.windows);
          }
        },
      })
        .then((windows) => {
          record.windows = windows;
          record.status = windows.length > 0 ? 'ready' : 'empty';
          resolveFirstWindow(windows);
          return windows;
        })
        .catch((err) => {
          record.status = 'failed';
          record.error = err.message;
          resolveFirstWindow([]);
          return [];
        });

      this.probes.set(streamUrl, record);
    } else {
      record.lastAccessAt = Date.now();
    }

    // Index by media ID so /subtitles/:type/:id can locate this playback session
    const list = this.recentByMediaId.get(id) || [];
    const filtered = list.filter((r) => r.streamUrl !== streamUrl);
    filtered.unshift(record);
    this.recentByMediaId.set(id, filtered.slice(0, 5));

    return record;
  }

  /**
   * Inject a precomputed VAD record (useful for testing or local lab analysis).
   */
  registerManualProbe({ id, streamUrl, filename = '', videoSize = 0, windows = [] }) {
    const record = {
      type: 'movie',
      id,
      streamUrl,
      filename,
      videoSize,
      windows,
      status: 'ready',
      error: null,
      createdAt: Date.now(),
      lastAccessAt: Date.now(),
      firstWindowPromise: Promise.resolve(windows),
      donePromise: Promise.resolve(windows),
    };
    this.probes.set(streamUrl, record);
    const list = this.recentByMediaId.get(id) || [];
    list.unshift(record);
    this.recentByMediaId.set(id, list.slice(0, 5));
    return record;
  }

  /**
   * Locate the best matching active VAD probe for an incoming /subtitles request
   * and wait briefly (up to waitMs) for audio windows to arrive.
   */
  async findProbeForSubtitles({ id, filename = '', videoSize = 0, waitMs = 6000 }) {
    const candidates = this.recentByMediaId.get(id);
    if (!candidates || candidates.length === 0) return null;

    // Prefer exact videoSize or filename match; otherwise take the most recently started stream for this ID
    let chosen = null;
    if (videoSize > 0) {
      chosen = candidates.find((c) => c.videoSize && Number(c.videoSize) === Number(videoSize));
    }
    if (!chosen && filename) {
      const lower = filename.toLowerCase();
      chosen = candidates.find((c) => c.filename && c.filename.toLowerCase() === lower);
    }
    if (!chosen) {
      chosen = candidates[0];
    }

    if (!chosen) return null;
    chosen.lastAccessAt = Date.now();

    if (chosen.status === 'ready' || chosen.status === 'failed' || chosen.status === 'empty') {
      return chosen;
    }

    // Wait up to waitMs for either full completion OR at least the first window + brief bonus for window 2
    const deadline = new Promise((resolve) => setTimeout(resolve, waitMs));
    await Promise.race([chosen.donePromise, deadline]);

    return chosen;
  }

  logActivity(entry) {
    this.activityLog.unshift({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.activityLog.length > 40) {
      this.activityLog.length = 40;
    }
  }

  getRecentActivity() {
    return this.activityLog;
  }

  _prune() {
    const now = Date.now();
    for (const [k, v] of this.tokens) {
      if (now - v.createdAt > this.ttlMs) this.tokens.delete(k);
    }
    for (const [k, v] of this.probes) {
      if (now - v.lastAccessAt > this.ttlMs) this.probes.delete(k);
    }
    if (this.tokens.size > this.maxSessions * 6) {
      const oldestKeys = [...this.tokens.keys()].slice(0, this.tokens.size - this.maxSessions * 4);
      for (const k of oldestKeys) this.tokens.delete(k);
    }
  }
}
