/**
 * Pure-JavaScript Lightweight Voice Activity Detector (VAD).
 *
 * Designed specifically for cross-language subtitle-to-dialogue matching:
 * works identically regardless of spoken language (English, Japanese, Korean,
 * Spanish, etc.) or subtitle language because it detects WHEN human voices
 * speak rather than transcribing words.
 *
 * Signal processing pipeline on 16 kHz mono 16-bit signed PCM (s16le):
 *   1. Voice-band cascaded biquad bandpass filter (300 Hz – 3400 Hz)
 *      -> strips low-frequency rumble/bass/explosions and high-frequency hiss
 *   2. 20 ms sub-frame acoustic features:
 *      - Voice-band energy (dB)
 *      - Voice-to-broadband energy ratio (distinguishes speech from bass/SFX)
 *      - Zero-crossing rate (distinguishes speech formants from broadband noise)
 *   3. Syllabic envelope modulation (~0.8 s sliding window):
 *      - Human speech fluctuates at 2–8 Hz; steady drones/rain/ambient music do not
 *   4. Adaptive ambient noise-floor estimation (percentile tracker)
 *   5. 100 ms (10 Hz) aggregation + morphological hangover & spike removal
 */

import { FRAMES_PER_SEC } from './srt.js';

export const VAD_SAMPLE_RATE = 16000;
const SUBFRAME_MS = 20;
const SUBFRAME_SAMPLES = (VAD_SAMPLE_RATE * SUBFRAME_MS) / 1000; // 320 samples
const SUBFRAMES_PER_OUT_FRAME = Math.round(1000 / FRAMES_PER_SEC / SUBFRAME_MS); // 5

/**
 * Create a 2nd-order Direct Form II Transposed Biquad IIR filter.
 */
function createBiquad(type, cutoffHz, sampleRate, Q = 0.70710678) {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Q);

  let b0;
  let b1;
  let b2;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha;

  if (type === 'highpass') {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
  } else {
    // lowpass
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
  }

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let z1 = 0;
  let z2 = 0;

  return function processSample(x) {
    const y = nb0 * x + z1;
    z1 = nb1 * x - na1 * y + z2;
    z2 = nb2 * x - na2 * y;
    return y;
  };
}

/**
 * Compute percentile p (0..1) of a numeric array.
 */
function percentile(values, p) {
  if (values.length === 0) return -80;
  const sorted = Float64Array.from(values).sort();
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[idx];
}

/**
 * Analyze a 16 kHz mono 16-bit signed little-endian PCM Buffer and produce
 * a 10 Hz (100 ms per frame) binary speech activity timeline (Uint8Array of 0/1)
 * plus diagnostic summary stats.
 *
 * @param {Buffer} pcmBuffer - Raw s16le 16kHz mono PCM bytes
 * @param {object} [options]
 * @returns {{ frames: Uint8Array, durationSec: number, speechRatio: number, noiseFloorDb: number }}
 */
export function detectVoiceActivity(pcmBuffer, options = {}) {
  const sampleRate = options.sampleRate || VAD_SAMPLE_RATE;
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  if (totalSamples < SUBFRAME_SAMPLES) {
    return {
      frames: new Uint8Array(0),
      durationSec: 0,
      speechRatio: 0,
      noiseFloorDb: -80,
    };
  }

  const numSubFrames = Math.floor(totalSamples / SUBFRAME_SAMPLES);
  const voiceDb = new Float32Array(numSubFrames);
  const voiceRatio = new Float32Array(numSubFrames);
  const zcrArr = new Float32Array(numSubFrames);

  // Voice-band bandpass (300 Hz – 3400 Hz)
  const hp300 = createBiquad('highpass', 300, sampleRate, 0.7071);
  const lp3400 = createBiquad('lowpass', 3400, sampleRate, 0.7071);

  for (let sf = 0; sf < numSubFrames; sf++) {
    const baseSample = sf * SUBFRAME_SAMPLES;
    let sumTotalSq = 0;
    let sumVoiceSq = 0;
    let crossings = 0;
    let prevFiltered = 0;

    for (let i = 0; i < SUBFRAME_SAMPLES; i++) {
      const rawInt = pcmBuffer.readInt16LE((baseSample + i) * 2);
      const x = rawInt / 32768;
      sumTotalSq += x * x;

      const filtered = lp3400(hp300(x));
      sumVoiceSq += filtered * filtered;

      if (i > 0 && ((filtered >= 0 && prevFiltered < 0) || (filtered < 0 && prevFiltered >= 0))) {
        crossings++;
      }
      prevFiltered = filtered;
    }

    const totalEnergy = sumTotalSq / SUBFRAME_SAMPLES;
    const vEnergy = sumVoiceSq / SUBFRAME_SAMPLES;
    voiceDb[sf] = 10 * Math.log10(vEnergy + 1e-12);
    voiceRatio[sf] = vEnergy / (totalEnergy + 1e-12);
    zcrArr[sf] = crossings / SUBFRAME_SAMPLES;
  }

  // Estimate ambient noise floor using the 20th percentile of non-silent frames
  const nonSilentDb = [];
  for (let sf = 0; sf < numSubFrames; sf++) {
    if (voiceDb[sf] > -75) nonSilentDb.push(voiceDb[sf]);
  }
  const noiseFloorDb =
    nonSilentDb.length > 10 ? percentile(nonSilentDb, 0.2) : -65;
  const peakVoiceDb =
    nonSilentDb.length > 10 ? percentile(nonSilentDb, 0.92) : -30;

  // Dynamic threshold sits comfortably above ambient noise, adapted to scene loudness
  const dynamicMargin = Math.max(5.0, Math.min(10.0, (peakVoiceDb - noiseFloorDb) * 0.32));
  const speechThresholdDb = Math.max(-52, noiseFloorDb + dynamicMargin);

  // Compute local syllabic envelope modulation (std-dev of voiceDb in ±0.4s window)
  const modHalfWin = 20; // 20 * 20ms = 400ms each side
  const subFrameSpeech = new Uint8Array(numSubFrames);

  for (let sf = 0; sf < numSubFrames; sf++) {
    const db = voiceDb[sf];
    if (db < speechThresholdDb) continue;

    const vr = voiceRatio[sf];
    const zcr = zcrArr[sf];

    // Voice-band must carry meaningful portion of energy (filters deep bass & ultra-high hiss)
    if (vr < 0.24) continue;
    // Human vocal formants stay inside a well-bounded ZCR band
    if (zcr < 0.012 || zcr > 0.48) continue;

    // Check syllabic modulation across surrounding 0.8s window to reject steady drones/hums
    const wStart = Math.max(0, sf - modHalfWin);
    const wEnd = Math.min(numSubFrames - 1, sf + modHalfWin);
    let mean = 0;
    let count = 0;
    for (let j = wStart; j <= wEnd; j++) {
      mean += voiceDb[j];
      count++;
    }
    mean /= count;

    let variance = 0;
    for (let j = wStart; j <= wEnd; j++) {
      const d = voiceDb[j] - mean;
      variance += d * d;
    }
    const stdDb = Math.sqrt(variance / count);

    const snrDb = db - noiseFloorDb;
    // Accept if clear syllabic modulation OR strongly dominant speech-band energy
    if (stdDb >= 1.6 || (snrDb >= 11 && vr >= 0.45)) {
      subFrameSpeech[sf] = 1;
    }
  }

  // Downsample 20 ms sub-frames to 100 ms (10 Hz) output frames
  const numOutFrames = Math.floor(numSubFrames / SUBFRAMES_PER_OUT_FRAME);
  const outFrames = new Uint8Array(numOutFrames);

  for (let f = 0; f < numOutFrames; f++) {
    let active = 0;
    const base = f * SUBFRAMES_PER_OUT_FRAME;
    for (let k = 0; k < SUBFRAMES_PER_OUT_FRAME; k++) {
      active += subFrameSpeech[base + k];
    }
    outFrames[f] = active >= 2 ? 1 : 0;
  }

  // Morphological smoothing:
  // 1) Bridge brief intra-sentence pauses <= 400 ms (4 frames)
  bridgeShortGaps(outFrames, 4);
  // 2) Drop isolated 100 ms spikes (clicks, gunshots, door slams)
  dropShortBursts(outFrames, 1);

  let activeCount = 0;
  for (let f = 0; f < numOutFrames; f++) activeCount += outFrames[f];

  return {
    frames: outFrames,
    durationSec: numOutFrames / FRAMES_PER_SEC,
    speechRatio: numOutFrames > 0 ? activeCount / numOutFrames : 0,
    noiseFloorDb: Math.round(noiseFloorDb * 10) / 10,
  };
}

function bridgeShortGaps(frames, maxGapFrames) {
  let i = 0;
  while (i < frames.length) {
    if (frames[i] === 0) {
      const start = i;
      while (i < frames.length && frames[i] === 0) i++;
      const gapLen = i - start;
      if (start > 0 && i < frames.length && gapLen <= maxGapFrames) {
        for (let k = start; k < i; k++) frames[k] = 1;
      }
    } else {
      i++;
    }
  }
}

function dropShortBursts(frames, maxSpikeFrames) {
  let i = 0;
  while (i < frames.length) {
    if (frames[i] === 1) {
      const start = i;
      while (i < frames.length && frames[i] === 1) i++;
      const burstLen = i - start;
      if (burstLen <= maxSpikeFrames) {
        for (let k = start; k < i; k++) frames[k] = 0;
      }
    } else {
      i++;
    }
  }
}
