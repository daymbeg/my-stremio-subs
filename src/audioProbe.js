/**
 * Fast Multi-Window Audio Stream Prober for Voice Activity Detection (VAD).
 *
 * Uses ffmpeg with fast HTTP byte-range seeking (`-ss` BEFORE `-i`) to extract
 * short mono 16kHz PCM audio windows in parallel without downloading the whole
 * file, then feeds PCM directly into our pure-JS VAD.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { detectVoiceActivity, VAD_SAMPLE_RATE } from './vad.js';

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg';

// Fast 25-second windows probed in parallel:
// Window 1 (early) + Window 2 (mid) run together so both finish quickly AND enable
// framerate drift detection (23.976 <-> 25 fps).
const DEFAULT_WINDOWS_MOVIE = [
  { startSec: 180, durationSec: 25 },
  { startSec: 900, durationSec: 25 },
];

const DEFAULT_WINDOWS_SERIES = [
  { startSec: 120, durationSec: 25 },
  { startSec: 600, durationSec: 25 },
];

const FALLBACK_EARLY_WINDOW = { startSec: 20, durationSec: 25 };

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
  { headers = {}, timeoutMs = 12000 } = {}
) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error'];

    if (/^https?:\/\//i.test(streamUrl)) {
      args.push(
        '-reconnect',
        '1',
        '-reconnect_streamed',
        '1',
        '-reconnect_delay_max',
        '2',
        '-rw_timeout',
        '10000000'
      );
      const headerLines = Object.entries(headers || {})
        .filter(([k, v]) => k && v)
        .map(([k, v]) => `${k}: ${v}`);
      if (headerLines.length > 0) {
        args.push('-headers', headerLines.join('\r\n') + '\r\n');
      }
    }

    // Fast probe flags + -ss BEFORE -i so ffmpeg uses HTTP byte-range seeking
    args.push(
      '-analyzeduration',
      '1500000',
      '-probesize',
      '1500000',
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
        const partial = Buffer.concat(chunks);
        const minBytes = VAD_SAMPLE_RATE * 2 * 6;
        if (partial.length >= minBytes) {
          resolve(partial);
        } else {
          const stderrMsg = Buffer.concat(errChunks).toString('utf8').trim();
          reject(
            new Error(
              `ffmpeg timed out after ${timeoutMs}ms${stderrMsg ? ' (' + stderrMsg.slice(0, 120) + ')' : ''}`
            )
          );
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
            `ffmpeg failed (code ${code}, ${pcm.length} bytes)${
              stderrMsg ? ': ' + stderrMsg.slice(0, 160) : ''
            }`
          )
        );
      }
    });
  });
}

/**
 * Probe two spaced windows IN PARALLEL for fast Audio VAD + FPS-drift detection.
 */
export async function probeStreamVad(
  streamUrl,
  { type = 'movie', headers = {}, onWindowReady = null, timeoutMs = 12000 } = {}
) {
  if (!isFfmpegAvailable()) {
    throw new Error('ffmpeg is not installed or not in PATH');
  }

  const plan = type === 'series' ? DEFAULT_WINDOWS_SERIES : DEFAULT_WINDOWS_MOVIE;
  const windows = [];
  const errors = [];

  await Promise.all(
    plan.map(async (spec) => {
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
          windows.sort((a, b) => a.startSec - b.startSec);
          if (onWindowReady) onWindowReady(win, windows);
        }
      } catch (err) {
        errors.push(err.message);
      }
    })
  );

  // If both spaced windows failed (e.g. short clip), try an early 20s fallback window
  if (windows.length === 0) {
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
    } catch (err) {
      errors.push(err.message);
    }
  }

  if (windows.length === 0 && errors.length > 0) {
    throw new Error(errors[0]);
  }

  return windows;
}

/**
 * In-memory Playback Session & VAD Probe Cache.
 *
 * Bridges Stremio's isolated /stream and /subtitles endpoints AND handles the
 * common Stremio TV race condition where /subtitles arrives a fraction of a
 * second BEFORE /play/:token hits the server.
 */
export class SessionProbeManager {
  constructor({ maxSessions = 100, ttlMs = 2 * 60 * 60 * 1000 } = {}) {
    this.maxSessions = maxSessions;
    this.ttlMs = ttlMs;
    this.tokens = new Map(); // token -> stream meta
    this.probes = new Map(); // streamUrl -> probeRecord
    this.recentByMediaId = new Map(); // mediaId -> [probeRecord, ...]
    this.streamListingByMediaId = new Map(); // mediaId -> { httpCount, p2pCount, listedAt }
    this.playWaiters = new Map(); // mediaId -> [resolveFn, ...]
    this.activityLog = [];
  }

  /**
   * Record what kinds of streams were returned by /stream for diagnostics & race waiting.
   */
  recordStreamListing(id, { httpCount = 0, p2pCount = 0 }) {
    this.streamListingByMediaId.set(id, {
      httpCount,
      p2pCount,
      listedAt: Date.now(),
    });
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
   * Starts (or reuses) a background parallel VAD probe and wakes any /subtitles
   * request that arrived slightly ahead of /play/:token.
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

    const list = this.recentByMediaId.get(id) || [];
    const filtered = list.filter((r) => r.streamUrl !== streamUrl);
    filtered.unshift(record);
    this.recentByMediaId.set(id, filtered.slice(0, 5));

    // Wake up any /subtitles request waiting on this media ID's /play/:token
    const waiters = this.playWaiters.get(id);
    if (waiters && waiters.length > 0) {
      this.playWaiters.delete(id);
      for (const resolve of waiters) resolve(record);
    }

    return record;
  }

  /**
   * Inject a precomputed VAD record (useful for testing).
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
   * Locate the active VAD probe for an incoming /subtitles request, handling
   * the Stremio race condition where /subtitles arrives right before /play/:token.
   * Returns `{ record, reason }`.
   */
  async findProbeForSubtitles({ id, filename = '', videoSize = 0, waitMs = 9500 }) {
    let candidates = this.recentByMediaId.get(id);

    // If no /play/:token hit yet, check if we recently listed HTTP [VAD] streams for this ID.
    // Wait up to 2.5s in case Google TV requested /subtitles slightly before /play/:token!
    if (!candidates || candidates.length === 0) {
      const listing = this.streamListingByMediaId.get(id);
      const recentlyListedHttp =
        listing && listing.httpCount > 0 && Date.now() - listing.listedAt < 10 * 60 * 1000;

      if (recentlyListedHttp) {
        const waitedRecord = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            const list = this.playWaiters.get(id) || [];
            this.playWaiters.set(
              id,
              list.filter((fn) => fn !== onPlay)
            );
            resolve(null);
          }, 2500);

          const onPlay = (rec) => {
            clearTimeout(timer);
            resolve(rec);
          };

          const existing = this.playWaiters.get(id) || [];
          existing.push(onPlay);
          this.playWaiters.set(id, existing);
        });

        if (waitedRecord) {
          candidates = this.recentByMediaId.get(id);
        }
      }

      if (!candidates || candidates.length === 0) {
        if (listing && listing.httpCount === 0 && listing.p2pCount > 0) {
          return {
            record: null,
            reason: 'P2P torrent stream (no HTTP URL for cloud audio probe)',
          };
        }
        return {
          record: null,
          reason: listing
            ? 'Played a non-[VAD] stream (pick a stream tagged [VAD] for Audio VAD)'
            : 'No stream addon configured or non-[VAD] stream played',
        };
      }
    }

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

    chosen.lastAccessAt = Date.now();

    if (chosen.status === 'probing') {
      // Wait for full parallel completion OR deadline (whichever comes first)
      const deadline = new Promise((resolve) => setTimeout(resolve, waitMs));
      await Promise.race([chosen.donePromise, deadline]);
    }

    if (chosen.windows.length > 0) {
      return { record: chosen, reason: `Audio VAD ready (${chosen.windows.length} windows)` };
    }

    if (chosen.status === 'failed' && chosen.error) {
      return { record: chosen, reason: `Audio probe failed: ${chosen.error}` };
    }

    return {
      record: chosen,
      reason: 'Audio probe still running or returned silence (re-open subtitles in 5s)',
    };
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
