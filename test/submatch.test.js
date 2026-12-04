/**
 * Automated Unit & Integration Test Suite for SubMatch VAD.
 * Run with: npm test (or `node --test test/*.test.js`)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { encodeConfig, decodeConfig, buildManifest, normalizeLang } from '../src/config.js';
import {
  parseSubtitle,
  cuesToTimeline,
  formatRetimedSrt,
  isSpeechCue,
  FRAMES_PER_SEC,
} from '../src/srt.js';
import { detectVoiceActivity, VAD_SAMPLE_RATE } from '../src/vad.js';
import {
  matchSubtitleToVad,
  rankSubtitleCandidates,
  scoreFilenameMatch,
} from '../src/matcher.js';
import { createAppServer } from '../src/server.js';

/**
 * Helper: synthesize 16 kHz mono 16-bit PCM with realistic voice-band speech bursts
 * (harmonic formants at 450/900/1800 Hz modulated at ~4 Hz syllable rate),
 * optional low-frequency bass rumble (<120 Hz), and quiet ambient noise.
 */
function synthesizeSpeechPcm(durationSec, speechIntervalsSec, { addBassRumble = true } = {}) {
  const totalSamples = Math.round(durationSec * VAD_SAMPLE_RATE);
  const buf = Buffer.alloc(totalSamples * 2);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / VAD_SAMPLE_RATE;
    let inSpeech = false;
    for (const [s, e] of speechIntervalsSec) {
      if (t >= s && t <= e) {
        inSpeech = true;
        break;
      }
    }

    // Subtle background room tone
    let sample = (Math.sin(2 * Math.PI * 60 * t) * 0.002) + ((Math.sin(i * 12.9898) * 43758.5453) % 1) * 0.003;

    // Optional deep bass rumble outside human speech band (80 Hz) during non-speech
    if (addBassRumble && !inSpeech && t >= 12 && t <= 15) {
      sample += 0.25 * Math.sin(2 * Math.PI * 75 * t);
    }

    // Human speech bursts: 450 + 1100 + 2100 Hz formants with 4.5 Hz syllabic modulation
    if (inSpeech) {
      const syllableEnv = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4.5 * t);
      const voice =
        0.18 * Math.sin(2 * Math.PI * 420 * t) +
        0.12 * Math.sin(2 * Math.PI * 1050 * t) +
        0.07 * Math.sin(2 * Math.PI * 2150 * t);
      sample += syllableEnv * voice;
    }

    const clamped = Math.max(-0.99, Math.min(0.99, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }

  return buf;
}

/**
 * Helper: generate an SRT string from [startSec, endSec, text] tuples.
 */
function buildTestSrt(items) {
  const cues = items.map(([s, e, text]) => ({
    startMs: Math.round(s * 1000),
    endMs: Math.round(e * 1000),
    text,
  }));
  return formatRetimedSrt(cues);
}

test('config encode/decode round-trip and language normalization', () => {
  assert.equal(normalizeLang('en'), 'eng');
  assert.equal(normalizeLang('he'), 'heb');
  assert.equal(normalizeLang('pt-br'), 'pob');

  const cfg = {
    streamAddons: ['https://example.com/torrentio/manifest.json'],
    subtitleAddons: ['https://opensubtitles-v3.strem.io/manifest.json'],
    languages: ['he', 'en'],
    autoSyncTop: true,
    showTvBanner: true,
  };
  const token = encodeConfig(cfg);
  const decoded = decodeConfig(token);

  assert.deepEqual(decoded.languages, ['heb', 'eng']);
  assert.equal(decoded.streamAddons.length, 1);

  const manifest = buildManifest(decoded);
  assert.deepEqual(manifest.resources, ['stream', 'subtitles']);
});

test('SRT, WebVTT, ASS parsing and SDH non-speech filtering', () => {
  assert.equal(isSpeechCue('[dramatic music playing]'), false);
  assert.equal(isSpeechCue('♪ La la la ♪'), false);
  assert.equal(isSpeechCue('Synced & corrected by OpenSubtitles'), false);
  assert.equal(isSpeechCue('مرحبا بك في المنزل'), true); // Arabic dialogue
  assert.equal(isSpeechCue('שלום, מה נשמע?'), true); // Hebrew dialogue
  assert.equal(isSpeechCue('Where did everybody go?'), true);

  const srt = `1
00:00:01,000 --> 00:00:03,500
[thunder rumbling]

2
00:00:05,000 --> 00:00:08,200
<i>Hello there, friend!</i>
`;
  const cues = parseSubtitle(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].isSpeech, false);
  assert.equal(cues[1].isSpeech, true);
  assert.equal(cues[1].startMs, 5000);
  assert.equal(cues[1].endMs, 8200);

  const vtt = `WEBVTT

00:10.500 --> 00:13.000
Testing WebVTT cues.
`;
  const vttCues = parseSubtitle(vtt);
  assert.equal(vttCues.length, 1);
  assert.equal(vttCues[0].startMs, 10500);

  const ass = `[Script Info]
Title: Anime

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:01:02.50,0:01:05.00,Default,,0,0,0,,{\\an8}Translated anime line!
`;
  const assCues = parseSubtitle(ass);
  assert.equal(assCues.length, 1);
  assert.equal(assCues[0].startMs, 62500);
  assert.equal(assCues[0].text, 'Translated anime line!');
});

test('DSP Voice Activity Detector separates speech bursts from silence and bass rumble', () => {
  const speechIntervals = [
    [2.0, 5.5],
    [7.0, 10.5],
    [16.5, 20.0],
  ];
  const pcm = synthesizeSpeechPcm(24, speechIntervals, { addBassRumble: true });
  const vad = detectVoiceActivity(pcm);

  assert.equal(vad.frames.length, 240); // 24s * 10 Hz

  // Check active during speech intervals (midpoints)
  assert.equal(vad.frames[35], 1, 'Expected speech detected at 3.5s');
  assert.equal(vad.frames[85], 1, 'Expected speech detected at 8.5s');
  assert.equal(vad.frames[180], 1, 'Expected speech detected at 18.0s');

  // Check inactive during pure silence and low-frequency 75Hz bass rumble (12s-15s)
  assert.equal(vad.frames[5], 0, 'Expected silence at 0.5s');
  assert.equal(vad.frames[135], 0, 'Expected 75Hz bass rumble rejected at 13.5s');
});

test('VAD matcher ranks synced subtitle #1 and recovers exact timing offset & FPS drift', () => {
  // Ground-truth dialogue across two spaced windows (Window 1 at 180s, Window 2 at 780s)
  const w1Speech = [
    [183, 187],
    [190, 194],
    [199, 205],
    [209, 213],
  ];
  const w2Speech = [
    [784, 789],
    [793, 797],
    [802, 807],
    [810, 814],
  ];

  const allTruthCues = [...w1Speech, ...w2Speech].map(([s, e], i) => ({
    startMs: s * 1000,
    endMs: e * 1000,
    text: `Translated line ${i + 1}`,
    isSpeech: true,
  }));

  const vadWindows = [
    { startSec: 180, frames: cuesToTimeline(allTruthCues, 180, 40) },
    { startSec: 780, frames: cuesToTimeline(allTruthCues, 780, 40) },
  ];

  // Candidate A: Already synced!
  const syncedCues = allTruthCues.map((c) => ({ ...c }));

  // Candidate B: Shifted 3.4s TOO EARLY (needs +3400ms to align)
  const shiftedEarlyCues = allTruthCues.map((c) => ({
    ...c,
    startMs: c.startMs - 3400,
    endMs: c.endMs - 3400,
  }));

  // Candidate C: 25 fps subtitle played on 23.976 fps video (timestamps are 23.976/25 smaller)
  const fps25Factor = 23.976023976 / 25;
  const fpsDriftCues = allTruthCues.map((c) => ({
    ...c,
    startMs: Math.round(c.startMs * fps25Factor),
    endMs: Math.round(c.endMs * fps25Factor),
  }));

  // Candidate D: Completely wrong episode / unrelated conversation timing
  const wrongEpisodeCues = [
    [180, 182],
    [195, 198],
    [214, 219],
    [780, 783],
    [798, 801],
    [815, 819],
  ].map(([s, e], i) => ({
    startMs: s * 1000,
    endMs: e * 1000,
    text: `Wrong episode ${i}`,
    isSpeech: true,
  }));

  // Verify exact offset recovery on shifted track
  const shiftMatch = matchSubtitleToVad(shiftedEarlyCues, vadWindows);
  assert.ok(
    Math.abs(shiftMatch.bestOffsetMs - 3400) <= 200,
    `Expected ~+3400ms shift, got ${shiftMatch.bestOffsetMs}ms`
  );
  assert.ok(shiftMatch.bestScore > 0.85, `Expected high synced score, got ${shiftMatch.bestScore}`);

  // Verify 25->23.976 fps drift detection across spaced windows
  const driftMatch = matchSubtitleToVad(fpsDriftCues, vadWindows, { detectFpsDrift: true });
  assert.ok(
    Math.abs(driftMatch.bestScale - 25 / 23.976023976) < 0.002,
    `Expected 25->23.976 scale, got ${driftMatch.bestScale}`
  );

  // Verify overall ranking: Synced #1, Wrong Episode dead last
  const ranked = rankSubtitleCandidates(
    [
      { id: 'wrong', url: 'u4', lang: 'heb', cues: wrongEpisodeCues },
      { id: 'shifted', url: 'u2', lang: 'heb', cues: shiftedEarlyCues },
      { id: 'synced', url: 'u1', lang: 'heb', cues: syncedCues },
    ],
    { vadWindows, videoFilename: 'Show.S01E01.1080p.WEB-DL-FLUX.mkv' }
  );

  assert.equal(ranked[0].id, 'synced');
  assert.equal(ranked[ranked.length - 1].id, 'wrong');
});

test('Release filename scoring prefers matching release group and source', () => {
  const video = 'Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.H.265-FLUX.mkv';
  const exact = scoreFilenameMatch(video, 'Dune.Part.Two.2024.1080p.WEB-DL-FLUX.srt');
  const diff = scoreFilenameMatch(video, 'Dune.Part.Two.2024.BluRay.x264-YIFY.srt');
  assert.ok(exact > diff, `Expected FLUX WEB-DL (${exact}) > YIFY BluRay (${diff})`);
});

test('End-to-end Stremio addon server flow (/stream -> /play 302 -> /subtitles -> /sub.srt)', async () => {
  // 1. Spin up mock upstream Stream + Subtitle addon server
  const truthItems = [
    [182, 186, 'Shalom line one'],
    [189, 193, 'Shalom line two'],
    [197, 201, 'Shalom line three'],
    [205, 209, 'Shalom line four'],
    [212, 216, 'Shalom line five'],
  ];
  // Shifted subtitle (2.5s early -> should be auto-synced +2500ms)
  const shiftedSrt = buildTestSrt(truthItems.map(([s, e, t]) => [s - 2.5, e - 2.5, t]));
  // Bad subtitle (wrong timings)
  const badSrt = buildTestSrt([
    [180, 181.5, 'Wrong 1'],
    [194, 196, 'Wrong 2'],
    [202, 204, 'Wrong 3'],
    [210, 211.5, 'Wrong 4'],
    [217, 219, 'Wrong 5'],
  ]);

  let mockBaseUrl = '';
  const mockUpstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/stream/')) {
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'Torrentio RD',
              title: 'Movie 1080p WEB-DL',
              url: 'https://cdn.example.invalid/movie.mkv',
              behaviorHints: { filename: 'Movie.2024.1080p.WEB-DL-FLUX.mkv', videoSize: 123456789 },
            },
          ],
        })
      );
      return;
    }
    if (req.url.startsWith('/subtitles/')) {
      res.end(
        JSON.stringify({
          subtitles: [
            { id: 'bad-sub', url: `${mockBaseUrl}/files/bad.srt`, lang: 'heb' },
            { id: 'shifted-sub', url: `${mockBaseUrl}/files/shifted.srt`, lang: 'heb' },
          ],
        })
      );
      return;
    }
    if (req.url === '/files/shifted.srt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(shiftedSrt);
      return;
    }
    if (req.url === '/files/bad.srt') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(badSrt);
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const mockPort = mockUpstream.address().port;
  mockBaseUrl = `http://127.0.0.1:${mockPort}`;

  // 2. Spin up SubMatch VAD server (disable live ffmpeg on mock .invalid URL)
  const { server, sessionManager } = createAppServer({ enableBackgroundProbe: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const appPort = server.address().port;
  const appBase = `http://127.0.0.1:${appPort}`;

  try {
    const cfgToken = encodeConfig({
      streamAddons: [`${mockBaseUrl}/manifest.json`],
      subtitleAddons: [`${mockBaseUrl}/manifest.json`],
      languages: ['heb'],
      autoSyncTop: true,
      showTvBanner: true,
    });

    // Step A: Fetch wrapped streams
    const streamRes = await fetch(`${appBase}/${cfgToken}/stream/movie/tt9999999.json`);
    const streamData = await streamRes.json();
    assert.equal(streamData.streams.length, 1);
    assert.ok(streamData.streams[0].name.includes('[VAD]'));
    assert.ok(streamData.streams[0].url.startsWith(`${appBase}/play/`));

    // Step B: Hit /play/:token and verify instant 302 redirect
    const playRes = await fetch(streamData.streams[0].url, { redirect: 'manual' });
    assert.equal(playRes.status, 302);
    assert.equal(playRes.headers.get('location'), 'https://cdn.example.invalid/movie.mkv');

    // Inject known VAD speech window for this playing movie
    const truthCues = parseSubtitle(buildTestSrt(truthItems));
    sessionManager.registerManualProbe({
      id: 'tt9999999',
      streamUrl: 'https://cdn.example.invalid/movie.mkv',
      filename: 'Movie.2024.1080p.WEB-DL-FLUX.mkv',
      videoSize: 123456789,
      windows: [{ startSec: 180, frames: cuesToTimeline(truthCues, 180, 40) }],
    });

    // Step C: Request subtitles as Google TV Stremio does
    const subRes = await fetch(
      `${appBase}/${cfgToken}/subtitles/movie/tt9999999/filename=Movie.2024.1080p.WEB-DL-FLUX.mkv&videoSize=123456789.json`
    );
    const subData = await subRes.json();
    assert.ok(subData.subtitles.length >= 2);

    // #1 should be our auto-synced subtitle served from /sub/:key.srt
    const topSub = subData.subtitles[0];
    assert.ok(topSub.url.startsWith(`${appBase}/sub/`), `Expected synced /sub/ URL, got ${topSub.url}`);

    // Step D: Fetch the auto-synced SRT and confirm cue #1 was shifted forward by ~+2.5s
    const srtRes = await fetch(topSub.url);
    assert.equal(srtRes.status, 200);
    const srtText = await srtRes.text();
    assert.ok(srtText.includes('[SubMatch VAD'), 'Expected Google TV match banner cue');

    const retimedCues = parseSubtitle(srtText);
    const firstDialogue = retimedCues.find((c) => c.text.includes('Shalom line one'));
    assert.ok(firstDialogue, 'Expected dialogue cue in retimed SRT');
    assert.ok(
      Math.abs(firstDialogue.startMs - 182000) <= 250,
      `Expected retimed cue near 182000ms, got ${firstDialogue.startMs}ms`
    );
  } finally {
    server.close();
    mockUpstream.close();
  }
});
