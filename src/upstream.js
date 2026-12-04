/**
 * Upstream Stremio Addon Client.
 *
 * Queries user-configured stream addons and subtitle addons over standard
 * Stremio HTTP protocol, and downloads candidate subtitle files cleanly.
 */

import zlib from 'node:zlib';
import { addonBaseUrl, normalizeLang } from './config.js';
import { decodeSubtitleBuffer, parseSubtitle } from './srt.js';

const DEFAULT_HEADERS = {
  'User-Agent': 'StremioSubMatchVAD/1.0',
  Accept: 'application/json, text/plain, */*',
};

/**
 * Fetch JSON with timeout and safe error handling.
 */
async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: DEFAULT_HEADERS,
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Encode Stremio extra args object into the canonical `key=val&key2=val2` path segment.
 */
export function encodeExtraArgs(extra = {}) {
  const entries = Object.entries(extra).filter(
    ([, v]) => v !== undefined && v !== null && String(v).trim() !== ''
  );
  if (entries.length === 0) return '';
  return entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}

/**
 * Parse Stremio extra args segment (`videoHash=abc&videoSize=123&filename=foo.mkv`)
 */
export function parseExtraArgs(extraSegment = '') {
  const out = {};
  if (!extraSegment) return out;
  const cleaned = extraSegment.replace(/\.json$/i, '');
  for (const part of cleaned.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = decodeURIComponent(part.slice(0, eq));
    const val = decodeURIComponent(part.slice(eq + 1));
    out[key] = val;
  }
  return out;
}

/**
 * Fetch streams from all configured upstream stream addons in parallel.
 */
export async function fetchUpstreamStreams(streamAddonUrls, type, id, timeoutMs = 10000) {
  if (!streamAddonUrls || streamAddonUrls.length === 0) return [];

  const tasks = streamAddonUrls.map(async (manifestUrl) => {
    const base = addonBaseUrl(manifestUrl);
    const url = `${base}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
    try {
      const data = await fetchJson(url, timeoutMs);
      const streams = Array.isArray(data?.streams) ? data.streams : [];
      return streams.map((s) => ({ ...s, _sourceAddon: base }));
    } catch {
      return [];
    }
  });

  const results = await Promise.all(tasks);
  return results.flat();
}

/**
 * Fetch candidate subtitle descriptors from all configured upstream subtitle addons.
 */
export async function fetchUpstreamSubtitles(
  subtitleAddonUrls,
  type,
  id,
  extra = {},
  { languages = [], timeoutMs = 8000 } = {}
) {
  if (!subtitleAddonUrls || subtitleAddonUrls.length === 0) return [];

  const extraPath = encodeExtraArgs(extra);
  const langSet = new Set(languages.map(normalizeLang).filter(Boolean));

  const tasks = subtitleAddonUrls.map(async (manifestUrl) => {
    const base = addonBaseUrl(manifestUrl);
    const simpleUrl = `${base}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
    const fullUrl = extraPath
      ? `${base}/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}/${extraPath}.json`
      : simpleUrl;

    let subs = [];
    try {
      const data = await fetchJson(fullUrl, timeoutMs);
      subs = Array.isArray(data?.subtitles) ? data.subtitles : [];
    } catch {
      subs = [];
    }

    // If querying with extra args failed or returned empty (e.g. strict addon choking on
    // a wrapped filename/hash), retry with the clean IMDB-only endpoint!
    if (subs.length === 0 && extraPath) {
      try {
        const fallbackData = await fetchJson(simpleUrl, timeoutMs);
        subs = Array.isArray(fallbackData?.subtitles) ? fallbackData.subtitles : [];
      } catch {
        subs = [];
      }
    }

    return subs.map((s) => ({
      id: String(s.id || ''),
      url: String(s.url || ''),
      lang: normalizeLang(s.lang) || String(s.lang || 'eng').toLowerCase(),
      hint: String(s.title || s.name || s.filename || s.id || ''),
      sourceAddon: base,
    }));
  });

  const all = (await Promise.all(tasks)).flat();

  // Deduplicate by URL and optionally filter by requested language(s)
  const seenUrls = new Set();
  const filtered = [];
  for (const sub of all) {
    if (!sub.url || seenUrls.has(sub.url)) continue;
    if (langSet.size > 0 && !langSet.has(sub.lang)) continue;
    seenUrls.add(sub.url);
    filtered.push(sub);
  }

  return filtered;
}

/**
 * Download and parse a candidate subtitle file (handles gzip, UTF-16, Latin-1, SRT/VTT/ASS).
 */
export async function downloadAndParseSubtitle(candidate, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(candidate.url, {
      headers: {
        'User-Agent': 'StremioSubMatchVAD/1.0',
        Accept: '*/*',
      },
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) return null;

    let buf = Buffer.from(await res.arrayBuffer());
    // Handle raw gzipped .srt.gz payloads that weren't auto-decompressed
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      try {
        buf = zlib.gunzipSync(buf);
      } catch {
        // leave as-is
      }
    }

    const text = decodeSubtitleBuffer(buf);
    const cues = parseSubtitle(text);
    if (cues.length < 5) return null;

    return {
      ...candidate,
      cues,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Download and parse up to `limit` candidate subtitles in parallel.
 */
export async function downloadCandidateSubtitles(candidates, { limit = 12, timeoutMs = 6000 } = {}) {
  const slice = candidates.slice(0, limit);
  const parsed = await Promise.all(
    slice.map((c) => downloadAndParseSubtitle(c, timeoutMs))
  );
  return parsed.filter(Boolean);
}
