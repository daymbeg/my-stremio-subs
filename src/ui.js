/**
 * Web Configuration & Live Diagnostics Dashboard for SubMatch VAD.
 * Served at /configure and /:config/configure with zero frontend build step.
 */

import { COMMON_LANGUAGES, PRESET_SUBTITLE_ADDONS } from './config.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderConfigurePage({
  config,
  publicOrigin,
  lanUrls = [],
  ffmpegAvailable = false,
}) {
  const initialJson = JSON.stringify(config).replace(/</g, '\\u003c');
  const presetsJson = JSON.stringify(PRESET_SUBTITLE_ADDONS).replace(/</g, '\\u003c');
  const langsJson = JSON.stringify(COMMON_LANGUAGES).replace(/</g, '\\u003c');
  const lanListHtml =
    lanUrls.length > 0
      ? lanUrls.map((u) => `<code>${escapeHtml(u)}</code>`).join(' &nbsp; ')
      : `<code>${escapeHtml(publicOrigin)}</code>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SubMatch VAD — Stremio Subtitle Matcher for Google TV</title>
  <style>
    :root {
      --bg: #0b0d17;
      --card: rgba(20, 24, 42, 0.85);
      --border: rgba(139, 92, 246, 0.25);
      --accent: #8b5cf6;
      --accent-2: #22d3ee;
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --text: #eef2ff;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: radial-gradient(circle at 15% 10%, #1e1b4b 0%, var(--bg) 52%),
                  radial-gradient(circle at 85% 90%, #083344 0%, var(--bg) 50%);
      color: var(--text);
      min-height: 100vh;
      padding: 28px 16px 64px;
      line-height: 1.5;
    }
    .container { max-width: 860px; margin: 0 auto; }
    .hero {
      text-align: center;
      margin-bottom: 28px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.4px;
      border: 1px solid var(--border);
      background: rgba(139, 92, 246, 0.14);
      color: #ddd6fe;
      margin-bottom: 12px;
    }
    .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: ${ffmpegAvailable ? 'var(--ok)' : 'var(--warn)'};
      box-shadow: 0 0 10px ${ffmpegAvailable ? 'var(--ok)' : 'var(--warn)'};
    }
    h1 {
      margin: 0 0 8px;
      font-size: 32px;
      background: linear-gradient(90deg, #fff, #c4b5fd, #67e8f9);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .subtitle {
      margin: 0 auto;
      max-width: 650px;
      color: var(--muted);
      font-size: 15px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 22px 24px;
      margin-bottom: 18px;
      backdrop-filter: blur(12px);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    .card h2 {
      margin: 0 0 6px;
      font-size: 18px;
      color: #fff;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .card p.hint {
      margin: 0 0 14px;
      font-size: 13px;
      color: var(--muted);
    }
    .status-banner {
      padding: 12px 16px;
      border-radius: 12px;
      font-size: 13px;
      margin-bottom: 18px;
      border: 1px solid ${ffmpegAvailable ? 'rgba(52,211,153,0.35)' : 'rgba(251,191,36,0.4)'};
      background: ${ffmpegAvailable ? 'rgba(52,211,153,0.08)' : 'rgba(251,191,36,0.08)'};
      color: ${ffmpegAvailable ? '#a7f3d0' : '#fde68a'};
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      color: #e2e8f0;
    }
    input[type="text"], input[type="number"], textarea, select {
      width: 100%;
      background: rgba(10, 13, 26, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.28);
      color: var(--text);
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 14px;
      font-family: inherit;
      outline: none;
    }
    input:focus, textarea:focus, select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(139, 92, 246, 0.2);
    }
    textarea { min-height: 78px; resize: vertical; font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    @media (max-width: 640px) { .row { grid-template-columns: 1fr; } }
    .chips {
      display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px;
    }
    .chip {
      padding: 6px 11px;
      border-radius: 999px;
      border: 1px solid rgba(148, 163, 184, 0.3);
      background: rgba(15, 23, 42, 0.7);
      color: var(--muted);
      font-size: 12.5px;
      cursor: pointer;
      user-select: none;
      transition: all 0.15s;
    }
    .chip:hover { border-color: var(--accent); color: #fff; }
    .chip.active {
      background: rgba(139, 92, 246, 0.28);
      border-color: var(--accent);
      color: #fff;
      font-weight: 600;
    }
    .preset-btn {
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px solid rgba(34, 211, 238, 0.35);
      background: rgba(34, 211, 238, 0.1);
      color: #a5f3fc;
      font-size: 12px;
      cursor: pointer;
    }
    .preset-btn:hover { background: rgba(34, 211, 238, 0.2); }
    .toggles { display: grid; gap: 10px; margin-top: 8px; }
    .toggle-row {
      display: flex; align-items: flex-start; gap: 10px;
      padding: 10px 12px; border-radius: 10px;
      background: rgba(15, 23, 42, 0.55);
      border: 1px solid rgba(148, 163, 184, 0.15);
    }
    .toggle-row input { width: auto; margin-top: 3px; accent-color: var(--accent); }
    .toggle-row span { font-size: 13px; color: var(--muted); display: block; }
    .toggle-row strong { font-size: 14px; color: #fff; }
    .actions {
      display: flex; flex-wrap: wrap; gap: 12px; margin-top: 16px;
    }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      padding: 12px 20px; border-radius: 12px; border: none;
      font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none;
      transition: transform 0.1s, opacity 0.15s;
    }
    .btn:active { transform: scale(0.98); }
    .btn-primary {
      background: linear-gradient(135deg, var(--accent), #6366f1);
      color: #fff;
      box-shadow: 0 6px 20px rgba(139, 92, 246, 0.35);
    }
    .btn-secondary {
      background: rgba(30, 41, 59, 0.9);
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.3);
    }
    .manifest-box {
      margin-top: 14px;
      padding: 12px;
      border-radius: 10px;
      background: rgba(2, 6, 23, 0.85);
      border: 1px solid rgba(139, 92, 246, 0.3);
      font-family: ui-monospace, Consolas, monospace;
      font-size: 12px;
      word-break: break-all;
      color: #a5f3fc;
    }
    .steps {
      margin: 8px 0 0;
      padding-left: 20px;
      font-size: 13.5px;
      color: #cbd5e1;
    }
    .steps li { margin-bottom: 6px; }
    .activity-item {
      padding: 10px 12px;
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.65);
      border: 1px solid rgba(148, 163, 184, 0.15);
      margin-bottom: 8px;
      font-size: 12.5px;
    }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      margin-right: 6px;
    }
    .pill-vad { background: rgba(52, 211, 153, 0.2); color: #6ee7b7; }
    .pill-ref { background: rgba(34, 211, 238, 0.2); color: #67e8f9; }
    .pill-cons { background: rgba(251, 191, 36, 0.2); color: #fde68a; }
    .activity-reason { color: var(--muted); font-size: 11.5px; margin-top: 4px; }
    code {
      background: rgba(148, 163, 184, 0.15);
      padding: 2px 6px;
      border-radius: 6px;
      font-size: 12px;
      color: #e2e8f0;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="hero">
      <div class="badge">
        <span class="dot"></span>
        ${ffmpegAvailable ? 'Audio VAD Engine Ready (ffmpeg detected)' : 'Consensus Mode (install ffmpeg for live Audio VAD)'}
      </div>
      <h1>SubMatch VAD</h1>
      <p class="subtitle">
        Matches &amp; auto-syncs Stremio subtitles to the real spoken conversation using lightweight Voice Activity Detection — works across different audio &amp; subtitle languages on Google TV.
      </p>
    </div>

    <div class="status-banner">
      ${
        ffmpegAvailable
          ? '<strong>Live Audio VAD is active:</strong> When you wrap your stream addon below, SubMatch samples short audio windows via HTTP range requests, detects exact voice timings, ranks every available subtitle, and places an auto-synced track at #1.'
          : '<strong>Note:</strong> <code>ffmpeg</code> was not detected on this server. Install ffmpeg (or run via the included Docker image) to enable live audio speech-timing VAD. Without ffmpeg, SubMatch still ranks subtitles using cross-subtitle timing consensus &amp; release matching.'
      }
    </div>

    <div class="card">
      <h2>1. Preferred Subtitle Languages</h2>
      <p class="hint">Select the subtitle language(s) you want scanned and ranked. Speech-timing VAD works even when the spoken audio is a completely different language (e.g. English/Japanese audio with your translated subtitles).</p>
      <div class="chips" id="langChips"></div>
      <div style="margin-top:12px;">
        <label for="customLangs">Or type ISO-639-2 codes (comma-separated, e.g. <code>eng, heb, ara, spa</code>)</label>
        <input type="text" id="customLangs" placeholder="eng, spa" />
      </div>
    </div>

    <div class="card">
      <h2>2. Stream Addon URLs (Enables Live Audio VAD)</h2>
      <p class="hint">
        Because Stremio does not pass the playing video URL to standalone subtitle addons, paste your stream addon manifest URL(s) here (e.g. Torrentio, Comet, MediaFusion). SubMatch uses a zero-bandwidth <strong>302 redirect</strong> when you press play so Google TV streams directly while SubMatch listens to speech timings in the background.
      </p>
      <label for="streamAddons">Stream Addon Manifest URLs (one per line — optional for Consensus-only mode)</label>
      <textarea id="streamAddons" placeholder="https://torrentio.strem.fun/.../manifest.json"></textarea>
    </div>

    <div class="card">
      <h2>3. Subtitle Addon Sources</h2>
      <p class="hint">SubMatch fetches all available subtitles from these addons, scores every candidate against the conversation, and returns them ranked best-first.</p>
      <div class="chips" id="subPresets" style="margin-bottom:10px;"></div>
      <label for="subtitleAddons">Subtitle Addon Manifest URLs (one per line)</label>
      <textarea id="subtitleAddons"></textarea>
    </div>

    <div class="card">
      <h2>4. Matching &amp; Google TV Options</h2>
      <div class="toggles">
        <label class="toggle-row">
          <input type="checkbox" id="autoSyncTop" />
          <div>
            <strong>Auto-Sync #1 Subtitle to Spoken Dialogue</strong>
            <span>If the best subtitle is shifted (e.g. +2.4s) or has 25↔23.976 fps drift, serve a freshly re-timed copy at position #1.</span>
          </div>
        </label>
        <label class="toggle-row">
          <input type="checkbox" id="showTvBanner" />
          <div>
            <strong>Show 4-Second Match Info Banner on TV</strong>
            <span>Briefly displays e.g. <code>[SubMatch VAD • 92% voice match • synced +1.6s]</code> at 00:00:01 so you know which match was applied on Google TV.</span>
          </div>
        </label>
        <label class="toggle-row">
          <input type="checkbox" id="detectFpsDrift" />
          <div>
            <strong>Detect Framerate Drift (23.976 ↔ 25 fps)</strong>
            <span>Compares multiple audio windows across the movie/episode to catch gradual sync drift.</span>
          </div>
        </label>
      </div>
      <div class="row" style="margin-top:14px;">
        <div>
          <label for="maxCandidates">Max Subtitles to Scan per Request (3–25)</label>
          <input type="number" id="maxCandidates" min="3" max="25" />
        </div>
        <div>
          <label for="maxShiftSec">Max Sync Offset Search (± seconds, 5–90)</label>
          <input type="number" id="maxShiftSec" min="5" max="90" />
        </div>
      </div>
    </div>

    <div class="card">
      <h2>5. Install on Stremio &amp; Google TV</h2>
      <p class="hint">Install this addon once in Stremio on your phone or PC while logged into your Stremio account — it automatically syncs to your <strong>Google TV Stremio app</strong>.</p>
      <div class="actions">
        <a id="installBtn" class="btn btn-primary" href="#">Install in Stremio</a>
        <button id="copyBtn" class="btn btn-secondary" type="button">Copy Manifest URL</button>
      </div>
      <div class="manifest-box" id="manifestUrlBox"></div>
      <ol class="steps">
        <li>Server address(es) reachable on your network: ${lanListHtml}</li>
        <li>For Google TV, deploy via Docker/Render (HTTPS) or expose your local PC port via Cloudflare Tunnel so Google TV can always reach the addon.</li>
        <li>On Google TV, play a stream labeled <code>[VAD]</code>, open the Subtitles menu, and pick <strong>SubMatch VAD #1</strong>!</li>
      </ol>
    </div>

    <div class="card">
      <h2>Live Match Diagnostics</h2>
      <p class="hint">Recent subtitle scans and voice-activity match scores appear here in real time.</p>
      <div id="activityList"><em style="color:var(--muted);font-size:13px;">Loading recent activity...</em></div>
    </div>
  </div>

  <script>
    const INITIAL = ${initialJson};
    const PRESETS = ${presetsJson};
    const COMMON_LANGS = ${langsJson};
    const ORIGIN = ${JSON.stringify(publicOrigin)};

    const state = {
      languages: [...(INITIAL.languages || ['eng'])],
      referenceLang: INITIAL.referenceLang || 'eng',
      streamAddons: [...(INITIAL.streamAddons || [])],
      subtitleAddons: [...(INITIAL.subtitleAddons || [])],
      autoSyncTop: Boolean(INITIAL.autoSyncTop),
      showTvBanner: Boolean(INITIAL.showTvBanner),
      detectFpsDrift: Boolean(INITIAL.detectFpsDrift),
      maxCandidates: Number(INITIAL.maxCandidates || 12),
      maxShiftSec: Number(INITIAL.maxShiftSec || 45),
      probeWaitMs: Number(INITIAL.probeWaitMs || 9500),
    };

    const els = {
      langChips: document.getElementById('langChips'),
      customLangs: document.getElementById('customLangs'),
      streamAddons: document.getElementById('streamAddons'),
      subtitleAddons: document.getElementById('subtitleAddons'),
      subPresets: document.getElementById('subPresets'),
      autoSyncTop: document.getElementById('autoSyncTop'),
      showTvBanner: document.getElementById('showTvBanner'),
      detectFpsDrift: document.getElementById('detectFpsDrift'),
      maxCandidates: document.getElementById('maxCandidates'),
      maxShiftSec: document.getElementById('maxShiftSec'),
      installBtn: document.getElementById('installBtn'),
      copyBtn: document.getElementById('copyBtn'),
      manifestUrlBox: document.getElementById('manifestUrlBox'),
      activityList: document.getElementById('activityList'),
    };

    function toBase64Url(str) {
      const bytes = new TextEncoder().encode(str);
      let bin = '';
      bytes.forEach((b) => (bin += String.fromCharCode(b)));
      return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    }

    function renderLangChips() {
      els.langChips.innerHTML = '';
      for (const item of COMMON_LANGS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chip' + (state.languages.includes(item.code) ? ' active' : '');
        btn.textContent = item.label + ' (' + item.code + ')';
        btn.onclick = () => {
          if (state.languages.includes(item.code)) {
            if (state.languages.length > 1) {
              state.languages = state.languages.filter((l) => l !== item.code);
            }
          } else {
            state.languages.push(item.code);
          }
          els.customLangs.value = state.languages.join(', ');
          renderLangChips();
          updateManifestLink();
        };
        els.langChips.appendChild(btn);
      }
    }

    function renderPresets() {
      els.subPresets.innerHTML = '';
      for (const p of PRESETS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'preset-btn';
        btn.textContent = '+ ' + p.name;
        btn.title = p.note;
        btn.onclick = () => {
          const lines = els.subtitleAddons.value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
          if (!lines.includes(p.url)) {
            lines.push(p.url);
            els.subtitleAddons.value = lines.join('\\n');
            syncFromInputs();
          }
        };
        els.subPresets.appendChild(btn);
      }
    }

    function syncFromInputs() {
      const parsedLangs = els.customLangs.value
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (parsedLangs.length > 0) state.languages = [...new Set(parsedLangs)];

      state.streamAddons = els.streamAddons.value
        .split(/\\r?\\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      state.subtitleAddons = els.subtitleAddons.value
        .split(/\\r?\\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      state.autoSyncTop = els.autoSyncTop.checked;
      state.showTvBanner = els.showTvBanner.checked;
      state.detectFpsDrift = els.detectFpsDrift.checked;
      state.maxCandidates = Math.max(3, Math.min(25, Number(els.maxCandidates.value) || 12));
      state.maxShiftSec = Math.max(5, Math.min(90, Number(els.maxShiftSec.value) || 45));
      renderLangChips();
      updateManifestLink();
    }

    function updateManifestLink() {
      const encoded = toBase64Url(JSON.stringify(state));
      const manifestUrl = ORIGIN.replace(/\\/+$/, '') + '/' + encoded + '/manifest.json';
      els.manifestUrlBox.textContent = manifestUrl;
      const stremioUrl = 'stremio://' + manifestUrl.replace(/^https?:\\/\\//, '');
      els.installBtn.href = stremioUrl;
    }

    els.copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(els.manifestUrlBox.textContent);
        els.copyBtn.textContent = 'Copied!';
        setTimeout(() => (els.copyBtn.textContent = 'Copy Manifest URL'), 1500);
      } catch {
        prompt('Copy this Manifest URL:', els.manifestUrlBox.textContent);
      }
    };

    // Hydrate initial form values
    els.customLangs.value = state.languages.join(', ');
    els.streamAddons.value = state.streamAddons.join('\\n');
    els.subtitleAddons.value = state.subtitleAddons.join('\\n');
    els.autoSyncTop.checked = state.autoSyncTop;
    els.showTvBanner.checked = state.showTvBanner;
    els.detectFpsDrift.checked = state.detectFpsDrift;
    els.maxCandidates.value = state.maxCandidates;
    els.maxShiftSec.value = state.maxShiftSec;

    ['input', 'change'].forEach((ev) => {
      els.customLangs.addEventListener(ev, syncFromInputs);
      els.streamAddons.addEventListener(ev, syncFromInputs);
      els.subtitleAddons.addEventListener(ev, syncFromInputs);
      els.autoSyncTop.addEventListener(ev, syncFromInputs);
      els.showTvBanner.addEventListener(ev, syncFromInputs);
      els.detectFpsDrift.addEventListener(ev, syncFromInputs);
      els.maxCandidates.addEventListener(ev, syncFromInputs);
      els.maxShiftSec.addEventListener(ev, syncFromInputs);
    });

    renderLangChips();
    renderPresets();
    updateManifestLink();

    async function refreshActivity() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        const list = data.recentActivity || [];
        const probes = data.recentProbes || [];
        if (list.length === 0 && probes.length === 0) {
          els.activityList.innerHTML = '<em style="color:var(--muted);font-size:13px;">No subtitle matches yet. Play a movie or episode in Stremio to see live VAD scores here.</em>';
          return;
        }
        const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        let html = '';
        if (probes.length > 0) {
          html += '<div class="activity-item" style="border-color:rgba(139,92,246,0.35);">' +
            '<strong>Audio Probes:</strong> ' +
            probes.slice(0, 4).map((p) => {
              const st = p.status === 'ready'
                ? '<span style="color:var(--ok)">ready (' + p.windows + 'w)</span>'
                : p.status === 'probing'
                ? '<span style="color:var(--accent-2)">probing...</span>'
                : '<span style="color:var(--danger)">' + esc(p.status) + (p.error ? ': ' + esc(p.error) : '') + '</span>';
              return '<code>' + esc(p.id) + '</code> ' + st;
            }).join(' &nbsp;|&nbsp; ') +
            '</div>';
        }
        html += list.slice(0, 10).map((item) => {
          const pill = item.mode === 'vad'
            ? '<span class="pill pill-vad">AUDIO VAD</span>'
            : item.mode === 'ref-sub'
            ? '<span class="pill pill-ref">REF-SUB SYNC</span>'
            : '<span class="pill pill-cons">CONSENSUS</span>';
          const rawPct = Math.round((item.rawScore ?? item.topScore ?? 0) * 100);
          const pct = Math.round((item.topScore || 0) * 100);
          const scoreText = (item.mode === 'vad' || item.mode === 'ref-sub') && pct > rawPct + 2
            ? rawPct + '% &rarr; <strong>' + pct + '%</strong>'
            : '<strong>' + pct + '%</strong>';
          const shift = item.topOffsetMs ? ((item.topOffsetMs > 0 ? '+' : '') + (item.topOffsetMs / 1000).toFixed(1) + 's') : '0.0s';
          const reasonHtml = item.reason ? '<div class="activity-reason">' + esc(item.reason) + '</div>' : '';
          return '<div class="activity-item">' +
            pill +
            '<strong>' + esc(item.mediaId) + '</strong> (' + esc(item.lang) + ') &bull; ' +
            'Scanned ' + Number(item.scannedCount || 0) + ' subs &bull; ' +
            'Match: ' + scoreText + ' (shift ' + shift + (item.scaleLabel && item.scaleLabel !== '1.0x (native)' ? ', ' + esc(item.scaleLabel) : '') + ')' +
            reasonHtml +
            '</div>';
        }).join('');
        els.activityList.innerHTML = html;
      } catch {
        // ignore transient network errors
      }
    }

    refreshActivity();
    setInterval(refreshActivity, 5000);
  </script>
</body>
</html>`;
}
