/**
 * Subtitle parser, speech-cue filter, timeline rasterizer, and re-timer.
 * Supports SRT, WebVTT (.vtt), and ASS/SSA (.ass/.ssa).
 */

export const FRAMES_PER_SEC = 10; // 100 ms resolution

/**
 * Decode a raw Buffer into a clean UTF-8 string, handling UTF-16 BOMs and
 * Windows-1252 / Latin-1 fallback cleanly.
 */
export function decodeSubtitleBuffer(buf) {
  if (!Buffer.isBuffer(buf)) {
    return String(buf ?? '');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.slice(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Swap bytes for UTF-16BE
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }

  const utf8 = buf.toString('utf8');
  // Heuristic: if replacement characters appear frequently, fall back to latin1
  const replacementCount = (utf8.match(/\uFFFD/g) || []).length;
  if (replacementCount > 2) {
    return buf.toString('latin1');
  }
  return utf8;
}

/**
 * Parse a timestamp like "01:02:03,456", "01:02:03.456", or "02:03.456" into ms.
 */
export function parseTimestampMs(raw) {
  if (!raw || typeof raw !== 'string') return NaN;
  const cleaned = raw.trim().replace(',', '.');
  const parts = cleaned.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return NaN;
    return Math.round((h * 3600 + m * 60 + s) * 1000);
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if (!Number.isFinite(m) || !Number.isFinite(s)) return NaN;
    return Math.round((m * 60 + s) * 1000);
  }
  return NaN;
}

/**
 * Format milliseconds into standard SRT timestamp: HH:MM:SS,mmm
 */
export function formatSrtTime(ms) {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3600000);
  const mins = Math.floor((clamped % 3600000) / 60000);
  const secs = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;
  return (
    String(hours).padStart(2, '0') +
    ':' +
    String(mins).padStart(2, '0') +
    ':' +
    String(secs).padStart(2, '0') +
    ',' +
    String(millis).padStart(3, '0')
  );
}

/**
 * Strip HTML/ASS style tags to inspect actual visible text.
 */
export function stripFormatting(text) {
  return String(text || '')
    .replace(/\{\\[^}]*\}/g, '') // ASS override tags {\an8}
    .replace(/<[^>]+>/g, '') // HTML tags <i>, <font>, etc.
    .replace(/\\N|\\n/g, '\n')
    .trim();
}

const CREDIT_REGEX =
  /(subtitles?\s+by|synced\s*(&|and)\s*corrected|translated\s+by|opensubtitles|subdl|subscene|addic7ed|yify|www\.|http:\/\/|https:\/\/|encoded\s+by|captioned\s+by|ripped\s+by)/i;

/**
 * Determine if a subtitle cue represents actual spoken dialogue rather than
 * music notes, SDH sound-effect descriptions, or uploader credits.
 *
 * Filtering out non-speech cues significantly improves Voice Activity Detection
 * (VAD) alignment accuracy, especially across translated subtitles.
 */
export function isSpeechCue(text) {
  const plain = stripFormatting(text);
  if (!plain) return false;

  // Exclude uploader/provider credit lines
  if (CREDIT_REGEX.test(plain)) return false;

  // Remove lines wrapped in music symbols or bracketed sound effects: [music], (laughter)
  const remaining = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^[♪♫♬\s.,!?-]+$/.test(line)) return false;
      if (/^[♪♫♬].*[♪♫♬]$/.test(line)) return false;
      if (/^\[[^\]]+\]$/.test(line)) return false;
      if (/^\([^)]+\)$/.test(line)) return false;
      return true;
    })
    .join(' ')
    .replace(/\[[^\]]+\]/g, '')
    .replace(/\([^)]+\)/g, '')
    .replace(/[♪♫♬]/g, '')
    .trim();

  // Need at least 2 non-punctuation characters left (supports Unicode: Arabic, Hebrew, CJK, Cyrillic, Latin...)
  const lettersOrDigits = remaining.replace(/[\s.,!?;:'"«»\-–—…()[\]{}]/g, '');
  return lettersOrDigits.length >= 2;
}

/**
 * Parse ASS/SSA subtitle text into cues: [{ startMs, endMs, text, isSpeech }]
 */
function parseAss(content) {
  const cues = [];
  const lines = content.split(/\r?\n/);
  let formatFields = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('Format:')) {
      formatFields = trimmed
        .slice('Format:'.length)
        .split(',')
        .map((f) => f.trim().toLowerCase());
      continue;
    }
    if (!trimmed.startsWith('Dialogue:')) continue;

    const rest = trimmed.slice('Dialogue:'.length).trim();
    const startIdx = formatFields ? formatFields.indexOf('start') : 1;
    const endIdx = formatFields ? formatFields.indexOf('end') : 2;
    const textIdx = formatFields ? formatFields.indexOf('text') : 9;
    const splitLimit = Math.max(startIdx, endIdx, textIdx);

    const cols = [];
    let cursor = 0;
    for (let i = 0; i < splitLimit; i++) {
      const comma = rest.indexOf(',', cursor);
      if (comma === -1) break;
      cols.push(rest.slice(cursor, comma).trim());
      cursor = comma + 1;
    }
    cols.push(rest.slice(cursor).trim());

    const startMs = parseTimestampMs(cols[startIdx]);
    const endMs = parseTimestampMs(cols[endIdx]);
    const rawText = (cols[textIdx] || '').replace(/\\N|\\n/g, '\n');

    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const cleanText = stripFormatting(rawText);
      if (cleanText) {
        cues.push({
          startMs,
          endMs,
          text: cleanText,
          isSpeech: isSpeechCue(cleanText),
        });
      }
    }
  }

  return cues.sort((a, b) => a.startMs - b.startMs);
}

/**
 * Parse SRT or WebVTT text into normalized cues: [{ startMs, endMs, text, isSpeech }]
 */
export function parseSubtitle(rawContent) {
  const content = String(rawContent || '').replace(/^\uFEFF/, '');
  if (!content.trim()) return [];

  // Detect ASS/SSA format
  if (/^\[Script Info\]/im.test(content) || /^Dialogue:\s*\d+,/m.test(content)) {
    return parseAss(content);
  }

  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== '');
    if (lines.length === 0) continue;

    // Skip WebVTT header / NOTE / STYLE blocks
    const first = lines[0].trim();
    if (
      first.startsWith('WEBVTT') ||
      first.startsWith('NOTE') ||
      first.startsWith('STYLE') ||
      first.startsWith('REGION')
    ) {
      continue;
    }

    // Find the timing line containing "-->"
    let timeLineIdx = -1;
    for (let i = 0; i < Math.min(3, lines.length); i++) {
      if (lines[i].includes('-->')) {
        timeLineIdx = i;
        break;
      }
    }
    if (timeLineIdx === -1) continue;

    const timeLine = lines[timeLineIdx];
    const match = timeLine.match(
      /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}/
    );
    if (!match) continue;

    const [startRaw, endRaw] = match[0].split('-->').map((s) => s.trim());
    const startMs = parseTimestampMs(startRaw);
    const endMs = parseTimestampMs(endRaw);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      continue;
    }

    const text = lines
      .slice(timeLineIdx + 1)
      .join('\n')
      .trim();
    if (!text) continue;

    cues.push({
      startMs,
      endMs,
      text,
      isSpeech: isSpeechCue(text),
    });
  }

  return cues.sort((a, b) => a.startMs - b.startMs);
}

/**
 * Rasterize speech cues into a binary Uint8Array timeline at `framesPerSec` (default 10 Hz)
 * for a given time window [windowStartSec, windowStartSec + durationSec].
 *
 * Optional linear transform applied to cue timestamps BEFORE rasterizing:
 *   transformedMs = cueMs * scale + shiftMs
 */
export function cuesToTimeline(
  cues,
  windowStartSec,
  durationSec,
  { shiftMs = 0, scale = 1.0, framesPerSec = FRAMES_PER_SEC, speechOnly = true } = {}
) {
  const numFrames = Math.max(1, Math.round(durationSec * framesPerSec));
  const timeline = new Uint8Array(numFrames);
  const winStartMs = windowStartSec * 1000;
  const winEndMs = (windowStartSec + durationSec) * 1000;
  const frameMs = 1000 / framesPerSec;

  for (const cue of cues) {
    if (speechOnly && !cue.isSpeech) continue;
    const s = cue.startMs * scale + shiftMs;
    const e = cue.endMs * scale + shiftMs;
    if (e <= winStartMs || s >= winEndMs) continue;

    const startFrame = Math.max(0, Math.floor((s - winStartMs) / frameMs));
    const endFrame = Math.min(numFrames, Math.ceil((e - winStartMs) / frameMs));
    for (let f = startFrame; f < endFrame; f++) {
      timeline[f] = 1;
    }
  }

  return timeline;
}

/**
 * Render cues back to clean SRT text with optional linear timing correction
 * (shiftMs + framerate scale) and an optional brief Google TV match banner cue.
 */
export function formatRetimedSrt(
  cues,
  { shiftMs = 0, scale = 1.0, bannerText = '' } = {}
) {
  const out = [];
  let idx = 1;

  if (bannerText) {
    out.push(
      `${idx++}\r\n${formatSrtTime(1200)} --> ${formatSrtTime(5500)}\r\n${bannerText}`
    );
  }

  for (const cue of cues) {
    const startMs = Math.round(cue.startMs * scale + shiftMs);
    const endMs = Math.round(cue.endMs * scale + shiftMs);
    if (endMs <= 0) continue;
    const clampedStart = Math.max(0, startMs);
    const clampedEnd = Math.max(clampedStart + 200, endMs);

    out.push(
      `${idx++}\r\n${formatSrtTime(clampedStart)} --> ${formatSrtTime(clampedEnd)}\r\n${cue.text}`
    );
  }

  return out.join('\r\n\r\n') + '\r\n';
}

/**
 * Compute basic statistics about a parsed cue list (duration span, cue count, density).
 */
export function subtitleStats(cues) {
  if (!cues || cues.length === 0) {
    return { totalCues: 0, speechCues: 0, firstMs: 0, lastMs: 0, speechRatio: 0 };
  }
  let speechCues = 0;
  let speechDurationMs = 0;
  for (const c of cues) {
    if (c.isSpeech) {
      speechCues++;
      speechDurationMs += Math.max(0, c.endMs - c.startMs);
    }
  }
  const firstMs = cues[0].startMs;
  const lastMs = cues[cues.length - 1].endMs;
  const span = Math.max(1, lastMs - firstMs);
  return {
    totalCues: cues.length,
    speechCues,
    firstMs,
    lastMs,
    speechRatio: Math.min(1, speechDurationMs / span),
  };
}
