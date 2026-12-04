/**
 * Configuration encoding, decoding, and defaults for SubMatch VAD Stremio Addon.
 *
 * Stremio configurable addons encode user preferences as base64url JSON in the
 * manifest path:  https://<host>/<base64url-config>/manifest.json
 */

export const DEFAULT_SUBTITLE_ADDONS = [
  'https://opensubtitles-v3.strem.io/manifest.json',
];

export const PRESET_SUBTITLE_ADDONS = [
  {
    name: 'OpenSubtitles v3 (Official)',
    url: 'https://opensubtitles-v3.strem.io/manifest.json',
    note: 'Default Stremio OpenSubtitles addon — great broad coverage',
  },
  {
    name: 'OpenSubtitles Pro',
    url: 'https://opensubtitlesv3-pro.dexter21767.com/manifest.json',
    note: 'Community OpenSubtitles mirror with rich results',
  },
  {
    name: 'SubDL (Community)',
    url: 'https://subdl.strem.top/manifest.json',
    note: 'Strong for translated & non-English subtitles',
  },
];

export const COMMON_LANGUAGES = [
  { code: 'eng', label: 'English' },
  { code: 'ara', label: 'Arabic' },
  { code: 'heb', label: 'Hebrew' },
  { code: 'spa', label: 'Spanish' },
  { code: 'fre', label: 'French' },
  { code: 'ger', label: 'German' },
  { code: 'ita', label: 'Italian' },
  { code: 'por', label: 'Portuguese' },
  { code: 'pob', label: 'Portuguese (Brazil)' },
  { code: 'rus', label: 'Russian' },
  { code: 'tur', label: 'Turkish' },
  { code: 'pol', label: 'Polish' },
  { code: 'dut', label: 'Dutch' },
  { code: 'swe', label: 'Swedish' },
  { code: 'nor', label: 'Norwegian' },
  { code: 'dan', label: 'Danish' },
  { code: 'fin', label: 'Finnish' },
  { code: 'gre', label: 'Greek' },
  { code: 'rum', label: 'Romanian' },
  { code: 'hun', label: 'Hungarian' },
  { code: 'cze', label: 'Czech' },
  { code: 'hrv', label: 'Croatian' },
  { code: 'srp', label: 'Serbian' },
  { code: 'bul', label: 'Bulgarian' },
  { code: 'ukr', label: 'Ukrainian' },
  { code: 'jpn', label: 'Japanese' },
  { code: 'kor', label: 'Korean' },
  { code: 'chi', label: 'Chinese' },
  { code: 'ind', label: 'Indonesian' },
  { code: 'vie', label: 'Vietnamese' },
  { code: 'tha', label: 'Thai' },
  { code: 'hin', label: 'Hindi' },
  { code: 'per', label: 'Persian' },
];

// Map 2-letter ISO-639-1 and alternative 3-letter codes to Stremio's preferred ISO-639-2/B codes
const LANG_ALIASES = {
  en: 'eng',
  ar: 'ara',
  he: 'heb',
  iw: 'heb',
  es: 'spa',
  fr: 'fre',
  fra: 'fre',
  de: 'ger',
  deu: 'ger',
  it: 'ita',
  pt: 'por',
  'pt-br': 'pob',
  pb: 'pob',
  ru: 'rus',
  tr: 'tur',
  pl: 'pol',
  nl: 'dut',
  nld: 'dut',
  sv: 'swe',
  no: 'nor',
  da: 'dan',
  fi: 'fin',
  el: 'gre',
  ell: 'gre',
  ro: 'rum',
  ron: 'rum',
  hu: 'hun',
  cs: 'cze',
  ces: 'cze',
  hr: 'hrv',
  sr: 'srp',
  bg: 'bul',
  uk: 'ukr',
  ja: 'jpn',
  ko: 'kor',
  zh: 'chi',
  zho: 'chi',
  id: 'ind',
  vi: 'vie',
  th: 'tha',
  hi: 'hin',
  fa: 'per',
  fas: 'per',
};

export function normalizeLang(code) {
  if (!code || typeof code !== 'string') return '';
  const cleaned = code.trim().toLowerCase();
  return LANG_ALIASES[cleaned] || cleaned;
}

export const DEFAULT_CONFIG = {
  streamAddons: [],
  subtitleAddons: [...DEFAULT_SUBTITLE_ADDONS],
  languages: ['eng'],
  referenceLang: 'eng',
  autoSyncTop: true,
  showTvBanner: true,
  maxCandidates: 12,
  probeWaitMs: 9500,
  maxShiftSec: 45,
  detectFpsDrift: true,
};

function sanitizeUrlList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    let trimmed = item.trim();
    if (!trimmed) continue;
    // Allow users to paste stremio:// links directly
    if (trimmed.startsWith('stremio://')) {
      trimmed = 'https://' + trimmed.slice('stremio://'.length);
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      // Ensure manifest base normalization stays clean
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // Ignore malformed URLs
    }
  }
  return out;
}

export function normalizeConfig(raw = {}) {
  const languages = Array.isArray(raw.languages)
    ? [...new Set(raw.languages.map(normalizeLang).filter(Boolean))]
    : [...DEFAULT_CONFIG.languages];

  const subtitleAddons = sanitizeUrlList(raw.subtitleAddons);

  return {
    streamAddons: sanitizeUrlList(raw.streamAddons),
    subtitleAddons:
      subtitleAddons.length > 0 ? subtitleAddons : [...DEFAULT_SUBTITLE_ADDONS],
    languages: languages.length > 0 ? languages : [...DEFAULT_CONFIG.languages],
    referenceLang: normalizeLang(raw.referenceLang) || DEFAULT_CONFIG.referenceLang,
    autoSyncTop:
      typeof raw.autoSyncTop === 'boolean'
        ? raw.autoSyncTop
        : DEFAULT_CONFIG.autoSyncTop,
    showTvBanner:
      typeof raw.showTvBanner === 'boolean'
        ? raw.showTvBanner
        : DEFAULT_CONFIG.showTvBanner,
    maxCandidates: clampInt(raw.maxCandidates, 3, 25, DEFAULT_CONFIG.maxCandidates),
    probeWaitMs: clampInt(raw.probeWaitMs, 1000, 20000, DEFAULT_CONFIG.probeWaitMs),
    maxShiftSec: clampInt(raw.maxShiftSec, 5, 90, DEFAULT_CONFIG.maxShiftSec),
    detectFpsDrift:
      typeof raw.detectFpsDrift === 'boolean'
        ? raw.detectFpsDrift
        : DEFAULT_CONFIG.detectFpsDrift,
  };
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function encodeConfig(config) {
  const normalized = normalizeConfig(config);
  return Buffer.from(JSON.stringify(normalized), 'utf8').toString('base64url');
}

export function decodeConfig(token) {
  if (!token || typeof token !== 'string') {
    return normalizeConfig({});
  }
  try {
    const json = Buffer.from(token, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') {
      return normalizeConfig({});
    }
    return normalizeConfig(parsed);
  } catch {
    return normalizeConfig({});
  }
}

/**
 * Strip /manifest.json from an addon manifest URL to get its base URL.
 */
export function addonBaseUrl(manifestUrl) {
  const trimmed = manifestUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/manifest.json')) {
    return trimmed.slice(0, -'/manifest.json'.length);
  }
  return trimmed;
}

/**
 * Build the Stremio manifest object for a given normalized user config.
 */
export function buildManifest(config) {
  const hasStreams = config.streamAddons.length > 0;
  const resources = hasStreams ? ['stream', 'subtitles'] : ['subtitles'];
  const langLabel = config.languages.slice(0, 3).join(', ').toUpperCase();

  return {
    id: 'community.submatch.vad',
    version: '1.0.0',
    name: hasStreams ? `SubMatch VAD (${langLabel})` : `SubMatch Consensus (${langLabel})`,
    description: hasStreams
      ? 'Scans available subtitles, listens to speech timing via lightweight Voice Activity Detection (VAD), ranks best-matching tracks, and auto-syncs the top subtitle for Google TV & Stremio.'
      : 'Scans available subtitles and ranks best-matching tracks using cross-subtitle timing consensus and release matching. Add a stream addon in /configure to enable live Audio VAD matching.',
    logo: 'https://raw.githubusercontent.com/Stremio/stremio-art/master/stremio_icon_white.png',
    resources,
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}
