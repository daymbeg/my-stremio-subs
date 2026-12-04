/**
 * Subtitle-to-Conversation Speech-Timing Matcher & Sync Estimator.
 *
 * Compares candidate subtitles against:
 *   1. Live Audio Voice Activity Detection (VAD) timelines (Tier 1)
 *      - Works across ANY language pair (e.g. English/Japanese audio + Turkish/Arabic/Hebrew subs)
 *      - Fast coarse-to-fine offset sweep (±45s default, up to ±90s) at 100ms resolution
 *      - Detects cinema/PAL framerate drift (23.976 <-> 25 fps, 24 <-> 23.976 fps)
 *   2. Reference-Subtitle Timing Sync (Tier 2 — ideal for P2P torrents & translated subs)
 *      - Uses the hash/release-matched original-language subtitle (e.g. English) for the exact
 *        playing video file as a 3-window speech-timing reference to rank & auto-sync translated subs!
 *   3. Inter-subtitle timing consensus + release filename intelligence (Tier 3 fallback)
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
 * Dilate a binary 10 Hz timeline by ±200ms into a soft-edge Float32Array so
 * natural subtitle reading padding doesn't unfairly penalize true matches.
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
 * Compute alignment score (0..1) between a soft reference timeline and a slice of
 * a soft subtitle timeline starting at `subOffset`.
 */
function computeWindowOverlap(refSoft, subSoftExt, subOffset, length) {
  let sumV = 0;
  let sumS = 0;
  let sumVS = 0;
  let sumV2 = 0;
  let sumS2 = 0;
  let softMinSum = 0;

  for (let i = 0; i < length; i++) {
    const v = refSoft[i];
    const s = subSoftExt[subOffset + i];
    sumV += v;
    sumS += s;
    sumVS += v * s;
    sumV2 += v * v;
    sumS2 += s * s;
    softMinSum += v < s ? v : s;
  }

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

  const score = 0.58 * f1 + 0.42 * corr;
  const weight = Math.min(1, sumV / (length * 0.25));

  return { score, f1, corr, weight };
}

/**
 * Build 3 spaced 120-second speech-timing reference windows from a trusted
 * reference subtitle (e.g., hash-matched English subtitle for the playing file).
 */
export function buildReferenceWindowsFromCues(refCues) {
  if (!refCues || refCues.length < 10) return [];
  const speech = refCues.filter((c) => c.isSpeech);
  if (speech.length < 8) return [];

  const firstSec = speech[0].startMs / 1000;
  const lastSec = speech[speech.length - 1].endMs / 1000;
  const span = lastSec - firstSec;
  if (span < 120) {
    const startSec = Math.max(0, Math.floor(firstSec));
    const durationSec = Math.min(120, Math.max(30, Math.ceil(span)));
    return [
      {
        startSec,
        durationSec,
        frames: cuesToTimeline(speech, startSec, durationSec, { speechOnly: true }),
      },
    ];
  }

  const fractions = [0.15, 0.48, 0.78];
  const windowDur = Math.min(120, Math.max(45, Math.floor(span * 0.12)));

  return fractions.map((frac) => {
    const startSec = Math.max(0, Math.floor(firstSec + span * frac - windowDur * 0.5));
    return {
      startSec,
      durationSec: windowDur,
      frames: cuesToTimeline(speech, startSec, windowDur, { speechOnly: true }),
    };
  });
}

/**
 * Pick the most trustworthy reference subtitle from upstream results (e.g. English).
 * Upstream addons like OpenSubtitles v3 place exact videoHash matches first, so we
 * combine upstream rank order, filename similarity, and peer consensus.
 */
export function pickBestReferenceSubtitle(refCandidates, videoFilename = '') {
  const valid = (refCandidates || []).filter((c) => c.cues && c.cues.length >= 10);
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0];

  const consensus = computeConsensusScores(valid);
  let best = valid[0];
  let bestScore = -1;

  for (let i = 0; i < valid.length; i++) {
    const c = valid[i];
    // Strong prior for #1 (OpenSubtitles puts exact videoHash matches at index 0)
    const rankPrior = 1 / (1 + i * 0.6);
    const fnScore = scoreFilenameMatch(videoFilename, c.hint || c.id || c.url);
    const hashBonus = /m=h|hash/i.test(String(c.url || '') + ' ' + String(c.id || '')) ? 0.2 : 0;
    const score = 0.45 * rankPrior + 0.30 * fnScore + 0.25 * consensus[i] + hashBonus;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  return best;
}

/**
 * Evaluate a single candidate subtitle against one or more speech-timing reference
 * windows (either from live Audio VAD or from a hash-matched Reference Subtitle).
 *
 * Uses a fast 2-stage coarse-to-fine sweep (0.5s coarse across ±maxShiftSec, then
 * 0.1s fine refinement around the top 4 coarse peaks) so ±45s–±90s searches run in ~10ms.
 */
export function matchSubtitleToVad(
  cues,
  vadWindows,
  { maxShiftSec = 45, detectFpsDrift = true } = {}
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

    const evalShift = (k) => {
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

      return {
        avgScore: totalWeight > 0 ? weightedSum / totalWeight : 0,
        validWindows,
      };
    };

    // Always evaluate exact k = 0 for native scale
    if (scaleSpec.scale === 1.0) {
      const zeroRes = evalShift(0);
      rawScore = zeroRes.avgScore;
    }

    // Stage 1: Coarse sweep every 5 frames (0.5s)
    const coarseStep = maxShiftFrames > 100 ? 5 : 1;
    const coarsePeaks = [];

    for (let k = -maxShiftFrames; k <= maxShiftFrames; k += coarseStep) {
      const { avgScore, validWindows } = evalShift(k);
      coarsePeaks.push({ k, avgScore, validWindows });
    }

    // Sort coarse results and refine around the top 4 peaks (plus k = 0)
    coarsePeaks.sort((a, b) => b.avgScore - a.avgScore);
    const candidatesToRefine = new Set([0]);
    for (let p = 0; p < Math.min(4, coarsePeaks.length); p++) {
      const center = coarsePeaks[p].k;
      const radius = coarseStep > 1 ? coarseStep + 3 : 0;
      for (let d = -radius; d <= radius; d++) {
        const k = center + d;
        if (k >= -maxShiftFrames && k <= maxShiftFrames) {
          candidatesToRefine.add(k);
        }
      }
    }

    // Stage 2: Fine evaluation at 100ms precision
    for (const k of candidatesToRefine) {
      const { avgScore, validWindows } = evalShift(k);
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
 * codec, proper/repack, release group).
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
 * Compute Inter-Subtitle Consensus score (0..1) for each candidate subtitle.
 */
export function computeConsensusScores(candidates) {
  const n = candidates.length;
  if (n <= 1) return candidates.map(() => 0.5);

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
    peerScores.sort((a, b) => b - a);
    const topK = Math.max(1, Math.ceil(peerScores.length * 0.5));
    let clusterAvg = 0;
    for (let k = 0; k < topK; k++) clusterAvg += peerScores[k];
    consensus[i] = round4(clusterAvg / topK);
  }

  return consensus;
}

/**
 * Rank candidate subtitles using:
 *   - Tier 1: Live Audio VAD windows (`referenceMode = 'vad'`)
 *   - Tier 2: Reference-Subtitle timing windows (`referenceMode = 'ref-sub'`)
 *   - Tier 3: Inter-Subtitle Consensus + Release Metadata (`consensus`)
 */
export function rankSubtitleCandidates(
  candidates,
  {
    vadWindows = [],
    referenceMode = 'vad',
    videoFilename = '',
    maxShiftSec = 45,
    detectFpsDrift = true,
  } = {}
) {
  const validCandidates = candidates.filter((c) => c.cues && c.cues.length >= 5);
  if (validCandidates.length === 0) return [];

  const hasRefTimeline = Array.isArray(vadWindows) && vadWindows.length > 0;
  const consensusScores = computeConsensusScores(validCandidates);

  const scored = validCandidates.map((cand, idx) => {
    const filenameScore = scoreFilenameMatch(videoFilename, cand.hint || cand.id || cand.url);
    const consensusScore = consensusScores[idx];

    if (hasRefTimeline) {
      const match = matchSubtitleToVad(cand.cues, vadWindows, {
        maxShiftSec,
        detectFpsDrift,
      });

      const finalScore = round4(
        0.65 * match.rawScore +
          0.20 * match.bestScore +
          0.08 * filenameScore +
          0.07 * consensusScore
      );

      const syncPotentialScore = round4(
        0.82 * match.bestScore + 0.10 * consensusScore + 0.08 * filenameScore
      );

      return {
        ...cand,
        mode: referenceMode,
        rawScore: match.rawScore,
        bestScore: match.bestScore,
        bestOffsetMs: match.bestOffsetMs,
        bestScale: match.bestScale,
        scaleLabel: match.scaleLabel,
        vadWindowCount: match.windowCount,
        filenameScore,
        consensusScore,
        finalScore,
        syncPotentialScore,
      };
    }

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
