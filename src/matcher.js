/**
 * Subtitle-to-Conversation Speech-Timing Matcher & Sync Estimator.
 *
 * Compares candidate subtitles against:
 *   1. Live Audio Voice Activity Detection (VAD) timelines (primary mode)
 *      - Works across ANY language pair (e.g., Japanese/English audio + Arabic/Hebrew/Spanish subs)
 *      - Computes zero-offset speech match score AND searches optimal time offset (±maxShiftSec)
 *      - Detects cinema/PAL framerate drift (23.976 fps vs 25 fps vs 24 fps) across multiple windows
 *   2. Inter-subtitle timing consensus + release filename intelligence (fallback mode when
 *      no audio probe is available, e.g., unwrapped P2P torrents or subtitle-only install)
 */

import { cuesToTimeline, FRAMES_PER_SEC } from './srt.js';

// Standard video framerate conversion scales (newTime = oldTime * scale + shiftMs)
export const CANDIDATE_SCALES = [
  { scale: 1.0, label: '1.0x (native)' },
  { scale: 25 / 23.976023976, label: '25→23.976 fps (+4.27%)' },
  { scale: 23.976023976 / 25, label: '23.976→25 fps (-4.10%)' },
  { scale: 24 / 23.976023976, label: '24→23.976 fps (+0.10%)' },
  { scale: 23.976023976 / 24, label: '23.976→24 fps (-0.10%)' },
];

/**
 * Dilate a binary 10 Hz timeline by `radius` frames (e.g., radius=2 -> ±200ms)
 * into a soft-edge Float32Array where exact overlap = 1.0 and ±100–200ms edge
 * overlap gets partial credit. This reflects natural subtitle reading padding
 * where cues often start 150ms early or linger 300ms after a spoken sentence.
 */
function buildSoftTimeline(binaryFrames) {
  const n = binaryFrames.length;
  const soft = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (binaryFrames[i]) {
      soft[i] = 1.0;
      if (i > 0 && soft[i - 1] < 0.65) soft[i - 1] = 0.65;
      if (i + 1 < n && soft[i + 1] < 0.65) soft[i + 1] = 0.65;
      if (i > 1 && soft[i - 2] < 0.3) soft[i - 2] = 0.3;
      if (i + 2 < n && soft[i + 2] < 0.3) soft[i + 2] = 0.3;
    }
  }
  return soft;
}

/**
 * Compute alignment score (0..1) between a soft VAD timeline and a slice of
 * a soft subtitle timeline starting at `subOffset`.
 *
 * Combines:
 *   - Soft Dice / F1 overlap (rewards placing subtitle text during speech)
 *   - Centered Pearson correlation (penalizes "always-on" subtitles and rewards
 *     matching exact pause/dialogue rhythms)
 */
function computeWindowOverlap(vadSoft, subSoftExt, subOffset, length) {
  let sumV = 0;
  let sumS = 0;
  let sumVS = 0;
  let sumV2 = 0;
  let sumS2 = 0;
  let softMinSum = 0;

  for (let i = 0; i < length; i++) {
    const v = vadSoft[i];
    const s = subSoftExt[subOffset + i];
    sumV += v;
    sumS += s;
    sumVS += v * s;
    sumV2 += v * v;
    sumS2 += s * s;
    softMinSum += v < s ? v : s;
  }

  // Need some actual activity in both audio and subtitle to score reliably
  if (sumV < 5 || sumS < 5) {
    return { score: 0, f1: 0, corr: 0, weight: 0 };
  }

  const f1 = (2 * softMinSum) / (sumV + sumS);

  const meanV = sumV / length;
  const meanS = sumS / length;
  const cov = sumVS / length - meanV * meanS;
  const varV = Math.max(0, sumV2 / length - meanV * meanV);
  const varS = Math.max(0, sumS2 / length - meanS * meanS);
  const denom = Math.sqrt(varV * varS);
  const corr = denom > 1e-6 ? Math.max(0, cov / denom) : 0;

  // Weighted blend: both speech-interval overlap AND speech/pause rhythm correlation
  const score = 0.58 * f1 + 0.42 * corr;
  // Weight windows that have more dialogue higher than quiet action scenes
  const weight = Math.min(1, sumV / (length * 0.25));

  return { score, f1, corr, weight };
}

/**
 * Evaluate a single candidate subtitle against one or more audio VAD windows.
 *
 * Returns:
 *   - rawScore (0..1): how well this subtitle ALREADY matches the audio at 0ms offset
 *   - bestScore (0..1): best match score achievable after shifting (and optional FPS scaling)
 *   - bestOffsetMs: shift to add to cue timestamps so they lock onto the voices
 *   - bestScale: framerate scale factor (1.0 unless drift is detected across >=2 windows)
 *   - scaleLabel: human-readable scale description
 *   - windowCount: how many VAD windows contributed
 */
export function matchSubtitleToVad(
  cues,
  vadWindows,
  { maxShiftSec = 20, detectFpsDrift = true } = {}
) {
  if (!cues || cues.length === 0 || !vadWindows || vadWindows.length === 0) {
    return {
      rawScore: 0,
      bestScore: 0,
      bestOffsetMs: 0,
      bestScale: 1.0,
      scaleLabel: '1.0x (native)',
      windowCount: 0,
    };
  }

  const maxShiftFrames = Math.round(maxShiftSec * FRAMES_PER_SEC);
  const preparedVad = vadWindows.map((w) => ({
    startSec: w.startSec,
    durationSec: w.frames.length / FRAMES_PER_SEC,
    length: w.frames.length,
    soft: buildSoftTimeline(w.frames),
  }));

  // Only search non-1.0 FPS scales when we have >= 2 spaced windows (> 3 minutes apart)
  const spanSec =
    preparedVad.length >= 2
      ? Math.max(...preparedVad.map((w) => w.startSec)) -
        Math.min(...preparedVad.map((w) => w.startSec))
      : 0;
  const scalesToTest =
    detectFpsDrift && preparedVad.length >= 2 && spanSec >= 180
      ? CANDIDATE_SCALES
      : [CANDIDATE_SCALES[0]];

  let rawScore = 0;
  let globalBest = {
    score: -1,
    offsetFrames: 0,
    scale: 1.0,
    scaleLabel: '1.0x (native)',
    validWindows: 0,
  };

  for (const scaleSpec of scalesToTest) {
    // Rasterize extended subtitle timelines once per window for this scale
    const subTimelines = preparedVad.map((w) => {
      const extStart = w.startSec - maxShiftSec;
      const extDur = w.durationSec + 2 * maxShiftSec;
      const bin = cuesToTimeline(cues, extStart, extDur, {
        scale: scaleSpec.scale,
        shiftMs: 0,
        speechOnly: true,
      });
      return buildSoftTimeline(bin);
    });

    // Sweep all candidate integer-frame shifts k in [-maxShiftFrames, +maxShiftFrames]
    // Sign convention: newTime = origTime * scale + k * 100ms
    // Therefore audio frame i aligns with subtitle index (maxShiftFrames + i - k)
    for (let k = -maxShiftFrames; k <= maxShiftFrames; k++) {
      let weightedSum = 0;
      let totalWeight = 0;
      let validWindows = 0;

      for (let wIdx = 0; wIdx < preparedVad.length; wIdx++) {
        const w = preparedVad[wIdx];
        const subOffset = maxShiftFrames - k;
        if (subOffset < 0 || subOffset + w.length > subTimelines[wIdx].length) continue;

        const res = computeWindowOverlap(w.soft, subTimelines[wIdx], subOffset, w.length);
        if (res.weight > 0) {
          weightedSum += res.score * res.weight;
          totalWeight += res.weight;
          validWindows++;
        }
      }

      const avgScore = totalWeight > 0 ? weightedSum / totalWeight : 0;

      if (scaleSpec.scale === 1.0 && k === 0) {
        rawScore = avgScore;
      }

      // Require non-1.0 FPS scales to beat native 1.0x by at least +0.055 to prevent overfitting
      const effectiveScore = scaleSpec.scale === 1.0 ? avgScore : avgScore - 0.055;
      const currentEffective =
        globalBest.scale === 1.0 ? globalBest.score : globalBest.score - 0.055;

      if (effectiveScore > currentEffective) {
        globalBest = {
          score: avgScore,
          offsetFrames: k,
          scale: scaleSpec.scale,
          scaleLabel: scaleSpec.label,
          validWindows,
        };
      }
    }
  }

  return {
    rawScore: round4(rawScore),
    bestScore: round4(Math.max(0, globalBest.score)),
    bestOffsetMs: Math.round((globalBest.offsetFrames * 1000) / FRAMES_PER_SEC),
    bestScale: globalBest.scale,
    scaleLabel: globalBest.scaleLabel,
    windowCount: globalBest.validWindows,
  };
}

/**
 * Extract release metadata tokens from a filename (source type, resolution,
 * codec, proper/repack, release group) to help tie-break or score in fallback mode.
 */
export function parseReleaseTokens(filename) {
  if (!filename || typeof filename !== 'string') {
    return { source: '', resolution: '', group: '', proper: false, tokens: new Set() };
  }
  const clean = filename.replace(/\.[a-z0-9]{2,4}$/i, '');
  const lower = clean.toLowerCase();

  let source = '';
  if (/web[\s._-]?dl/.test(lower)) source = 'webdl';
  else if (/web[\s._-]?rip/.test(lower)) source = 'webrip';
  else if (/blu[\s._-]?ray|bdrip|brrip|remux/.test(lower)) source = 'bluray';
  else if (/hdtv|pdtv/.test(lower)) source = 'hdtv';
  else if (/dvdrip/.test(lower)) source = 'dvdrip';
  else if (/cam|ts|telesync|hdcam/.test(lower)) source = 'cam';

  const resMatch = lower.match(/\b(2160p|4k|1080p|720p|480p)\b/);
  const resolution = resMatch ? (resMatch[1] === '4k' ? '2160p' : resMatch[1]) : '';

  const groupMatch = clean.match(/-([a-zA-Z0-9]+)(?:\[.*\])?$/);
  const group = groupMatch ? groupMatch[1].toLowerCase() : '';

  const proper = /\b(proper|repack|rerip|internal|extended|unrated|directors?[\s._-]?cut)\b/.test(
    lower
  );

  const tokens = new Set(
    lower
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2 && !/^\d{1,2}$/.test(t))
  );

  return { source, resolution, group, proper, tokens };
}

/**
 * Score how well a subtitle's filename/id metadata matches the playing video filename (0..1).
 */
export function scoreFilenameMatch(videoFilename, subHint) {
  if (!videoFilename || !subHint) return 0;
  const v = parseReleaseTokens(videoFilename);
  const s = parseReleaseTokens(subHint);

  let score = 0;
  if (v.group && s.group && v.group === s.group) score += 0.45;
  if (v.source && s.source && v.source === s.source) score += 0.30;
  if (v.resolution && s.resolution && v.resolution === s.resolution) score += 0.10;
  if (v.proper && s.proper) score += 0.05;

  // Jaccard token overlap for remaining release identifiers (e.g. AMZN, NF, DSNP, HULU)
  if (v.tokens.size > 0 && s.tokens.size > 0) {
    let common = 0;
    for (const t of v.tokens) {
      if (s.tokens.has(t)) common++;
    }
    const jaccard = common / (v.tokens.size + s.tokens.size - common);
    score += 0.10 * jaccard;
  }

  return Math.min(1, round4(score));
}

/**
 * Compute Inter-Subtitle Consensus score (0..1) for each candidate subtitle by
 * comparing speech timelines against all peer candidates across sampled slices.
 *
 * When multiple people upload subtitles for the same movie/episode, well-timed
 * releases cluster tightly together in speech timing, while wrong-episode,
 * out-of-sync, or machine-broken files stand out as outliers.
 */
export function computeConsensusScores(candidates) {
  const n = candidates.length;
  if (n <= 1) return candidates.map(() => 0.5);

  // Determine median subtitle span to choose 3 representative probe slices
  const spans = candidates
    .map((c) => (c.cues.length > 0 ? c.cues[c.cues.length - 1].endMs / 1000 : 0))
    .filter((s) => s > 60)
    .sort((a, b) => a - b);

  const medianSpan = spans.length > 0 ? spans[Math.floor(spans.length / 2)] : 1800;
  const slices = [
    { startSec: Math.round(medianSpan * 0.15), durationSec: 90 },
    { startSec: Math.round(medianSpan * 0.45), durationSec: 90 },
    { startSec: Math.round(medianSpan * 0.75), durationSec: 90 },
  ];

  // Build soft timelines for each candidate
  const timelines = candidates.map((c) =>
    slices.map((sl) =>
      buildSoftTimeline(
        cuesToTimeline(c.cues, sl.startSec, sl.durationSec, { speechOnly: true })
      )
    )
  );

  const consensus = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const peerScores = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      let sum = 0;
      let count = 0;
      for (let s = 0; s < slices.length; s++) {
        const res = computeWindowOverlap(
          timelines[i][s],
          timelines[j][s],
          0,
          timelines[i][s].length
        );
        if (res.weight > 0) {
          sum += res.score;
          count++;
        }
      }
      peerScores.push(count > 0 ? sum / count : 0);
    }
    // Average similarity to the top 50% closest peers (cluster coherence)
    peerScores.sort((a, b) => b - a);
    const topK = Math.max(1, Math.ceil(peerScores.length * 0.5));
    let clusterAvg = 0;
    for (let k = 0; k < topK; k++) clusterAvg += peerScores[k];
    consensus[i] = round4(clusterAvg / topK);
  }

  return consensus;
}

/**
 * Rank a list of parsed subtitle candidates using Audio VAD (if available),
 * Release Metadata matching, and Inter-Subtitle Consensus.
 *
 * Each candidate: { id, url, lang, cues, hint?, sourceAddon? }
 */
export function rankSubtitleCandidates(
  candidates,
  { vadWindows = [], videoFilename = '', maxShiftSec = 20, detectFpsDrift = true } = {}
) {
  const validCandidates = candidates.filter((c) => c.cues && c.cues.length >= 5);
  if (validCandidates.length === 0) return [];

  const hasVad = Array.isArray(vadWindows) && vadWindows.length > 0;
  const consensusScores = computeConsensusScores(validCandidates);

  const scored = validCandidates.map((cand, idx) => {
    const filenameScore = scoreFilenameMatch(videoFilename, cand.hint || cand.id || cand.url);
    const consensusScore = consensusScores[idx];

    if (hasVad) {
      const vad = matchSubtitleToVad(cand.cues, vadWindows, {
        maxShiftSec,
        detectFpsDrift,
      });

      // Ranking priority for raw (unmodified) tracks:
      // heavily weight zero-offset speech match (so already-synced tracks beat shifted ones),
      // plus best achievable match and small tiebreakers for filename & consensus.
      const finalScore = round4(
        0.65 * vad.rawScore +
          0.20 * vad.bestScore +
          0.08 * filenameScore +
          0.07 * consensusScore
      );

      // Sync potential score (used to pick which track to Auto-Sync at #1)
      const syncPotentialScore = round4(
        0.82 * vad.bestScore + 0.10 * consensusScore + 0.08 * filenameScore
      );

      return {
        ...cand,
        mode: 'vad',
        rawScore: vad.rawScore,
        bestScore: vad.bestScore,
        bestOffsetMs: vad.bestOffsetMs,
        bestScale: vad.bestScale,
        scaleLabel: vad.scaleLabel,
        vadWindowCount: vad.windowCount,
        filenameScore,
        consensusScore,
        finalScore,
        syncPotentialScore,
      };
    }

    // Fallback mode (no audio VAD windows available): Consensus + Release Metadata
    const finalScore = round4(0.65 * consensusScore + 0.35 * filenameScore);
    return {
      ...cand,
      mode: 'consensus',
      rawScore: consensusScore,
      bestScore: consensusScore,
      bestOffsetMs: 0,
      bestScale: 1.0,
      scaleLabel: '1.0x (native)',
      vadWindowCount: 0,
      filenameScore,
      consensusScore,
      finalScore,
      syncPotentialScore: finalScore,
    };
  });

  scored.sort((a, b) => b.finalScore - a.finalScore);
  return scored;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}
