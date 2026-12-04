/**
 * SubMatch VAD — Stremio Addon HTTP Server.
 *
 * Zero external npm dependencies (uses Node.js built-in http, crypto, os, url).
 * Compatible with Google TV (Android TV), Stremio Desktop, Mobile, and Stremio Web.
 */

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  buildManifest,
  decodeConfig,
  normalizeConfig,
  normalizeLang,
} from './config.js';
import { formatRetimedSrt, parseSubtitle } from './srt.js';
import { isFfmpegAvailable, SessionProbeManager } from './audioProbe.js';
import {
  buildReferenceWindowsFromCues,
  pickBestReferenceSubtitle,
  rankSubtitleCandidates,
} from './matcher.js';
import {
  downloadCandidateSubtitles,
  fetchUpstreamStreams,
  fetchUpstreamSubtitles,
  parseExtraArgs,
} from './upstream.js';
import { renderConfigurePage } from './ui.js';

const DEFAULT_PORT = Number(process.env.PORT || 7000);
const MAX_CACHED_SUBS = 200;
const SUB_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Find local LAN IPv4 addresses so users running on their PC can easily see
 * which address their Google TV on the same Wi-Fi can reach.
 */
export function getLocalLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

function getPublicOrigin(req) {
  if (process.env.PUBLIC_URL) {
    return process.env.PUBLIC_URL.replace(/\/+$/, '');
  }
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = protoHeader
    ? String(protoHeader).split(',')[0].trim()
    : 'http';
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${DEFAULT_PORT}`;
  const host = String(hostHeader).split(',')[0].trim();
  return `${proto}://${host}`;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
}

function sendJson(res, statusCode, payload, cacheControl = 'no-cache') {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl,
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  res.end(html);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=3600',
  });
  res.end(text);
}

function readBodyJson(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function formatOffsetLabel(offsetMs) {
  if (Math.abs(offsetMs) < 250) return 'native sync';
  const sign = offsetMs > 0 ? '+' : '';
  return `synced ${sign}${(offsetMs / 1000).toFixed(1)}s`;
}

/**
 * Create a SubMatch VAD HTTP Server instance.
 * Accepts optional dependency overrides (useful for unit/integration testing).
 */
export function createAppServer(options = {}) {
  const sessionManager = options.sessionManager || new SessionProbeManager();
  const portForDisplay = options.port || DEFAULT_PORT;
  const enableBackgroundProbe = options.enableBackgroundProbe !== false;

  // Cache for dynamically auto-synced SRT files served at /sub/:key.srt
  const syncedSubCache = new Map(); // key -> { srt, createdAt }

  function storeSyncedSub(srtContent) {
    const now = Date.now();
    for (const [k, v] of syncedSubCache) {
      if (now - v.createdAt > SUB_CACHE_TTL_MS) syncedSubCache.delete(k);
    }
    if (syncedSubCache.size >= MAX_CACHED_SUBS) {
      const oldestKey = syncedSubCache.keys().next().value;
      if (oldestKey) syncedSubCache.delete(oldestKey);
    }
    const key = crypto.randomBytes(10).toString('base64url');
    syncedSubCache.set(key, { srt: srtContent, createdAt: now });
    return key;
  }

  /**
   * Handle Stremio /stream/:type/:id.json
   * Wraps direct HTTP/HTTPS streams with a zero-overhead 302 redirect (/play/:token)
   * so we know the exact playing stream URL and can start background Audio VAD probing.
   */
  async function handleStreamRequest(req, res, config, type, rawId) {
    const id = decodeURIComponent(rawId.replace(/\.json$/i, ''));
    if (!config.streamAddons || config.streamAddons.length === 0) {
      return sendJson(res, 200, { streams: [] });
    }

    const origin = getPublicOrigin(req);
    const upstreamStreams = await fetchUpstreamStreams(config.streamAddons, type, id);

    let httpCount = 0;
    let p2pCount = 0;

    const wrapped = upstreamStreams.map((stream) => {
      const { _sourceAddon, ...cleanStream } = stream;

      // Only wrap direct HTTP/HTTPS URL streams (Debrid, HTTP, WebDAV, direct media)
      if (typeof cleanStream.url === 'string' && /^https?:\/\//i.test(cleanStream.url)) {
        httpCount++;
        const hints = cleanStream.behaviorHints || {};
        const headers = hints.proxyHeaders?.request || {};
        const token = sessionManager.registerStreamToken({
          type,
          id,
          streamUrl: cleanStream.url,
          filename: hints.filename || '',
          videoSize: Number(hints.videoSize) || 0,
          headers,
        });

        const baseName = cleanStream.name || 'Stream';
        return {
          ...cleanStream,
          name: baseName.includes('[VAD]') ? baseName : `${baseName} [VAD]`,
          url: `${origin}/play/${token}`,
        };
      }

      if (cleanStream.infoHash) p2pCount++;
      // Pass through P2P infoHash / externalUrl streams untouched
      return cleanStream;
    });

    sessionManager.recordStreamListing(id, { httpCount, p2pCount });
    return sendJson(res, 200, { streams: wrapped }, 'no-store');
  }

  /**
   * Handle /play/:token — immediately 302 redirects Google TV to the original video stream
   * while kicking off lightweight multi-window Audio VAD probing in the background.
   */
  function handlePlayRedirect(req, res, token) {
    const entry = sessionManager.getStreamToken(token);
    if (!entry) {
      return sendJson(res, 404, { error: 'Stream session expired. Please re-select the stream.' });
    }

    // Start background VAD probing (no-op if already probing/ready for this URL)
    if (enableBackgroundProbe && isFfmpegAvailable()) {
      sessionManager.startPlaybackProbe(entry);
    }

    setCorsHeaders(res);
    res.writeHead(302, {
      Location: entry.streamUrl,
      'Cache-Control': 'no-store',
    });
    res.end();
  }

  /**
   * Handle Stremio /subtitles/:type/:id(/:extra).json
   * Runs target subtitle download, reference subtitle download, and Audio VAD wait
   * ALL IN PARALLEL under a strict ~5s total budget so Google TV never times out!
   */
  async function handleSubtitlesRequest(req, res, config, type, rawId, rawExtra = '') {
    const reqStartMs = Date.now();
    const id = decodeURIComponent(rawId.replace(/\.json$/i, ''));
    const extra = parseExtraArgs(rawExtra);
    const origin = getPublicOrigin(req);

    // Hard cap on how long we wait for Audio VAD so total HTTP latency stays < 5.5s
    const vadWaitMs = Math.min(4200, Math.max(1500, config.probeWaitMs || 4200));
    const refLang = normalizeLang(config.referenceLang || 'eng');
    const wantsNonRefLang =
      Boolean(refLang) &&
      config.languages.some((l) => normalizeLang(l) !== refLang);

    // Task 1: Fetch & download user's target-language subtitles immediately
    const targetDiag = {};
    const targetTask = (async () => {
      const raw = await fetchUpstreamSubtitles(config.subtitleAddons, type, id, extra, {
        languages: config.languages,
        timeoutMs: 6500,
        diagOut: targetDiag,
      });
      if (raw.length === 0) return { raw: [], parsedByLang: new Map() };

      const byLang = new Map();
      for (const c of raw) {
        const lang = normalizeLang(c.lang) || 'eng';
        if (!byLang.has(lang)) byLang.set(lang, []);
        byLang.get(lang).push(c);
      }

      const perLangLimit = Math.max(
        4,
        Math.min(10, Math.ceil(config.maxCandidates / Math.max(1, byLang.size)))
      );

      const parsedByLang = new Map();
      await Promise.all(
        [...byLang.entries()].map(async ([lang, list]) => {
          const parsed = await downloadCandidateSubtitles(list, {
            limit: perLangLimit,
            timeoutMs: 5500,
          });
          parsedByLang.set(lang, { rawList: list, parsed });
        })
      );

      return { raw, parsedByLang };
    })();

    // Task 2: In parallel, fetch & download top Reference-Language (e.g. English) subtitle
    // so if Audio VAD fails/is still buffering, Tier 2 REF-SUB SYNC is ready with 0ms extra delay!
    const refTask = wantsNonRefLang
      ? (async () => {
          try {
            const refRaw = await fetchUpstreamSubtitles(
              config.subtitleAddons,
              type,
              id,
              extra,
              { languages: [refLang], timeoutMs: 5500 }
            );
            if (refRaw.length === 0) return { windows: [], info: '' };
            const parsedRefs = await downloadCandidateSubtitles(refRaw, {
              limit: 3,
              timeoutMs: 4500,
            });
            const bestRef = pickBestReferenceSubtitle(parsedRefs, extra.filename || '');
            if (!bestRef) return { windows: [], info: '' };
            const windows = buildReferenceWindowsFromCues(bestRef.cues);
            return {
              windows,
              info:
                windows.length > 0
                  ? `Aligned to ${refLang.toUpperCase()} reference (${windows.length} windows)`
                  : '',
            };
          } catch {
            return { windows: [], info: '' };
          }
        })()
      : Promise.resolve({ windows: [], info: '' });

    // Task 3: In parallel, locate/wait for live Audio VAD probe (strictly bounded by vadWaitMs)
    const vadTask = sessionManager.findProbeForSubtitles({
      id,
      filename: extra.filename || '',
      videoSize: Number(extra.videoSize) || 0,
      waitMs: vadWaitMs,
    });

    const [targetRes, refRes, probeLookup] = await Promise.all([
      targetTask,
      refTask,
      vadTask,
    ]);

    if (targetRes.raw.length === 0) {
      const errDetail =
        targetDiag.errors && targetDiag.errors.length > 0
          ? `Errors: ${targetDiag.errors.join('; ')}`
          : targetDiag.totalReturned > 0
          ? `Upstream returned ${targetDiag.totalReturned} subs in other langs (${(targetDiag.sampleOtherLangs || []).join(', ')}) but 0 for ${config.languages.join(', ')}`
          : `Upstream subtitle addon(s) returned 0 subtitles`;

      sessionManager.logActivity({
        mediaId: id,
        lang: config.languages.join(','),
        mode: 'consensus',
        reason: `${errDetail} (${((Date.now() - reqStartMs) / 1000).toFixed(1)}s)`,
        scannedCount: 0,
        vadWindows: 0,
        rawScore: 0,
        topScore: 0,
        topOffsetMs: 0,
        scaleLabel: '',
      });
      return sendJson(res, 200, { subtitles: [] });
    }

    const probeRecord = probeLookup?.record || null;
    const probeReason = probeLookup?.reason || 'No audio probe available';
    const audioVadWindows = probeRecord?.windows || [];
    const refSubWindows = refRes?.windows || [];
    const refSubInfo = refRes?.info || '';

    const finalSubtitles = [];

    for (const [lang, { rawList, parsed }] of targetRes.parsedByLang.entries()) {
      if (parsed.length === 0) {
        // Fallback: return raw upstream descriptors if SRT downloads failed
        for (const raw of rawList.slice(0, 5)) {
          finalSubtitles.push({
            id: `submatch-raw-${raw.id || Math.random().toString(36).slice(2, 8)}`,
            url: raw.url,
            lang,
          });
        }
        sessionManager.logActivity({
          mediaId: id,
          lang,
          mode: 'consensus',
          reason: `Found ${rawList.length} raw subtitles but SRT download timed out — returned raw list (${Date.now() - reqStartMs}ms)`,
          scannedCount: 0,
          vadWindows: 0,
          rawScore: 0,
          topScore: 0,
          topOffsetMs: 0,
          scaleLabel: '',
        });
        continue;
      }

      // Choose Tier 1 (Audio VAD) -> Tier 2 (Reference Subtitle) -> Tier 3 (Consensus)
      let activeWindows = [];
      let referenceMode = 'vad';
      let reason = probeReason;

      if (audioVadWindows.length > 0) {
        activeWindows = audioVadWindows;
        referenceMode = 'vad';
        reason = probeReason;
      } else if (refSubWindows.length > 0 && lang !== refLang) {
        activeWindows = refSubWindows;
        referenceMode = 'ref-sub';
        reason = `${refSubInfo} • Audio skipped: ${probeReason}`;
      }

      const ranked = rankSubtitleCandidates(parsed, {
        vadWindows: activeWindows,
        referenceMode,
        videoFilename: extra.filename || '',
        maxShiftSec: config.maxShiftSec,
        detectFpsDrift: config.detectFpsDrift,
      });

      if (ranked.length === 0) continue;

      const bestForSync = [...ranked].sort(
        (a, b) => b.syncPotentialScore - a.syncPotentialScore
      )[0];

      const isSyncedEngine = bestForSync.mode === 'vad' || bestForSync.mode === 'ref-sub';
      const needsRetime =
        isSyncedEngine &&
        (Math.abs(bestForSync.bestOffsetMs) >= 300 ||
          Math.abs(bestForSync.bestScale - 1.0) > 0.0005);

      const topPct = Math.round(
        (isSyncedEngine ? bestForSync.bestScore : bestForSync.finalScore) * 100
      );

      if (config.autoSyncTop && (needsRetime || config.showTvBanner)) {
        const modeTag =
          bestForSync.mode === 'vad'
            ? 'SubMatch VAD'
            : bestForSync.mode === 'ref-sub'
            ? `SubMatch Ref-${refLang.toUpperCase()}`
            : 'SubMatch';

        const syncDesc = isSyncedEngine
          ? formatOffsetLabel(bestForSync.bestOffsetMs) +
            (Math.abs(bestForSync.bestScale - 1.0) > 0.0005
              ? ` • ${bestForSync.scaleLabel}`
              : '')
          : 'consensus only (no audio/ref)';

        const bannerText = config.showTvBanner
          ? `[${modeTag} • ${topPct}% match • ${syncDesc}]`
          : '';

        const retimedSrt = formatRetimedSrt(bestForSync.cues, {
          shiftMs: isSyncedEngine ? bestForSync.bestOffsetMs : 0,
          scale: isSyncedEngine ? bestForSync.bestScale : 1.0,
          bannerText,
        });

        const subKey = storeSyncedSub(retimedSrt);
        finalSubtitles.push({
          id: `submatch-${bestForSync.mode}-top-${topPct}pct-${lang}`,
          url: `${origin}/sub/${subKey}.srt`,
          lang,
        });
      }

      for (let i = 0; i < ranked.length; i++) {
        const item = ranked[i];
        const pct = Math.round(item.rawScore * 100);
        finalSubtitles.push({
          id: `submatch-rank${i + 1}-${pct}pct-${lang}-${i}`,
          url: item.url,
          lang,
        });
      }

      const elapsedMs = Date.now() - reqStartMs;
      sessionManager.logActivity({
        mediaId: id,
        lang,
        mode: bestForSync.mode,
        reason: `${reason} (${(elapsedMs / 1000).toFixed(1)}s)`,
        scannedCount: parsed.length,
        vadWindows: activeWindows.length,
        rawScore: bestForSync.rawScore,
        topScore: isSyncedEngine ? bestForSync.bestScore : bestForSync.finalScore,
        topOffsetMs: bestForSync.bestOffsetMs,
        scaleLabel: bestForSync.scaleLabel,
      });
    }

    return sendJson(res, 200, { subtitles: finalSubtitles }, 'no-store');
  }

  /**
   * Main HTTP request router.
   */
  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        setCorsHeaders(res);
        res.writeHead(204);
        res.end();
        return;
      }

      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      // 1. Root redirect -> /configure
      if (pathname === '/' || pathname === '') {
        res.writeHead(302, { Location: '/configure' });
        res.end();
        return;
      }

      // 2. Status & diagnostics API
      if (pathname === '/api/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          ffmpegAvailable: isFfmpegAvailable(),
          lanUrls: getLocalLanUrls(portForDisplay),
          recentActivity: sessionManager.getRecentActivity(),
          recentProbes: sessionManager.getProbeSummaries(),
        });
      }

      // 3. Test-match endpoint (allows testing SRT ranking against synthetic/provided VAD windows)
      if (pathname === '/api/test-match' && req.method === 'POST') {
        const body = await readBodyJson(req);
        const candidates = (body.subtitles || []).map((s, idx) => ({
          id: s.id || `sub-${idx + 1}`,
          url: s.url || `memory://sub-${idx + 1}`,
          lang: s.lang || 'eng',
          hint: s.hint || '',
          cues: parseSubtitle(s.content || ''),
        }));
        const vadWindows = (body.vadWindows || []).map((w) => ({
          startSec: Number(w.startSec) || 0,
          frames: Uint8Array.from(w.frames || []),
        }));
        const ranked = rankSubtitleCandidates(candidates, {
          vadWindows,
          videoFilename: body.videoFilename || '',
          maxShiftSec: Number(body.maxShiftSec) || 20,
          detectFpsDrift: body.detectFpsDrift !== false,
        });
        return sendJson(res, 200, {
          results: ranked.map(({ cues, ...summary }) => ({
            ...summary,
            cueCount: cues.length,
          })),
        });
      }

      // 4. Play redirect endpoint: /play/:token
      const playMatch = pathname.match(/^\/play\/([A-Za-z0-9_-]+)$/);
      if (playMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        return handlePlayRedirect(req, res, playMatch[1]);
      }

      // 5. Auto-synced subtitle endpoint: /sub/:key.srt
      const subMatch = pathname.match(/^\/sub\/([A-Za-z0-9_-]+)\.srt$/);
      if (subMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const entry = syncedSubCache.get(subMatch[1]);
        if (!entry) {
          return sendText(res, 404, 'Subtitle expired. Please re-open subtitles in Stremio.');
        }
        return sendText(res, 200, entry.srt, 'text/plain; charset=utf-8');
      }

      // 6. Configuration web UI: /configure or /:config/configure
      if (pathname === '/configure' || /^\/[^/]+\/configure$/.test(pathname)) {
        const segs = pathname.split('/').filter(Boolean);
        const config = segs.length === 2 ? decodeConfig(segs[0]) : normalizeConfig({});
        const html = renderConfigurePage({
          config,
          publicOrigin: getPublicOrigin(req),
          lanUrls: getLocalLanUrls(portForDisplay),
          ffmpegAvailable: isFfmpegAvailable(),
        });
        return sendHtml(res, 200, html);
      }

      // 7. Manifest: /manifest.json or /:config/manifest.json
      if (pathname === '/manifest.json') {
        return sendJson(res, 200, buildManifest(normalizeConfig({})), 'public, max-age=300');
      }
      const configManifestMatch = pathname.match(/^\/([^/]+)\/manifest\.json$/);
      if (configManifestMatch) {
        const config = decodeConfig(configManifestMatch[1]);
        return sendJson(res, 200, buildManifest(config), 'public, max-age=300');
      }

      // 8. Stream endpoint: (/:config)/stream/:type/:id.json
      const streamMatch = pathname.match(
        /^(?:\/([^/]+))?\/stream\/([^/]+)\/([^/]+)\.json$/
      );
      if (streamMatch) {
        const config = streamMatch[1] ? decodeConfig(streamMatch[1]) : normalizeConfig({});
        return await handleStreamRequest(req, res, config, streamMatch[2], streamMatch[3]);
      }

      // 9. Subtitles endpoint: (/:config)/subtitles/:type/:id.json OR /:id/:extra.json
      const subWithExtraMatch = pathname.match(
        /^(?:\/([^/]+))?\/subtitles\/([^/]+)\/([^/]+)\/(.+)\.json$/
      );
      if (subWithExtraMatch) {
        const config = subWithExtraMatch[1]
          ? decodeConfig(subWithExtraMatch[1])
          : normalizeConfig({});
        return await handleSubtitlesRequest(
          req,
          res,
          config,
          subWithExtraMatch[2],
          subWithExtraMatch[3],
          subWithExtraMatch[4]
        );
      }

      const subSimpleMatch = pathname.match(
        /^(?:\/([^/]+))?\/subtitles\/([^/]+)\/([^/]+)\.json$/
      );
      if (subSimpleMatch) {
        const config = subSimpleMatch[1]
          ? decodeConfig(subSimpleMatch[1])
          : normalizeConfig({});
        return await handleSubtitlesRequest(
          req,
          res,
          config,
          subSimpleMatch[2],
          subSimpleMatch[3],
          ''
        );
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
    }
  });

  return { server, sessionManager };
}

// Start standalone server only when executed directly (`node src/server.js`)
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const { server } = createAppServer({ port: DEFAULT_PORT });
  server.listen(DEFAULT_PORT, '0.0.0.0', () => {
    const ffmpegOk = isFfmpegAvailable();
    const lanUrls = getLocalLanUrls(DEFAULT_PORT);
    console.log(`\n================================================`);
    console.log(`  SubMatch VAD — Stremio Addon Server`);
    console.log(`================================================`);
    console.log(`  Configure UI : http://localhost:${DEFAULT_PORT}/configure`);
    for (const u of lanUrls) {
      console.log(`  LAN Network  : ${u}/configure`);
    }
    console.log(`  Audio VAD    : ${ffmpegOk ? 'ENABLED (ffmpeg detected)' : 'FALLBACK MODE (ffmpeg not found)'}`);
    console.log(`================================================\n`);
  });
}
