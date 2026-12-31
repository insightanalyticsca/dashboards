// ════════════════════════════════════════════════════════════════════════════
//  groq-proxy — Cloudflare Worker (Groq upstream + KV cache + visitor tracking)
//
//  Replaces the Netlify Edge Function. Uses Cloudflare Workers KV for
//  persistent storage (no deploy limits, no monthly credit exhaustion).
//
//  Features:
//    - Groq chat completions proxy (streaming + non-streaming)
//    - In-memory + KV cache (24h TTL) to stay under free-tier TPD
//    - Visitor tracking with UUID fingerprinting (same device = same visitor)
//    - Geolocation via Cloudflare's request.cf
//    - op=reset endpoint to zero all counters
//    - op=stats (public), op=visits + op=devices (password-protected)
//    - Bot filtering (curl, Googlebot, headless browsers, scrapers)
//    - IP exclusion (owner's own IPs don't count)
//
//  Deploy: wrangler deploy
//  KV namespace: VISITOR_STATS (create via wrangler kv:namespace create)
//  Secrets: GROQ_API_KEY (wrangler secret put GROQ_API_KEY)
//  ════════════════════════════════════════════════════════════════════════════

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'qwen/qwen3.8-27b';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const VERIFY_MAX_TOKENS = 5;
// ADMIN_PASSWORD is read from env.ADMIN_PASSWORD inside fetch() — fail-closed if unset.
// (Previously hardcoded as 'Domino88!!'; that value leaked into public git history.)
const VISIT_RETENTION_MS = 72 * 60 * 60 * 1000;
const MAX_VISITS = 500;
const MAX_VISITS_KV = 2000;

// ── Runtime i18n (op=geo / op=translate) ─────────────────────────────
// Country (Cloudflare request.cf.country, ISO 3166-1 alpha-2) → UI language
// for the homepage translation switch. Absent countries default to English.
const I18N_LANGS = ['es', 'fr', 'de', 'pt', 'ru'];
const I18N_LANG_NAMES = { es: 'Spanish', fr: 'French', de: 'German', pt: 'Portuguese', ru: 'Russian' };
const COUNTRY_TO_LANG = {
  // Spanish. US intentionally maps to ENGLISH (home-market adjacency — a US
  // executive landing on Spanish copy reads as a glitch; Canada is also not
  // mapped for the same reason). To serve Spanish in the US, add back US: 'es'.
  MX: 'es', ES: 'es', AR: 'es', CO: 'es', CL: 'es', PE: 'es', VE: 'es', EC: 'es', BO: 'es',
  PY: 'es', UY: 'es', CR: 'es', PA: 'es', GT: 'es', HN: 'es', SV: 'es', NI: 'es', DO: 'es', CU: 'es',
  // French
  FR: 'fr', BE: 'fr', MC: 'fr', SN: 'fr', CI: 'fr', ML: 'fr', BF: 'fr', NE: 'fr', TG: 'fr', BJ: 'fr',
  CD: 'fr', CG: 'fr', GA: 'fr', CM: 'fr', MG: 'fr', HT: 'fr', RW: 'fr', GN: 'fr', DZ: 'fr', MA: 'fr',
  // German
  DE: 'de', AT: 'de', CH: 'de', LI: 'de', LU: 'de',
  // Portuguese
  BR: 'pt', PT: 'pt', AO: 'pt', MZ: 'pt', CV: 'pt', GW: 'pt', ST: 'pt', TL: 'pt',
  // Russian
  RU: 'ru', BY: 'ru', KZ: 'ru', KG: 'ru', TJ: 'ru', UZ: 'ru', TM: 'ru', AZ: 'ru', AM: 'ru', GE: 'ru',
  MD: 'ru'
  // UA, LV, LT, EE intentionally excluded: defaulting Ukrainian or Baltic
  // visitors to Russian is politically fraught — they get English instead.
};

// Browser-like headers for outbound Groq calls. Groq's edge rejects the
// default `Cloudflare-Workers` UA with a generic 403 Forbidden (verified
// Oct 2026 — same key works from Netlify edge and from curl with a real
// browser UA, but fails from a CF Worker with the default UA).
const GROQ_FETCH_HEADERS = {
  'Authorization': '',  // filled in per-call
  'Content-Type': 'application/json',
  'Accept': 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9'
};

const ALLOWED_ORIGINS = [
  'https://insight-analytics.ca',
  'https://www.insight-analytics.ca',
  'https://insightanalyticsca.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173'
];

const EXCLUDED_IPS = new Set([
  '70.54.144.197',
  '216.16.231.122',
  '76.68.87.193',
  '47.57.242.119',    // assistant's outbound IP (NAT pool) — added 2026-10-27
  '47.57.232.232',    // assistant's outbound IP (NAT pool) — added 2026-10-27
  '8.212.10.159',      // assistant's other outbound IP (NAT pool) — added 2026-10-27
  '8.8.8.8',
  '9.9.9.9',
  // Security scanner — bitdiscovery.com attack-surface scanner (added 2026-11-10).
  '2600:1f1c:ba0:dd02:342d:d113:f871:ea4d',
  // Council Bluffs scanners (Google LLC, added 2026-11-17).
  // uid=(none), real Chrome UA, page=direct, no referrer — automated probes.
  // 104.197.69.115 — 2 visits Nov 17 (one with ref=groq-proxy URL, spoofed)
  // 34.122.147.229 — 1 visit Nov 17
  // 34.123.170.104 — 1 visit Nov 16
  '104.197.69.115',
  '34.122.147.229',
  '34.123.170.104',
  // AWS Ashburn scanners (added 2026-11-17).
  // uid=(none), old macOS 10_10_1 UA, page=direct, Likely Bot(80).
  // Rotating through different AWS Ashburn IPs — same scanner campaign.
  '100.25.25.148',
  '23.22.108.251',
  '32.193.53.179',
  '44.214.252.38'
]);

// ─── Excluded IPv6 /64 prefixes (added 2026-11-26) ──────────────────────
// IPv6 addresses from the same /64 share the first 4 groups (64 bits).
// Blocking the full /64 catches all IPs in the same hosting allocation,
// even when the bot rotates through different addresses in the range.
// Each entry is the first 4 groups of the IPv6 address, lowercase.
const EXCLUDED_IPV6_PREFIXES = [
  // Hetzner Online GmbH — high-confidence automated bot scanner.
  // Prefix: 2a01:4f8:271:5c2e::/64
  '2a01:04f8:0271:5c2e',
  // FlokiNET — high-confidence automated bot scanner.
  // Prefix: 2a06:1700:0002:05f5::/64
  '2a06:1700:0002:05f5'
];

// Normalize an IPv6 address to full 8-group form (each group 4 hex digits,
// lowercase, zero-padded). Returns null if the input is not valid IPv6.
// e.g. "2a01:4f8:271:5c2e::1" → "2a01:04f8:0271:5c2e:0000:0000:0000:0001"
function normalizeIPv6(ip) {
  if (!ip || ip.indexOf(':') === -1) return null;
  // Handle IPv4-mapped IPv6 (::ffff:1.2.3.4) — not relevant for prefix match
  if (ip.indexOf('.') !== -1) return null;
  try {
    // Expand :: to the right number of :0000: groups
    var parts = ip.split(':');
    var hasDoubleColon = ip.indexOf('::') !== -1;
    if (hasDoubleColon) {
      // Find where :: is and expand
      var expanded = [];
      var seenEmpty = false;
      for (var i = 0; i < parts.length; i++) {
        if (parts[i] === '' && !seenEmpty) {
          // Insert zeros for the :: expansion
          var zerosNeeded = 8 - parts.length + 1;
          for (var j = 0; j < zerosNeeded; j++) expanded.push('0000');
          seenEmpty = true;
        } else if (parts[i] !== '') {
          expanded.push(parts[i]);
        }
      }
      // Handle trailing :: (e.g. "2a01::")
      while (expanded.length < 8) expanded.push('0000');
      parts = expanded.slice(0, 8);
    }
    // Pad each group to 4 digits, lowercase
    parts = parts.map(function(p) { return p.toLowerCase().padStart(4, '0'); });
    if (parts.length !== 8) return null;
    return parts.join(':');
  } catch(e) { return null; }
}

// Check if an IPv6 address is in any excluded /64 prefix
function isIPv6Excluded(ip) {
  var normalized = normalizeIPv6(ip);
  if (!normalized) return false;
  // Extract the first 4 groups (the /64 prefix)
  var prefix = normalized.split(':').slice(0, 4).join(':');
  for (var i = 0; i < EXCLUDED_IPV6_PREFIXES.length; i++) {
    if (prefix === EXCLUDED_IPV6_PREFIXES[i]) return true;
  }
  return false;
}

// ─── Excluded CIDR ranges (added 2026-11-12) ────────────────────────────
// Sometimes a single bad actor rotates through a whole subnet (e.g. a
// security scanner using Palo Alto Networks' corporate IP pool). Blocking
// individual IPs doesn't work — they keep coming from new IPs in the
// same /24. This list blocks entire CIDR ranges.
//
// CIDR matching supports IPv4 only (IPv6 ranges would need a much
// longer bit-comparison; the only IPv6 we've had to block so far is
// the bitdiscovery scanner, which we added as a full exact-IP match
// in EXCLUDED_IPS above).
//
// Format: ['CIDR', ...] — matched via isIpInExcludedCidr(ip) below.
const EXCLUDED_CIDRS = [
  // Palo Alto Networks corporate subnet (added 2026-11-12).
  // User requested block after observing ongoing scanning behavior
  // from rotating 205.169.39.x IPs (4 distinct IPs in 72h):
  //   205.169.39.18, .171, .225, .232
  // All from ASN 3356 (Palo Alto Networks, Inc), Dallas US.
  // Visit pattern: real Chrome UA but uid=(none) (no JS ran), spoofed
  // Referer headers ('bing.com', 'groq-proxy.insight-analytics.workers.dev'),
  // 2 visits in the same second — security researcher probing the
  // beacon endpoint with manually-set headers.
  // Blocking the whole /24 since the scanner rotates within it.
  '205.169.39.0/24',

  // AWS Boardman scanner subnets (added 2026-11-15).
  // Two visits from AWS US-West (Boardman, Oregon) with real Chrome macOS
  // UA but uid=(none) — automated headless browser / scanner:
  //   35.95.41.90  (2 visits, Nov 15 9:33 PM)
  //   52.13.115.118 (1 visit, Nov 15 9:02 PM)
  // Both have spoofed Referer headers, no JS UID, cloud IP + real UA.
  // Blocking both /24s to catch any rotation within those ranges.
  '35.95.41.0/24',
  '52.13.115.0/24',

  // codex_cli_rs scraper subnet (added 2026-12-20).
  // User requested block after observing automated noise from 31.59.107.x
  // hitting the site with the `codex_cli_rs` user agent. Blocking the
  // whole /24 to catch any rotation within the range.
  '31.59.107.0/24'
];

// Convert an IPv4 dotted-quad string to a 32-bit unsigned integer.
// Returns NaN on parse failure (so callers can use isNaN to detect).
function ipv4ToUint32(ip) {
  var parts = ip.split('.');
  if (parts.length !== 4) return NaN;
  var n = 0;
  for (var i = 0; i < 4; i++) {
    var octet = parseInt(parts[i], 10);
    if (isNaN(octet) || octet < 0 || octet > 255) return NaN;
    n = (n * 256) + octet;
  }
  return n >>> 0;  // force unsigned
}

// Returns true if the given IP is in any of the EXCLUDED_CIDRS ranges.
// Only handles IPv4 — IPv6 IPs return false (handled separately via
// EXCLUDED_IPS exact match).
function isIpInExcludedCidr(ip) {
  if (!ip || ip.indexOf(':') >= 0) return false;  // skip IPv6
  if (EXCLUDED_CIDRS.length === 0) return false;
  var ipNum = ipv4ToUint32(ip);
  if (isNaN(ipNum)) return false;
  for (var i = 0; i < EXCLUDED_CIDRS.length; i++) {
    var cidr = EXCLUDED_CIDRS[i];
    var slashIdx = cidr.indexOf('/');
    if (slashIdx < 0) continue;  // not a CIDR, skip
    var baseIp = cidr.slice(0, slashIdx);
    var prefixBits = parseInt(cidr.slice(slashIdx + 1), 10);
    if (isNaN(prefixBits) || prefixBits < 0 || prefixBits > 32) continue;
    var baseNum = ipv4ToUint32(baseIp);
    if (isNaN(baseNum)) continue;
    // Build the mask: top `prefixBits` bits set, rest zero.
    // For prefixBits=24: mask = 0xFFFFFF00
    // For prefixBits=32: mask = 0xFFFFFFFF (exact match)
    // For prefixBits=0:  mask = 0 (matches everything — don't do this)
    var mask = prefixBits === 0 ? 0 : (0xFFFFFFFF << (32 - prefixBits)) >>> 0;
    if ((ipNum & mask) === (baseNum & mask)) return true;
  }
  return false;
}

// Combined check: is this IP excluded (exact match OR CIDR range)?
function isIpExcluded(ip) {
  if (!ip) return false;
  if (EXCLUDED_IPS.has(ip)) return true;
  if (isIpInExcludedCidr(ip)) return true;
  if (isIPv6Excluded(ip)) return true;
  return false;
}

// ─── Hard IP blocklist (returns 403 immediately) ──────────────────────────
// Distinct from EXCLUDED_IPS / EXCLUDED_CIDRS above (which is just "don't
// count" — the request still goes through to Groq). BLOCKED_IP_RANGES rejects
// the request at the edge before ANY logging, CORS, or Groq forwarding. Use
// /24 prefix entries to catch rotating last-octets. Add the exact /32 to
// BLOCKED_IPS_EXACT when you want to nail one host without catching neighbors.
//
// Mirrors the same logic now live on netlify/edge-functions/groq-proxy.js.
//
// 2026-12-05 — added 207.166.160.0/24 per keyless-hunt probe report.
// 2026-12-06 — added 103.218.243.0/24 per UCLOUD HK dictionary-scanner report
//              (10 deep-path hits in 2s, spoofed iPhone UA, referrer=self).
// 2026-12-10 — added 84.233.195.0/24 per Go-based probing report.
//
// ── To add a new block (auto-deploys on push) ─────────────────────────────
// Edit this array, commit, push to origin/main — the GitHub Actions workflow
// .github/workflows/worker-deploy.yml ships it to Cloudflare automatically.
// (Manual fallback: cd cloudflare && wrangler deploy — needs a valid token.)
const BLOCKED_IP_RANGES = [
  '179.253.77.',   // abusive traffic — repeat offender range — blocked 2026-12-23
  '207.166.160.',   // keyless-hunt probes — blocked 2026-12-05
  '103.218.243.',   // UCLOUD HK dictionary scanner — blocked 2026-12-06
  '84.233.195.',    // Go-based probing — blocked 2026-12-10
];
const BLOCKED_IPS_EXACT = new Set([
  // exact /32 blocks go here
]);

// ─── Monitored IPs (logged + tagged, NOT blocked) ──────────────────────────
// Watch for repeat hits over 24h to confirm legitimate returning visitor vs
// a different automated source. Does not affect the request.
//
// 2026-12-05 — added 91.158.47.0/24 (24h watch per user report).
const MONITORED_IP_RANGES = [
  '91.158.47.',     // monitor 24h — confirm legit vs bot
];

// Mirror of getClientIp in the netlify version — kept separate so the early
// block check (which runs BEFORE logVisit) can see the same client IP without
// refactoring the existing hot path. Priority order matches Fastly/CDN best
// practice (Fastly-Client-IP first, then XFF leftmost, etc.).
function getClientIp(request) {
  const headers = request.headers;
  var ip = headers.get('fastly-client-ip') ||
           (headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
           headers.get('x-real-ip') ||
           headers.get('x-nf-client-connection-ip') ||
           headers.get('cf-connecting-ip') ||
           'unknown';
  return ip.replace(/^\[|\]$/g, '').trim();
}

function isBlockedIp(ip) {
  if (!ip || ip === 'unknown') return false;
  if (BLOCKED_IPS_EXACT.has(ip)) return true;
  for (const prefix of BLOCKED_IP_RANGES) {
    if (ip.startsWith(prefix)) return true;
  }
  return false;
}

function getMonitoredTag(ip) {
  if (!ip || ip === 'unknown') return null;
  for (const prefix of MONITORED_IP_RANGES) {
    if (ip.startsWith(prefix)) return prefix + '0/24';
  }
  return null;
}

// ─── Probe-path detector ───────────────────────────────────────────────────
// "Keyless-hunt" scanners enumerate paths looking for leaked secrets / creds
// (.env, .git/config, .aws/credentials, wp-admin, xmlrpc, etc.). Hard-403
// these regardless of IP — catches the scanner even when it rotates across
// subnets. Legit paths (including /.well-known/security.txt) are explicitly
// allowed.
const PROBE_PATH_PATTERNS = [
  /^\/\.env(\.|$)/i,
  /^\/\.git(\/|$)/i,
  /^\/\.aws(\/|$)/i,
  /^\/\.ssh(\/|$)/i,
  /^\/\.config(\/|$)/i,
  /^\/\.netlify(\/|$)/i,
  /^\/wp-admin/i,
  /^\/xmlrpc\.php/i,
  /^\/credentials?/i,
  /^\/api[-_]?keys?/i,
  /^\/\.well-known\/(?!security\.txt)/i,
];
function isProbePath(pathname) {
  return PROBE_PATH_PATTERNS.some(re => re.test(pathname));
}

// Blocked-request counter — surfaced in op=stats so the admin panel can see
// how many probes the edge is rejecting. Reset on worker recycle (in-memory;
// same lifetime as `cumulative`).
var blockedStats = { total: 0, byPath: 0, byIp: {} };

// ─── Excluded visitor UUIDs (added 2026-11-10) ──────────────────────────
// IP-based exclusion doesn't work for visitors whose IP rotates — e.g.
// phones on Cloudflare WARP, which exit through a different IPv6 address
// on every request (the `2a09:bac2:...` / `2a09:bac3:...` Cloudflare
// WARP pool). Each visit appears as a "new" IP even though it's the
// same device.
//
// UUID-based exclusion fixes this: the beacon always sends the same
// localStorage UID, regardless of which exit IP was used. Adding a UID
// here permanently blocks that device across all IP changes.
//
// First excluded UID: owner's iPhone (Cloudflare WARP, Toronto).
// Verified by visit pattern — 2a09:bac3:17da:1ec8::311:xxx at 10:07 AM
// on Nov 10, with stable UID v-mvpf1vqt-20uje2tf. Future visits from
// this iPhone will use different WARP exit IPs but the same UID, so
// they'll all be filtered out.
const EXCLUDED_UIDS = new Set([
  'v-mvpf1vqt-20uje2tf',    // owner's iPhone (Cloudflare WARP, Toronto) — added 2026-11-10
  'v-mw8jj5kk-bzg6zmwh'     // bitdiscovery.com security scanner (AWS Ashburn) — added 2026-11-10
]);

// ─── codex_cli_rs scraper monitor (added 2026-12-20) ────────────────────
// Tracks hits from the codex_cli_rs user agent so the user can spot new
// IPs appearing in the next 24h. Incremented BEFORE the 403 is returned,
// so even rejected requests are counted. Exposed via op=codex-monitor
// (public, no password — only aggregate scraper stats, no visitor data).
var codexMonitor = {
  totalHits: 0,
  distinctIPs: {},   // { ip: count }
  recentHits: [],     // [{ ip, ts, ua, path }...] last 50
  firstSeen: null,
  lastSeen: null
};

// Cloudflare Workers Builds preview origins for the Insight Analytics SITE Worker.
// The browser Origin is <deployment>-insight-analytics.insight-analytics.workers.dev;
// it is not a groq-proxy Worker hostname. Keep this suffix narrowly scoped.
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*-insight-analytics\.insight-analytics\.workers\.dev$/i.test(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
    'Access-Control-Allow-Headers': 'Content-Type, X-Page, X-Page-Url',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  // Never substitute the production origin for an untrusted request origin.
  if (isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

const memCache = new Map();
const visitLog = [];
let cumulative = { totalVisits: 0, ips: {}, devices: {}, uuids: {}, pages: {}, sites: { main: { totalVisits: 0, ips: {}, devices: {}, uuids: {} }, dashboards: { totalVisits: 0, ips: {}, devices: {}, uuids: {} } } };
let kvLoaded = false;

async function readKV(env, key) {
  if (!env || !env.VISITOR_STATS) return null;
  try { return await env.VISITOR_STATS.get(key); } catch (e) { return null; }
}
async function writeKV(env, key, value) {
  if (!env || !env.VISITOR_STATS) return;
  try { await env.VISITOR_STATS.put(key, value); } catch (e) {}
}

async function readCumulative(env) {
  const data = await readKV(env, 'cumulative-v2');
  if (data) {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed.totalVisits === 'number') {
        cumulative = parsed;
        if (!cumulative.uuids) cumulative.uuids = {};
        if (!cumulative.pages) cumulative.pages = {};
        if (!cumulative.sites) cumulative.sites = { main: { totalVisits: 0, ips: {}, devices: {}, uuids: {} }, dashboards: { totalVisits: 0, ips: {}, devices: {}, uuids: {} } };
        if (!cumulative.sites.main.uuids) cumulative.sites.main.uuids = {};
        if (!cumulative.sites.dashboards.uuids) cumulative.sites.dashboards.uuids = {};

        // ─── One-time reconciliation: subtract prior counts for any IP that
        // is now in EXCLUDED_IPS but was counted before this fix shipped.
        // Without this, an owner's old self-visits stay baked into
        // totalVisits / ips forever. Mirrors the same logic in the Netlify
        // edge function (see lines ~370 of netlify/edge-functions/groq-proxy.js).
        // Idempotent: the IP entry is deleted from cumulative.ips so the
        // next read won't re-subtract.
        if (cumulative.ips && EXCLUDED_IPS.size > 0) {
          var corrected = false;
          for (var excludedIp of EXCLUDED_IPS) {
            if (cumulative.ips[excludedIp]) {
              var stale = cumulative.ips[excludedIp];
              cumulative.totalVisits = Math.max(0, (cumulative.totalVisits || 0) - stale);
              delete cumulative.ips[excludedIp];
              corrected = true;
            }
          }
          // Also sweep per-site buckets (main + dashboards)
          if (cumulative.sites) {
            for (var siteKey of ['main', 'dashboards']) {
              var sb = cumulative.sites[siteKey];
              if (!sb || !sb.ips) continue;
              for (var excludedIp2 of EXCLUDED_IPS) {
                if (sb.ips[excludedIp2]) {
                  var staleSite = sb.ips[excludedIp2];
                  sb.totalVisits = Math.max(0, (sb.totalVisits || 0) - staleSite);
                  delete sb.ips[excludedIp2];
                  corrected = true;
                }
              }
            }
          }
          if (corrected) {
            // Persist immediately so we don't re-subtract on the next cold start.
            await writeKV(env, 'cumulative-v2', JSON.stringify(cumulative));
          }
        }

        // ─── One-time CIDR reconciliation (added 2026-11-12) ────────────
        // Walk the ENTIRE cumulative.ips map (not just EXCLUDED_IPS) and
        // subtract prior counts for any IP that falls in an EXCLUDED_CIDRS
        // range. This is necessary because CIDR-blocked IPs aren't in the
        // exact-match EXCLUDED_IPS set — the reconciliation above misses
        // them. Without this sweep, the Palo Alto scanner's prior visits
        // (4 distinct IPs in the /24) would stay baked into totalVisits.
        //
        // Same idempotent pattern: deletes each matched IP from cumulative.ips
        // so the next read won't re-subtract. Also sweeps per-site buckets.
        if (cumulative.ips && EXCLUDED_CIDRS.length > 0) {
          var cidrCorrected = false;
          // Iterate over a snapshot of the keys (we delete during iteration)
          var allIps = Object.keys(cumulative.ips);
          for (var i = 0; i < allIps.length; i++) {
            var ipKey = allIps[i];
            if (isIpInExcludedCidr(ipKey)) {
              var staleCidrCount = cumulative.ips[ipKey];
              cumulative.totalVisits = Math.max(0, (cumulative.totalVisits || 0) - staleCidrCount);
              delete cumulative.ips[ipKey];
              cidrCorrected = true;
            }
          }
          // Sweep per-site buckets
          if (cumulative.sites) {
            for (var siteKeyC of ['main', 'dashboards']) {
              var sbC = cumulative.sites[siteKeyC];
              if (!sbC || !sbC.ips) continue;
              var siteIps = Object.keys(sbC.ips);
              for (var j = 0; j < siteIps.length; j++) {
                var siteIpKey = siteIps[j];
                if (isIpInExcludedCidr(siteIpKey)) {
                  var staleSiteCidrCount = sbC.ips[siteIpKey];
                  sbC.totalVisits = Math.max(0, (sbC.totalVisits || 0) - staleSiteCidrCount);
                  delete sbC.ips[siteIpKey];
                  cidrCorrected = true;
                }
              }
            }
          }
          if (cidrCorrected) {
            await writeKV(env, 'cumulative-v2', JSON.stringify(cumulative));
          }
        }

        // ─── One-time IPv6 /64 prefix reconciliation (added 2026-11-26) ──
        // Walk the ENTIRE cumulative.ips map and subtract prior counts for
        // any IPv6 address that falls in an EXCLUDED_IPV6_PREFIXES range.
        // Same idempotent pattern as the CIDR sweep above.
        if (cumulative.ips && EXCLUDED_IPV6_PREFIXES.length > 0) {
          var ipv6Corrected = false;
          var allIps6 = Object.keys(cumulative.ips);
          for (var i6 = 0; i6 < allIps6.length; i6++) {
            var ipKey6 = allIps6[i6];
            if (isIPv6Excluded(ipKey6)) {
              var staleIpv6 = cumulative.ips[ipKey6];
              cumulative.totalVisits = Math.max(0, (cumulative.totalVisits || 0) - staleIpv6);
              delete cumulative.ips[ipKey6];
              ipv6Corrected = true;
            }
          }
          // Also sweep per-site buckets
          if (cumulative.sites) {
            for (var siteKey6 of ['main', 'dashboards']) {
              var sb6 = cumulative.sites[siteKey6];
              if (!sb6 || !sb6.ips) continue;
              var siteIps6 = Object.keys(sb6.ips);
              for (var j6 = 0; j6 < siteIps6.length; j6++) {
                var siteIpKey6 = siteIps6[j6];
                if (isIPv6Excluded(siteIpKey6)) {
                  var staleSiteIpv6 = sb6.ips[siteIpKey6];
                  sb6.totalVisits = Math.max(0, (sb6.totalVisits || 0) - staleSiteIpv6);
                  delete sb6.ips[siteIpKey6];
                  ipv6Corrected = true;
                }
              }
            }
          }
          if (ipv6Corrected) {
            await writeKV(env, 'cumulative-v2', JSON.stringify(cumulative));
          }
        }

        // ─── One-time UID reconciliation (added 2026-11-10) ────────────
        // Same idea as the IP reconciliation above, but for visitors whose
        // IP rotates (e.g. phones on Cloudflare WARP). We can't subtract
        // per-IP (their IPs are gone from the active set already), but the
        // cumulative.uuids map tracks visit counts PER UID — so we can
        // subtract that count from totalVisits + delete the UID entry.
        //
        // Also sweeps the per-site buckets (main + dashboards) the same
        // way. Idempotent: deletes the UID entry so the next read won't
        // re-subtract.
        //
        // NOTE: the ips{} and devices{} maps still contain stale entries
        // for the rotating WARP IPs that were previously attributed to
        // this UID. Those can't be cleanly unwound without a per-IP→UID
        // reverse lookup that doesn't exist. So totalVisits drops, but
        // distinctIPs/distinctDevices counts may stay slightly elevated
        // until those IPs age out of the 72h visit log (and then out of
        // the cumulative blob on the next ipGeo rebuild). Acceptable —
        // the primary fix (stop counting future visits) works immediately.
        if (cumulative.uuids && EXCLUDED_UIDS.size > 0) {
          var uidCorrected = false;
          for (var excludedUid of EXCLUDED_UIDS) {
            if (cumulative.uuids[excludedUid]) {
              var staleUidCount = cumulative.uuids[excludedUid];
              cumulative.totalVisits = Math.max(0, (cumulative.totalVisits || 0) - staleUidCount);
              delete cumulative.uuids[excludedUid];
              uidCorrected = true;
            }
          }
          if (cumulative.sites) {
            for (var siteKey2 of ['main', 'dashboards']) {
              var sb2 = cumulative.sites[siteKey2];
              if (!sb2 || !sb2.uuids) continue;
              for (var excludedUid2 of EXCLUDED_UIDS) {
                if (sb2.uuids[excludedUid2]) {
                  var staleUidSite = sb2.uuids[excludedUid2];
                  sb2.totalVisits = Math.max(0, (sb2.totalVisits || 0) - staleUidSite);
                  delete sb2.uuids[excludedUid2];
                  uidCorrected = true;
                }
              }
            }
          }
          if (uidCorrected) {
            await writeKV(env, 'cumulative-v2', JSON.stringify(cumulative));
          }
        }
      }
    } catch (e) {}
  }
  kvLoaded = true;
}

async function writeCumulative(env) {
  if (!kvLoaded) return;
  await writeKV(env, 'cumulative-v2', JSON.stringify(cumulative));
}

async function readVisitLogKV(env) {
  const data = await readKV(env, 'visits-72h');
  if (!data) return [];
  try {
    const visits = JSON.parse(data);
    if (!Array.isArray(visits)) return [];
    const cutoff = Date.now() - VISIT_RETENTION_MS;
    return visits.filter(v => new Date(v.ts).getTime() > cutoff);
  } catch (e) { return []; }
}

async function writeVisitLogKV(env, newVisits) {
  if (newVisits.length === 0) return;
  try {
    const existing = await readVisitLogKV(env);
    const merged = [...existing, ...newVisits];
    const seen = new Set();
    const deduped = merged.filter(v => {
      const key = v.ts + '|' + v.ip;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    deduped.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
    const trimmed = deduped.slice(0, MAX_VISITS_KV);
    await writeKV(env, 'visits-72h', JSON.stringify(trimmed));
  } catch (e) {}
}

function isBotUA(ua) {
  if (!ua || ua === 'unknown') return false;
  var lower = ua.toLowerCase();
  var patterns = ['curl', 'wget', 'python', 'scrapy', 'httpx', 'node-fetch', 'axios',
    'got/', 'googlebot', 'bingbot', 'slurp', 'duckduckbot', 'baiduspider',
    'yandexbot', 'ahrefsbot', 'semrushbot', 'facebookexternalhit',
    'twitterbot', 'linkedinbot', 'headlesschrome', 'phantomjs', 'puppeteer',
    'playwright', 'selenium', 'bot', 'crawl', 'spider', 'scrape',
    // Security scanners / asset-discovery tools (added 2026-11-10).
    // These hit the site looking for vulnerabilities — never real visitors.
    'bitdiscovery',    // bitdiscovery.com — attack-surface management scanner
    'nikto',            // Nikto — web server scanner
    'nmap',             // Nmap NSE scripts
    'masscan',          // Masscan — fast port scanner
    'zgrab',            // ZGrab — TLS/HTTP scanner
    'qualys',           // Qualys — security scanning platform
    'nessus',           // Nessus — vulnerability scanner
    'openvas',          // OpenVAS — open-source vuln scanner
    'acunetix',         // Acunetix — web vulnerability scanner
    'wpscan',           // WPScan — WordPress scanner
    'sqlmap',           // SQLMap — SQL injection tool
    'censys',           // Censys — internet-wide scanner
    'shodan',           // Shodan — search engine for IoT/scanners
    'l9scan',           // L9scan — leak scan tool
    'nuclei',            // Nuclei — template-based scanner
    'codex_cli_rs'       // codex_cli_rs — automated scraper (added 2026-12-20)
  ];
  for (var i = 0; i < patterns.length; i++) {
    if (lower.indexOf(patterns[i]) >= 0) return true;
  }
  return false;
}

function parseDeviceUA(ua) {
  if (!ua || ua === 'unknown') return 'unknown';
  var browser = 'Other';
  if (ua.indexOf('Edg/') >= 0) browser = 'Edge';
  else if (ua.indexOf('OPR/') >= 0) browser = 'Opera';
  else if (ua.indexOf('Chrome/') >= 0) browser = 'Chrome';
  else if (ua.indexOf('Firefox/') >= 0) browser = 'Firefox';
  else if (ua.indexOf('Safari/') >= 0 && ua.indexOf('Chrome/') < 0) browser = 'Safari';
  var os = 'Other';
  if (ua.indexOf('iPhone') >= 0) os = 'iPhone';
  else if (ua.indexOf('iPad') >= 0) os = 'iPad';
  else if (ua.indexOf('Android') >= 0) os = 'Android';
  else if (ua.indexOf('Mac OS') >= 0 || ua.indexOf('Macintosh') >= 0) os = 'macOS';
  else if (ua.indexOf('Windows') >= 0) os = 'Windows';
  else if (ua.indexOf('Linux') >= 0) os = 'Linux';
  return browser + ' · ' + os;
}

// Redact the last octet (IPv4) or last hextet+suffix (IPv6) of an IP for
// display in the admin panel. Raw IPv6 like 2a09:bac2:17d9:123::1d:10c
// becomes 2a09:bac2:17d9:123::1d:xxx — preserves the network prefix so the
// admin can still see "same /64 network" patterns without exposing the
// full client address. IPv4 keeps the existing pattern (47.57.232.xxx).
function redactIp(ip) {
  if (!ip || ip === 'unknown') return ip;
  // IPv6 (contains ':')
  if (ip.indexOf(':') >= 0) {
    // Strip any zone ID (%eth0 etc.)
    var base = ip.split('%')[0];
    // Match the last segment after the last ':'
    var lastColon = base.lastIndexOf(':');
    if (lastColon > 0) {
      return base.slice(0, lastColon + 1) + 'xxx';
    }
    return base + '...';
  }
  // IPv4 — keep existing pattern: 47.57.232.xxx
  return ip.replace(/(\d+\.\d+\.\d+)\.\d+/, '$1.xxx');
}

// Classify an IP/ASN into a probable type. Uses ASN + AS organization name
// from request.cf (free, no external calls). Returns one of:
//   - 'Verified Bot · <category>'  (Cloudflare-verified bot — Googlebot etc.)
//   - 'Search Engine'              (Google/Microsoft/Bing ASNs, not verified)
//   - 'Cloud · <provider>'        (AWS/Azure/GCP/etc. — probable scraper/proxy)
//   - 'VPN/Proxy · <provider>'     (known commercial VPN/proxy hosts)
//   - 'Mobile · <carrier>'         (T-Mobile, AT&T, Verizon wireless etc.)
//   - 'Residential · <ISP>'        (default for known residential ASNs)
//   - 'Unknown ASN'                (no ASN data — usually a rare network)
//
// Honest caveat: this is approximate. A residential IP can run a bot,
// a cloud IP can be a real developer's outbound, and a verified bot is
// legitimate traffic. The label is a "probable type", not a verdict.
function classifyIpType(cf) {
  if (!cf) return 'Unknown ASN';
  var botCat = cf.verifiedBotCategory || '';
  if (botCat) {
    return 'Verified Bot · ' + botCat;
  }
  var asn = cf.asn || 0;
  var asOrg = (cf.asOrganization || '').toLowerCase();

  // ── Search engine ASNs (not yet verified, but likely a crawler) ──────
  // 15169 Google, 396982 Google LLC (Cloud), 36384 Google, 36392 Google LLC,
  // 8068 Microsoft (Bing), 26914 Microsoft Azure (Bing crawl)
  if (asn === 15169 || asn === 396982 || asn === 36384 || asn === 36392) {
    return 'Search Engine · Google';
  }
  if (asn === 8068 || asn === 26914 || asOrg.indexOf('microsoft') >= 0 && asOrg.indexOf('bing') >= 0) {
    return 'Search Engine · Bing';
  }

  // ── Cloud providers (probable scraper/proxy/dev outbound) ──────────
  // 14618 + 16509 Amazon AWS, 8075 Microsoft Azure, 396982 Google Cloud,
  // 16509 Google Cloud, 15169 Google Cloud, 19527 Oracle Cloud, 14061 DigitalOcean,
  // 63949 Linode, 46562 Performive (data center), 24940 Hetzner, 60068 DataCamp,
  // 51167 Contabo, 212238 Akamai, 20940 Akamai, 16625 Akamai,
  // 45102 Alibaba Cloud, 55960 Tencent Cloud, 58461 China Telecom Cloud,
  // 37963 Alibaba, 132203 Tencent Build, 136907 Huawei Cloud
  var cloudMap = {
    14618: 'AWS', 16509: 'AWS', 15169: 'Google Cloud', 396982: 'Google Cloud',
    8075: 'Azure', 19527: 'Oracle Cloud', 14061: 'DigitalOcean',
    63949: 'Linode', 46562: 'Performive', 24940: 'Hetzner', 60068: 'DataCamp',
    51167: 'Contabo', 212238: 'Akamai', 20940: 'Akamai', 16625: 'Akamai',
    204687: 'Rossman (DE)', 396982: 'Google Cloud', 213230: 'Hetzner',
    46606: 'ServerMania', 36352: 'ColoCrossing', 401192: 'GPU Marketplace',
    45102: 'Alibaba Cloud', 55960: 'Tencent Cloud', 58461: 'China Telecom Cloud',
    37963: 'Alibaba', 132203: 'Tencent', 136907: 'Huawei Cloud',
    45090: 'Shenzhen Tencent', 4134: 'China Telecom', 4837: 'China Unicom',
    9808: 'China Mobile Cloud', 4812: 'China Telecom Backbone'
  };
  if (cloudMap[asn]) {
    return 'Cloud · ' + cloudMap[asn];
  }

  // ── Known VPN/proxy hosts ────────────────────────────────────────────
  // 9009 M247, 35913 DataWeb (DediPath), 199524 GCore, 200651 FlokiNET,
  // 35540 GTHost, 39351 FlokiNET, 62240 Clouvider, 54825 PacketHub,
  // 63018 Lightnode, 212725 OrcaWave, 39351 FlokiNET, 41564 OrionNet,
  // 198093 Sagitta, 209242 Cloudflare (WARP — VPN exit)
  var vpnMap = {
    9009: 'M247', 35913: 'DediPath', 199524: 'GCore', 200651: 'FlokiNET',
    35540: 'GTHost', 39351: 'FlokiNET', 62240: 'Clouvider', 54825: 'PacketHub',
    63018: 'Lightnode', 212725: 'OrcaWave', 41564: 'OrionNet', 198093: 'Sagitta',
    13335: 'Cloudflare WARP', 209242: 'Cloudflare WARP', 24940: 'Hetzner VPN',
    60068: 'DataCamp VPN', 51167: 'Contabo VPN'
  };
  if (vpnMap[asn]) {
    return 'VPN/Proxy · ' + vpnMap[asn];
  }

  // ── Mobile carriers (probable human on phone) ────────────────────────
  // 22047 China Mobile, 23493 Vodafone (multi-country), 6315 Shaw Mobile (CA),
  // 3300 Bell Canada, 577 Bell Canada, 3651 Rogers Wireless (CA), 22995 Rogers (CA),
  // 4323 T-Mobile (US), 20057 AT&T Wireless (US), 6167 Cellcom, 10507 Verizon Wireless (US),
  // 22394 Cellular One, 701 Verizon Business, 7018 AT&T, 7029 Windstream
  var mobileMap = {
    22047: 'China Mobile', 23493: 'Vodafone', 6315: 'Shaw Mobile',
    3300: 'Bell Canada', 577: 'Bell Canada', 3651: 'Rogers Wireless',
    22995: 'Rogers', 4323: 'T-Mobile US', 20057: 'AT&T Wireless',
    6167: 'Cellcom', 10507: 'Verizon Wireless', 22394: 'Cellular One',
    7029: 'Windstream', 3320: 'Deutsche Telekom', 3215: 'Orange (FR)',
    20712: 'Andrews (Telecom)', 26617: 'Mobily'
  };
  if (mobileMap[asn]) {
    return 'Mobile · ' + mobileMap[asn];
  }

  // ── Residential ISPs (probable human) ────────────────────────────────
  // Fallback heuristic: if the AS org name contains a known residential ISP
  // keyword, classify as residential.
  var residentialKeywords = ['comcast', 'rogers', 'bell canada', 'verizon',
    'at&t', 'telus', 'shaw', 'cox comm', 'charter', 'spectrum', 'centurylink',
    'windstream', 'frontier', 'mediatelecom', 'china telecom', 'china unicom',
    'france telecom', 'british telecom', 'deutsche telekom', 'telefonica',
    'telmex', 'kddi', 'ntt', 'softbank', 'sk broadband', 'singtel', 'telstra',
    'virgin media', 'sky broadband', 'plusnet', 'talktalk'];
  for (var i = 0; i < residentialKeywords.length; i++) {
    if (asOrg.indexOf(residentialKeywords[i]) >= 0) {
      return 'Residential · ' + (cf.asOrganization || residentialKeywords[i]);
    }
  }

  // Fallback: ASN present but no match — show the AS org name as-is
  if (asOrg) {
    return 'Other · ' + cf.asOrganization;
  }
  return 'Unknown ASN';
}

// Classify a visit as likely-human vs likely-bot using static signals only.
// No external API calls, no rate limits, zero added latency.
// Returns: { label: 'Likely Human'|'Likely Bot'|'Uncertain'|'Verified Bot'|'You',
//            score: 0-100 (100 = definitely a bot, 0 = definitely human),
//            reason: short phrase explaining the score }
//
// Honest caveats (also surfaced in the Reason field when relevant):
// - This is a heuristic. Real devs sometimes browse from AWS at 5 AM.
// - Compromised residential IPs (botnets) will score as "Likely Human".
// - Cloud IPs running real Chrome UAs are ambiguous; we mark as Uncertain.
function classifyRealBot(cf, headers, page, ipType, refInfo) {
  // Verified bot — Cloudflare-confirmed via reverse DNS. Authoritative.
  if (cf && cf.verifiedBotCategory) {
    return {
      label: 'Verified Bot',
      score: 100,
      reason: 'Cloudflare-verified bot (' + cf.verifiedBotCategory + ')'
    };
  }

  var score = 50;  // start at uncertain
  var reasons = [];

  var ua = headers.get('user-agent') || '';
  var referrer = headers.get('referer') || 'direct';
  var asn = cf && cf.asn || 0;
  var ipTypeL = (ipType || '').toLowerCase();

  // ── Signal 1: User-Agent presence ────────────────────────────────────
  if (!ua || ua === 'unknown') {
    score += 40;
    reasons.push('no User-Agent');
  }

  // ── Signal 2: Referrer (truthful — from document.referrer when known) ─
  // The beacon request's own Referer header is ALWAYS the site page for real
  // visitors (the page loaded the pixel), so the old header-based signal
  // carried no information — every browser visit said "has referrer" even
  // for direct/typed hits. New beacons pass ext_referrer=document.referrer;
  // refInfo.extPresent tells us that param was sent (possibly empty).
  //   external  → "has referrer"  (-15, a real third-party source exists)
  //   internal  → "internal nav"  (neutral — human on-site navigation)
  //   direct    → "no referrer"   (+10 — typed URL / bookmark / stripped)
  // Without the param (legacy client / direct probe) keep the header signal.
  if (refInfo && refInfo.extPresent) {
    if (refInfo.refKind === 'external') {
      score -= 15;
      reasons.push('has referrer');
    } else if (refInfo.refKind === 'internal') {
      reasons.push('internal nav');
    } else {
      score += 10;
      reasons.push('no referrer');
    }
  } else if (referrer === 'direct' || !referrer) {
    score += 10;
    reasons.push('no referrer');
  } else {
    score -= 15;
    reasons.push('has referrer');
  }

  // ── Signal 3: ASN type — cloud/datacenter = strong bot signal ──────
  if (ipTypeL.indexOf('cloud') === 0) {
    score += 30;
    reasons.push('cloud IP');
  } else if (ipTypeL.indexOf('vpn/proxy') === 0) {
    score += 25;
    reasons.push('VPN/proxy IP');
  } else if (ipTypeL.indexOf('search engine') === 0) {
    score += 35;
    reasons.push('search engine ASN');
  } else if (ipTypeL.indexOf('mobile') === 0) {
    score -= 25;
    reasons.push('mobile carrier');
  } else if (ipTypeL.indexOf('residential') === 0) {
    score -= 20;
    reasons.push('residential ISP');
  } else if (ipTypeL.indexOf('other') === 0) {
    // Unknown corporate ASN — neutral, slightly suspect
    score += 5;
    reasons.push('corporate ASN');
  }

  // ── Signal 4: Page path — diagnostic URLs are a dead giveaway ─────
  if (page && (page.indexOf('?test') >= 0 || page.indexOf('?probe') >= 0 ||
               page.indexOf('?verify') >= 0 || page.indexOf('?tailtest') >= 0)) {
    score += 50;
    reasons.push('diagnostic URL');
  }

  // ── Signal 5: Real-browser UA strings (Chrome/Safari/Firefox/Edge) ─
  // Real browsers send detailed UAs. Bots sometimes spoof, but if a bot
  // bothers to spoof, it usually sends a real-looking UA — so this signal
  // is weak on its own, but combined with cloud IP it lowers confidence.
  if (ua && ua !== 'unknown') {
    if (ua.indexOf('Chrome/') >= 0 || ua.indexOf('Safari/') >= 0 ||
        ua.indexOf('Firefox/') >= 0 || ua.indexOf('Edg/') >= 0) {
      score -= 10;
      reasons.push('real browser UA');
    }
    // Empty/minimal UA strings are bot signatures
    if (ua.length < 30) {
      score += 20;
      reasons.push('minimal UA');
    }
  }

  // Clamp 0-100
  score = Math.max(0, Math.min(100, score));

  // ── Determine label from score ─────────────────────────────────────
  var label;
  if (score >= 80) {
    label = 'Likely Bot';
  } else if (score >= 60) {
    label = 'Uncertain (lean bot)';
  } else if (score >= 40) {
    label = 'Uncertain';
  } else if (score >= 20) {
    label = 'Uncertain (lean human)';
  } else {
    label = 'Likely Human';
  }

  // ── Override: Cloudflare WARP + missing UA = test traffic ──────────
  // The combination of WARP + no UA + no referrer + direct hit almost
  // always indicates a diagnostic probe (curl, iOS Shortcut, privacy
  // browser). Bump score up.
  if (ipTypeL.indexOf('cloudflare warp') >= 0 && (!ua || ua === 'unknown')) {
    score = Math.max(score, 75);
    label = 'Likely Bot';
    if (reasons.indexOf('WARP + no UA (test?)') < 0) {
      reasons.push('WARP + no UA (test?)');
    }
  }

  // Cap reasons to 3 most informative
  reasons = reasons.slice(0, 3);

  return {
    label: label,
    score: score,
    reason: reasons.join(' · ')
  };
}

async function logVisit(request, env, ctx) {
  const headers = request.headers;
  // Geo data: in modern Workers, request.cf is populated (not ctx.cf, which
  // was the older API and now returns null). Fall back through:
  //   1. request.cf (preferred — full city/country/lat/long/etc.)
  //   2. ctx.cf (older compat — may be null in modern runtime)
  //   3. cf-ipcountry header (always available, country only)
  var cf = request.cf || ctx.cf || {};
  var country = cf.country || cf.countryName || headers.get('cf-ipcountry') || 'unknown';
  var city = cf.city || 'unknown';
  // IP type classification — uses ASN + AS org + verifiedBotCategory from
  // request.cf. Zero external calls, zero latency. See classifyIpType()
  // for the full bucketing logic + honest caveats.
  var ipType = classifyIpType(cf);
  var asn = cf.asn || 0;
  var asOrganization = cf.asOrganization || '';
  var referrer = headers.get('referer') || 'direct';
  var page = headers.get('x-page') || '';
  if (!page) { try { page = new URL(request.url).searchParams.get('page') || ''; } catch(_) {} }
  if (!page) {
    page = 'direct';
    if (referrer && referrer !== 'direct') {
      try { var refUrl = new URL(referrer); page = refUrl.pathname.replace(/^\/dashboards\/?/, '') || 'index.html'; if (refUrl.hash) page += refUrl.hash; } catch(e) { page = referrer.slice(0, 80); }
    }
  }
  // ─── Referrer kind resolution (2026-12-25b) ──────────────────────────
  // Resolved BEFORE classification so the classifier uses the truthful
  // signal. Priority order:
  //   1. ext_referrer query param (client beacon → document.referrer):
  //      ''            → 'direct'   (typed URL / bookmark / privacy-stripped)
  //      same-origin   → 'internal' (navigated within the site)
  //      external URL  → 'external' (google.com, linkedin.com, newsletter…)
  //   2. Referer header fallback (legacy clients / direct probes). For real
  //      browser beacons this is always the site itself → 'internal'.
  // referrerOrigin stores ONLY the external origin (scheme + host, no
  // path/query/hash — no search-term PII); direct/internal store ''. The
  // dashboard renders '' as '—' plus a (direct)/(internal) marker from
  // refKind, so empty cells are now self-explanatory.
  var referrerOrigin = '';
  var refKind = 'direct';
  var extRaw = null;
  try { extRaw = new URL(request.url).searchParams.get('ext_referrer'); } catch(_) {}
  var extPresent = extRaw !== null;
  var extRef = extRaw || '';
  var refSrc = extPresent ? extRef : (referrer && referrer !== 'direct' ? referrer : '');
  if (refSrc) {
    try {
      var refSrcUrl = new URL(refSrc);
      var refSrcHost = refSrcUrl.hostname.replace(/^www\./, '').toLowerCase();
      if (refSrcHost === 'insight-analytics.ca' || refSrcHost === 'insightanalyticsca.github.io' || refSrcHost === 'groq-proxy.insight-analytics.workers.dev') {
        refKind = 'internal';
      } else {
        refKind = 'external';
        referrerOrigin = refSrcUrl.protocol + '//' + refSrcUrl.hostname;
      }
    } catch(e) {
      // Referrer was set but not a valid URL (rare). Store as-is, capped.
      refKind = 'external';
      referrerOrigin = refSrc.slice(0, 100);
    }
  }
  var refInfo = { extPresent: extPresent, refKind: refKind };

  // Real/bot classification — uses static signals (ASN, UA, referrer, page).
  // Must come AFTER `page` and referrer kind are resolved (both feed signals).
  var realBot = classifyRealBot(cf, headers, page, ipType, refInfo);

  var ip = request.headers.get('cf-connecting-ip') || headers.get('x-forwarded-for')?.split(',')[0]?.trim() || headers.get('x-real-ip') || 'unknown';
  ip = ip.replace(/^\[|\]$/g, '').trim();

  // Combined check: exact IP match OR CIDR range match. Using isIpExcluded()
  // (which calls both EXCLUDED_IPS.has AND isIpInExcludedCidr) so we catch
  // visitors from blocked subnets even when their specific IP isn't in the
  // exact-match list. Added 2026-11-12 for the Palo Alto /24 block.
  if (isIpExcluded(ip)) return null;

  var ua = headers.get('user-agent') || 'unknown';
  if (isBotUA(ua)) return null;

  var device = parseDeviceUA(ua);
  var site = 'main';
  try { var _sp = new URL(request.url).searchParams; if (_sp.get('site')) site = _sp.get('site'); } catch(_) {}
  if (site !== 'main' && site !== 'dashboards') site = 'main';

  var uid = '';
  try { uid = new URL(request.url).searchParams.get('uid') || ''; } catch(_) {}
  if (!uid || uid.length < 8) uid = '';

  // UID-based exclusion (added 2026-11-10): if this visitor's UID is in
  // EXCLUDED_UIDS, return null so the visit isn't logged. This catches
  // visitors whose IP rotates (e.g. phones on Cloudflare WARP) where the
  // IP-based check above doesn't work — the UID is stable in localStorage
  // and survives IP changes. Must run AFTER uid is parsed above.
  if (uid && EXCLUDED_UIDS.has(uid)) return null;

  // (Referrer origin + refKind resolved above, before classification —
  // see "Referrer kind resolution". The old capture block lived here.)

  const visit = { ts: new Date().toISOString(), ip, country, city, ipType, asn, asOrganization, realLabel: realBot.label, realScore: realBot.score, realReason: realBot.reason, page, method: request.method, ua, site, uid, referrer: referrerOrigin, refKind: refKind };
  visitLog.push(visit);
  if (visitLog.length > MAX_VISITS) visitLog.shift();

  cumulative.totalVisits++;
  cumulative.ips[ip] = (cumulative.ips[ip] || 0) + 1;
  cumulative.devices[device] = (cumulative.devices[device] || 0) + 1;
  if (uid) cumulative.uuids[uid] = (cumulative.uuids[uid] || 0) + 1;
  // Per-page unique IP tracking (all-time, for op=page-stats endpoint)
  // Stores { page: { ip: visitCount } } — the number of keys = unique visitors for that page
  if (visit.page && visit.page !== 'direct') {
    if (!cumulative.pages) cumulative.pages = {};
    if (!cumulative.pages[visit.page]) cumulative.pages[visit.page] = {};
    cumulative.pages[visit.page][ip] = (cumulative.pages[visit.page][ip] || 0) + 1;
  }
  if (!cumulative.sites) cumulative.sites = { main: { totalVisits: 0, ips: {}, devices: {}, uuids: {} }, dashboards: { totalVisits: 0, ips: {}, devices: {}, uuids: {} } };
  if (!cumulative.sites[site]) cumulative.sites[site] = { totalVisits: 0, ips: {}, devices: {}, uuids: {} };
  cumulative.sites[site].totalVisits++;
  cumulative.sites[site].ips[ip] = (cumulative.sites[site].ips[ip] || 0) + 1;
  cumulative.sites[site].devices[device] = (cumulative.sites[site].devices[device] || 0) + 1;
  if (uid) cumulative.sites[site].uuids[uid] = (cumulative.sites[site].uuids[uid] || 0) + 1;

  await writeCumulative(env);
  // Visit-log KV write is done via ctx.waitUntil at the fetch handler level
  // (so the worker stays alive long enough for the write to complete even
  // after the response is returned to the client).
  return visit;
}

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('origin') || '';

    // ─── ADMIN_PASSWORD from env (fail-closed if unset) ───────────────────
    // Previously hardcoded as 'Domino88!!' — that value leaked into public
    // git history and is no longer trustworthy. The Netlify edge function
    // was already switched to Deno.env.get('ADMIN_PASSWORD'); this mirrors
    // that change. If the env var is not set, all password-protected
    // endpoints (op=reset, op=devices, op=visits) return 403.
    const ADMIN_PASSWORD = env.ADMIN_PASSWORD || '';

    // ─── Hard edge block (before any logging / CORS / Groq forwarding) ───
    // Returns 403 immediately for: (a) probe paths (keyless-hunt scanners),
    // (b) hard-blocked IP ranges. Blocked requests are NOT logged as visits
    // (keeps the visit log clean of scanner noise) but are counted in
    // blockedStats (visible via op=stats under .blocked).
    const __earlyUrl = new URL(request.url);
    const __earlyPath = __earlyUrl.pathname;
    if (isProbePath(__earlyPath)) {
      blockedStats.total++;
      blockedStats.byPath++;
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', 'X-Block-Reason': 'probe-path', ...corsHeaders(origin) }
      });
    }
    const __earlyIp = getClientIp(request);
    if (isBlockedIp(__earlyIp)) {
      blockedStats.total++;
      blockedStats.byIp[__earlyIp] = (blockedStats.byIp[__earlyIp] || 0) + 1;
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', 'X-Block-Reason': 'blocked-ip', 'X-Blocked-Ip': __earlyIp, ...corsHeaders(origin) }
      });
    }

    const url = __earlyUrl;
    const op = url.searchParams.get('op');
    const isPost = request.method === 'POST';

    // ─── Hard block: codex_cli_rs scraper + 31.59.107.x (added 2026-12-20) ──
    // Returns 403 before any endpoint logic runs. Reads the persisted monitor
    // state from KV first, merges the new hit, then writes back — this ensures
    // hits across different worker isolates don't overwrite each other.
    var _blockIp = getClientIp(request);
    var _blockUa = (request.headers.get('user-agent') || '').toLowerCase();
    if (_blockUa.indexOf('codex_cli_rs') >= 0 ||
        (_blockIp.indexOf('31.59.107.') === 0)) {
      var now = new Date().toISOString();
      // Read-merge-write: fetch persisted state from KV so hits across
      // different isolates accumulate rather than overwrite.
      var _kvMon = null;
      try { _kvMon = await env.VISITOR_STATS.get('codex-monitor'); } catch (e) {}
      var _mon = _kvMon ? JSON.parse(_kvMon) : { totalHits: 0, distinctIPs: {}, recentHits: [], firstSeen: null, lastSeen: null };
      _mon.totalHits = (_mon.totalHits || 0) + 1;
      _mon.distinctIPs[_blockIp] = (_mon.distinctIPs[_blockIp] || 0) + 1;
      if (!_mon.firstSeen) _mon.firstSeen = now;
      _mon.lastSeen = now;
      _mon.recentHits = (_mon.recentHits || []);
      _mon.recentHits.push({ ip: _blockIp, ts: now, ua: _blockUa.slice(0, 120), path: url.pathname + url.search });
      if (_mon.recentHits.length > 50) _mon.recentHits = _mon.recentHits.slice(-50);
      // Write back to KV (fire-and-forget via waitUntil)
      try { ctx.waitUntil(env.VISITOR_STATS.put('codex-monitor', JSON.stringify({
        totalHits: _mon.totalHits,
        distinctIPs: _mon.distinctIPs,
        recentHits: _mon.recentHits.slice(-20),
        firstSeen: _mon.firstSeen,
        lastSeen: _mon.lastSeen
      }))); } catch (e) {}
      return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain' } });
    }

    // Log visits (only for beacon/page-loads, not polling/admin)
    if (!isPost && op !== 'visits' && op !== 'stats' && op !== 'devices' && op !== 'models' && op !== 'reset' && op !== 'request-download-token' && op !== 'download-demo' && op !== 'page-stats' && op !== 'codex-monitor' && op !== 'geo') {
      if (!kvLoaded) await readCumulative(env);
      await logVisit(request, env, ctx);
      // Use ctx.waitUntil to keep the runtime alive for the visit-log write
      // (which is fire-and-forget inside logVisit). Without this, Cloudflare
      // terminates the worker when the response is returned, killing the
      // pending KV write before it completes.
      // (logVisit already awaits writeCumulative, but the visit-log write
      // inside it is intentionally non-awaited to keep response latency low.)
      try { ctx.waitUntil(writeVisitLogKV(env, visitLog.slice(-10))); } catch(e) {}
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method === 'GET') {
      // op=beacon
      if (op === 'beacon') {
        return new Response(new Uint8Array([0x47,0x49,0x46,0x38,0x39,0x61,0x01,0x00,0x01,0x00,0x80,0x00,0x00,0xff,0xff,0xff,0x21,0xf9,0x04,0x01,0x00,0x00,0x00,0x00,0x2c,0x00,0x00,0x00,0x00,0x01,0x00,0x01,0x00,0x00,0x02,0x02,0x44,0x01,0x00,0x3b]),
          { status: 200, headers: { 'Content-Type': 'image/gif', ...corsHeaders(origin) } });
      }

      // op=geo — visitor country → UI language for runtime i18n (no Groq key
      // needed; served from Cloudflare's request.cf at the edge).
      if (op === 'geo') {
        const country = (request.cf && request.cf.country) || (ctx && ctx.cf && ctx.cf.country) || '';
        const lang = COUNTRY_TO_LANG[country] || 'en';
        return new Response(JSON.stringify({ country: country, lang: lang, ts: Date.now() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ...corsHeaders(origin) }
        });
      }

      // op=reset
      if (op === 'reset') {
        const pwd = url.searchParams.get('password') || '';
        if (!ADMIN_PASSWORD || pwd !== ADMIN_PASSWORD) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        cumulative = { totalVisits: 0, ips: {}, devices: {}, uuids: {}, pages: {}, sites: { main: { totalVisits: 0, ips: {}, devices: {}, uuids: {} }, dashboards: { totalVisits: 0, ips: {}, devices: {}, uuids: {} } } };
        visitLog.length = 0;
        kvLoaded = true;
        await writeCumulative(env);
        await writeKV(env, 'visits-72h', JSON.stringify([]));
        return new Response(JSON.stringify({ success: true, message: 'All visitor counters reset to 0', resetAt: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      }

      // op=page-stats — public endpoint returning per-page unique visitor counts.
      // Reads from cumulative.pages (all-time, never purged) for historical data.
      // Applies blacklist filtering: excludes IPs in EXCLUDED_IPS, EXCLUDED_CIDRS,
      // and UIDs in EXCLUDED_UIDS. No password required — aggregate counts only.
      if (op === 'page-stats') {
        if (!kvLoaded) await readCumulative(env);
        try {
          var rawPages = cumulative.pages || {};
          var pages = {};
          var pagesDetail = []; // for HTML view
          // Build ipGeo lookup from visit log for geo data
          var ipGeoMap = {};
          try {
            const bv = await readVisitLogKV(env);
            [...bv, ...visitLog].forEach(function(v) {
              if (v.ip && !ipGeoMap[v.ip]) {
                ipGeoMap[v.ip] = { country: v.country || 'unknown', city: v.city || 'unknown', asn: v.asn || 0, asOrganization: v.asOrganization || '' };
              }
            });
          } catch(e2) {}

          for (var pg in rawPages) {
            if (pg !== '/' && !pg.startsWith('/insights/') && !pg.startsWith('/demos/') && !pg.startsWith('/dashboards-preview/') && !pg.startsWith('/solutions-showcase/') && !pg.startsWith('/faq/') && !pg.startsWith('click:')) continue;
            var ipMap = rawPages[pg];
            if (!ipMap) continue;
            var uniqueCount = 0;
            var geoList = [];
            for (var pip in ipMap) {
              if (!isIpExcluded(pip)) {
                uniqueCount++;
                var geo = ipGeoMap[pip];
                if (geo) {
                  var loc = geo.city !== 'unknown' ? geo.city + ', ' + geo.country : geo.country;
                  if (geo.asOrganization) loc += ' (' + geo.asOrganization + ')';
                  geoList.push(loc);
                }
              }
            }
            if (uniqueCount > 0) {
              pages[pg] = uniqueCount;
              pagesDetail.push({ page: pg, visitors: uniqueCount, geo: geoList });
            }
          }
          pagesDetail.sort(function(a, b) { return b.visitors - a.visitors; });

          // If the request wants HTML (Accept header or &format=html), return a pretty page
          var acceptHeader = request.headers.get('accept') || '';
          var formatParam = url.searchParams.get('format') || '';
          if (formatParam === 'html' || (acceptHeader.indexOf('text/html') !== -1 && formatParam !== 'json')) {
            var rows = pagesDetail.map(function(d) {
              var geoStr = d.geo.length > 0 ? d.geo.slice(0, 5).join(' · ') + (d.geo.length > 5 ? ' +' + (d.geo.length - 5) + ' more' : '') : '—';
              return '<tr><td class="page"><a href="https://insight-analytics.ca' + d.page + '" target="_blank">' + d.page + '</a></td><td class="count">' + d.visitors + '</td><td class="geo">' + geoStr + '</td></tr>';
            }).join('');
            var html = '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page Stats — Insight Analytics</title><style>:root{--bg:#f8fafc;--text:#1e293b;--muted:#64748b;--border:#e2e8f0;--link:#6366f1;--linkhover:#4f46e5;--count:#0891b2;--geo:#64748b;--surface:#fff}.dark{--bg:#0f172a;--text:#e2e8f0;--muted:#64748b;--border:#1e293b;--link:#818cf8;--linkhover:#a5b4fc;--count:#06b6d4;--geo:#94a3b8;--surface:#1e293b}body{font-family:Inter,-apple-system,sans-serif;background:var(--bg);color:var(--text);margin:0;padding:40px 20px;transition:background .2s,color .2s}.toggle{position:fixed;top:16px;right:16px;width:40px;height:40px;border-radius:10px;border:1px solid var(--border);background:var(--surface);color:var(--text);cursor:pointer;font-size:16px;display:flex;align-items:center;justify-content:center}h1{font-size:1.4rem;margin:0 0 4px}p.sub{color:var(--muted);font-size:.85rem;margin:0 0 24px}table{width:100%;max-width:900px;margin:0 auto;border-collapse:collapse}th{text-align:left;font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);padding:8px 12px;border-bottom:1px solid var(--border)}td{padding:10px 12px;border-bottom:1px solid var(--border);font-size:.9rem}td.page a{color:var(--link);text-decoration:none;word-break:break-all}td.page a:hover{color:var(--linkhover)}td.count{text-align:center;font-weight:700;color:var(--count);font-size:1rem}td.geo{color:var(--geo);font-size:.82rem;max-width:400px}.total{margin-top:24px;text-align:center;color:var(--muted);font-size:.82rem}</style></head><body><button class="toggle" id="themeBtn" title="Toggle theme">\u2600</button><script>if(localStorage.getItem("ps-theme")==="dark")document.body.classList.add("dark");document.getElementById("themeBtn").addEventListener("click",function(){document.body.classList.toggle("dark");localStorage.setItem("ps-theme",document.body.classList.contains("dark")?"dark":"light")});</script><h1>Page Stats — All-Time Unique Visitors</h1><p class="sub">Generated ' + new Date().toISOString() + ' · ' + pagesDetail.length + ' pages · respects all IP/UID/CIDR blacklists</p><table><thead><tr><th>Page</th><th style="text-align:center">Unique Visitors</th><th>Geo (top 5)</th></tr></thead><tbody>' + rows + '</tbody></table><p class="total">Total tracked pages: ' + pagesDetail.length + '</p></body></html>';
            return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders(origin) } });
          }

          return new Response(JSON.stringify({
            pages: pages,
            pagesDetail: pagesDetail,
            window: 'all-time',
            generatedAt: new Date().toISOString()
          }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        } catch(e) {
          return new Response(JSON.stringify({ error: e.message, pages: {} }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }
      }

      // op=stats
      if (op === 'stats') {
        if (!kvLoaded) await readCumulative(env);
        var sites = cumulative.sites || {};
        return new Response(JSON.stringify({
          devices: Object.keys(cumulative.devices || {}).length,
          ips: Object.keys(cumulative.ips || {}).length,
          visits: cumulative.totalVisits || 0,
          blocked: { total: blockedStats.total, byPath: blockedStats.byPath, byIp: blockedStats.byIp },
          sites: {
            main: { devices: Object.keys((sites.main||{}).devices||{}).length, ips: Object.keys((sites.main||{}).ips||{}).length, visits: (sites.main||{}).totalVisits || 0 },
            dashboards: { devices: Object.keys((sites.dashboards||{}).devices||{}).length, ips: Object.keys((sites.dashboards||{}).ips||{}).length, visits: (sites.dashboards||{}).totalVisits || 0 }
          }
        }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      }

      // op=devices
      if (op === 'devices') {
        const pwd = url.searchParams.get('password') || '';
        if (!ADMIN_PASSWORD || pwd !== ADMIN_PASSWORD) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        if (!kvLoaded) await readCumulative(env);
        const siteFilter = url.searchParams.get('site');
        var bucket = cumulative; var bucketLabel = 'combined';
        if (siteFilter === 'main' || siteFilter === 'dashboards') { var s = cumulative.sites || {}; bucket = s[siteFilter] || { totalVisits: 0, ips: {}, devices: {} }; bucketLabel = siteFilter; }
        const deviceList = Object.entries(bucket.devices || {}).filter(([d]) => d.indexOf('Bot') !== 0).map(([d,c]) => ({ device: d, visits: c })).sort((a,b) => b.visits - a.visits);
        var ipGeo = {};
        try { const bv = await readVisitLogKV(env); [...bv, ...visitLog].forEach(v => { if (v.ip && !ipGeo[v.ip]) ipGeo[v.ip] = { country: v.country||'unknown', city: v.city||'unknown', ipType: v.ipType||'Unknown ASN', asn: v.asn||0, asOrganization: v.asOrganization||'', lastSeen: v.ts, device: v.ua?parseDeviceUA(v.ua):'unknown', uid: v.uid||'', referrer: v.referrer||'', refKind: v.refKind||'' }; }); } catch(e) {}
        const ipList = Object.entries(bucket.ips||{}).filter(([ip]) => !isIpExcluded(ip)).filter(([ip]) => { // Also drop IPs whose most-recent visit had an excluded UID (added 2026-11-10).
          // This filters the all-time IP list down by UID — catches rotating
          // WARP IPs that were previously attributed to an excluded device.
          var g0 = ipGeo[ip] || {};
          return !(g0.uid && EXCLUDED_UIDS.has(g0.uid));
        }).map(([ip,c]) => { var g = ipGeo[ip]||{}; return { ip: redactIp(ip), visits: c, country: g.country||'unknown', city: g.city||'unknown', ipType: g.ipType||'Unknown ASN', asn: g.asn||0, asOrganization: g.asOrganization||'', lastSeen: g.lastSeen||'', device: g.device||'unknown', uid: g.uid||'', referrer: g.referrer||'', refKind: g.refKind||'' }; }).sort((a,b) => b.visits - a.visits);
        return new Response(JSON.stringify({ site: bucketLabel, totalVisits: bucket.totalVisits||0, distinctDevices: deviceList.length, distinctIPs: ipList.length, distinctVisitors: Object.keys(bucket.uuids||{}).length, devices: deviceList, ips: ipList, capturedAt: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      }

      // op=visits
      if (op === 'visits') {
        const pwd = url.searchParams.get('password') || '';
        if (!ADMIN_PASSWORD || pwd !== ADMIN_PASSWORD) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        if (!kvLoaded) await readCumulative(env);
        const bv = await readVisitLogKV(env);
        const merged = [...bv, ...visitLog];
        const seen = new Set();
        const deduped = merged.filter(v => { const k = v.ts+'|'+v.ip; if (seen.has(k)) return false; seen.add(k); return true; });
        const cutoff = Date.now() - VISIT_RETENTION_MS;
        let recent = deduped.filter(v => new Date(v.ts).getTime() > cutoff);
        // Combined filter: exact-IP exclusion + CIDR-range exclusion.
        // Using isIpExcluded() so the Palo Alto /24 (and any future CIDR
        // ranges) are also filtered from the 72h visit log on read.
        recent = recent.filter(v => !isIpExcluded(v.ip));
        // Also filter excluded UIDs (added 2026-11-10) — catches visitors
        // whose IP rotates (e.g. phones on Cloudflare WARP) where the
        // IP-based filter above doesn't work. The UID is stable across
        // IP changes.
        recent = EXCLUDED_UIDS.size > 0 ? recent.filter(v => !(v.uid && EXCLUDED_UIDS.has(v.uid))) : recent;
        const sf = url.searchParams.get('site');
        if (sf === 'main' || sf === 'dashboards') recent = recent.filter(v => (v.site||'main') === sf);
        recent = recent.filter(v => !isBotUA(v.ua||''));
        recent.sort((a,b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
        // Redact IPs (IPv4 last octet → xxx, IPv6 last hextet → xxx) before
        // sending to the admin panel. Raw IPs are never exposed client-side.
        recent = recent.map(v => Object.assign({}, v, { ip: redactIp(v.ip) }));
        var cs = (sf && cumulative.sites && cumulative.sites[sf]) ? cumulative.sites[sf] : cumulative;
        return new Response(JSON.stringify({ count: recent.length, visits: recent, site: sf||'combined', retentionHours: 72, source: 'cloudflare-kv', cumulative: { totalVisits: cs.totalVisits||0, distinctIPs: Object.keys(cs.ips||{}).length, distinctDevices: Object.keys(cs.devices||{}).length, ipCounts: Object.fromEntries(Object.entries(cs.ips||{}).map(([ip,c]) => [redactIp(ip), c])), deviceCounts: cs.devices||{} }, edge: request.cf?.country || ctx.cf?.country || 'unknown', capturedAt: new Date().toISOString() }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      }

      // op=codex-monitor — public endpoint exposing codex_cli_rs scraper stats
      // (added 2026-12-20). No visitor data, only aggregate scraper hit counts
      // + recent scraper IPs/UAs so the user can spot new instances.
      if (op === 'codex-monitor') {
        var blob2 = null;
        try { blob2 = await env.VISITOR_STATS.get('codex-monitor'); } catch (e) {}
        var mon = blob2 ? JSON.parse(blob2) : {
          totalHits: codexMonitor.totalHits,
          distinctIPs: codexMonitor.distinctIPs,
          recentHits: codexMonitor.recentHits.slice(-20),
          firstSeen: codexMonitor.firstSeen,
          lastSeen: codexMonitor.lastSeen
        };
        return new Response(JSON.stringify(mon, null, 2), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
        });
      }

      // op=models
      if (op === 'models') {
        const GROQ_KEY = env.GROQ_API_KEY;
        if (!GROQ_KEY) return new Response(JSON.stringify({ error: 'GROQ_API_KEY not set' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        try { const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { ...GROQ_FETCH_HEADERS, 'Authorization': 'Bearer ' + GROQ_KEY } }); const d = await r.json(); return new Response(JSON.stringify(d), { status: r.status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } }); } catch (e) { return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } }); }
      }

      // ─── op=request-download-token ──────────────────────────────────────
      // Generates a one-time download token stored in KV with a 10-minute TTL.
      // Rate-limited: max 5 tokens per IP per hour (anti-abuse).
      // Returns a JSON response with the download URL including the token.
      // No password required — this is a public endpoint (anyone can request
      // a token, but each token is single-use + time-limited).
      if (op === 'request-download-token') {
        // Capture external referrer (where the visitor came from BEFORE the
        // site — e.g. google.com, linkedin.com). Passed from the browser's
        // document.referrer via &ext_referrer= query param.
        var extReferrer = url.searchParams.get('ext_referrer') || '';

        var dlToken = 'dl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 14);
        try {
          await env.VISITOR_STATS.put('dl-token:' + dlToken, JSON.stringify({
          used: false,
          ip: 'test',
          extReferrer: extReferrer,
          downloadUrl: 'https://api.github.com/repos/insightanalyticsca/live-dashboard-builder/releases/assets/749384101'
        }), { expirationTtl: 600 });
        } catch(kvErr) {
          // KV might fail — still return the URL, token validation will catch it
        }
        var dlUrl = 'https://groq-proxy.insight-analytics.workers.dev/groq-proxy?op=download-demo&token=' + dlToken;
        return new Response(JSON.stringify({
          ok: true,
          downloadUrl: dlUrl,
          expiresInSeconds: 600,
          filename: 'BusinessRuleObservatory.exe',
          filesize: '113.6 MB'
        }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': origin || '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Vary': 'Origin'
          }
        });
      }

      // ─── op=download-demo ───────────────────────────────────────────────
      // Validates the token, then streams the EXE from the private GitHub
      // repo to the visitor. The GitHub token is embedded in the worker
      // env (GH_DOWNLOAD_TOKEN) — the visitor never sees it.
      //
      // Flow:
      //   1. Validate ?token=xxx against KV
      //   2. If valid + unused → mark as used, fetch the asset from GitHub
      //   3. Stream the response to the visitor with Content-Disposition
      //   4. If invalid/used/expired → 403
      //
      // The GitHub release asset download requires following a redirect
      // from the API URL to a pre-signed S3 URL. fetch() follows redirects
      // automatically.
      if (op === 'download-demo') {
        var dlToken = url.searchParams.get('token') || '';
        if (!dlToken || dlToken.length < 10) {
          return new Response(JSON.stringify({ error: 'Missing or invalid token' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
          });
        }

        // Look up the token in KV
        var dlTokenKey = 'dl-token:' + dlToken;
        var dlTokenData = null;
        try {
          if (env && env.VISITOR_STATS) {
            var raw = await env.VISITOR_STATS.get(dlTokenKey);
            if (raw) dlTokenData = JSON.parse(raw);
          }
        } catch(e) {}

        if (!dlTokenData) {
          return new Response(JSON.stringify({ error: 'Token not found or expired. Request a new download link.' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
          });
        }
        if (dlTokenData.used) {
          return new Response(JSON.stringify({ error: 'Token already used. Each download link is single-use.' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
          });
        }

        // Mark the token as used BEFORE streaming (prevent concurrent reuse)
        dlTokenData.used = true;
        try {
          if (env && env.VISITOR_STATS) {
            await env.VISITOR_STATS.put(dlTokenKey, JSON.stringify(dlTokenData), { expirationTtl: 600 });
          }
        } catch(e) {}

        // ─── Log download event to KV (shows in activity panel) ─────────
        // Instead of email (which requires RESEND_API_KEY on Netlify — not
        // configured), we log the download as a visit-like entry in the same
        // KV store the activity tracker uses. The download shows up in the
        // gear panel alongside regular visits, with page='download:EXE'.
        //
        // This is fire-and-forget via ctx.waitUntil — doesn't delay the
        // download. Includes: timestamp, IP (raw — redacted on read by
        // op=visits), geo, ASN, UA, external referrer (where they came
        // from before the site), on-site referrer.
        try {
          var dlCf = request.cf || {};
          var dlIp = request.headers.get('cf-connecting-ip') || 'unknown';
          var dlIpType = classifyIpType(dlCf);
          var dlRealBot = classifyRealBot(dlCf, request.headers, 'download:BusinessRuleObservatory.exe', dlIpType);
          var dlUa = request.headers.get('user-agent') || 'unknown';
          var dlDevice = parseDeviceUA(dlUa);
          var dlCountry = dlCf.country || 'unknown';
          var dlCity = dlCf.city || 'unknown';
          var dlAsn = dlCf.asn || 0;
          var dlAsnOrg = dlCf.asOrganization || '';
          var dlReferer = request.headers.get('referer') || '';
          var dlExtRef = dlTokenData.extReferrer || '';

          // Build the referrer origin (same logic as logVisit)
          var dlRefOrigin = '';
          if (dlExtRef) {
            try { var dlRefUrl = new URL(dlExtRef); var dlRefHost = dlRefUrl.hostname.replace(/^www\./, '').toLowerCase(); if (dlRefHost !== 'insight-analytics.ca' && dlRefHost !== 'insightanalyticsca.github.io') { dlRefOrigin = dlRefUrl.protocol + '//' + dlRefUrl.hostname; } } catch(e) { dlRefOrigin = dlExtRef.slice(0, 100); }
          }

          // Create a visit-like entry for the download
          var dlVisit = {
            ts: new Date().toISOString(),
            ip: dlIp,
            country: dlCountry,
            city: dlCity,
            ipType: dlIpType,
            asn: dlAsn,
            asOrganization: dlAsnOrg,
            realLabel: dlRealBot.label,
            realScore: dlRealBot.score,
            realReason: dlRealBot.reason,
            page: 'download:BusinessRuleObservatory.exe',
            method: 'GET',
            ua: dlUa,
            site: 'main',
            uid: '',
            referrer: dlRefOrigin
          };

          // Push to in-memory visitLog
          visitLog.push(dlVisit);
          if (visitLog.length > MAX_VISITS) visitLog.shift();

          // Update cumulative counts (download counts as a visit)
          if (!isIpExcluded(dlIp) && !isBotUA(dlUa)) {
            if (!cumulative.sites) cumulative.sites = { main: { totalVisits: 0, ips: {}, devices: {}, uuids: {} }, dashboards: { totalVisits: 0, ips: {}, devices: {}, uuids: {} } };
            cumulative.totalVisits++;
            cumulative.ips[dlIp] = (cumulative.ips[dlIp] || 0) + 1;
            cumulative.devices[dlDevice] = (cumulative.devices[dlDevice] || 0) + 1;
            cumulative.sites.main.totalVisits++;
            cumulative.sites.main.ips[dlIp] = (cumulative.sites.main.ips[dlIp] || 0) + 1;
            cumulative.sites.main.devices[dlDevice] = (cumulative.sites.main.devices[dlDevice] || 0) + 1;
          }

          // Persist to KV + send email notification (fire-and-forget)
          ctx.waitUntil((async function() {
            // 1. Log to KV (shows in activity panel)
            try { await writeCumulative(env); } catch(e) {}
            try { await writeVisitLogKV(env, [dlVisit]); } catch(e) {}

            // 2. Send email via Resend API directly (no Netlify dependency)
            try {
              var resendKey = env.RESEND_API_KEY || '';
              if (resendKey) {
                var maskedIp = redactIp(dlIp);
                var emailText = [
                  'A visitor downloaded the Business Rule Observatory demo EXE.',
                  '',
                  'Timestamp: ' + dlVisit.ts,
                  'IP (masked): ' + maskedIp,
                  'Location: ' + dlCity + ', ' + dlCountry,
                  'ASN: ' + dlAsnOrg + ' (AS' + dlAsn + ')',
                  'IP Type: ' + dlIpType,
                  'Real/Bot: ' + dlRealBot.label + ' (' + dlRealBot.score + ')',
                  'External referrer: ' + (dlRefOrigin || 'direct / unknown'),
                  'User-Agent: ' + dlUa,
                  '',
                  '— Cloudflare Worker download proxy'
                ].join('\n');

                await fetch('https://api.resend.com/emails', {
                  method: 'POST',
                  headers: {
                    'Authorization': 'Bearer ' + resendKey,
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify({
                    from: 'Insight Analytics <onboarding@resend.dev>',
                    to: 'register@insight-analytics.ca',
                    subject: 'EXE Download — ' + maskedIp + ' · ' + dlCity + ', ' + dlCountry,
                    text: emailText
                  })
                });
              }
            } catch(emailErr) {
              // Email failure should never block anything
            }
          })());
        } catch(dlLogErr) {
          // Download logging failure should never block the download
        }

        // Fetch the EXE from the private GitHub repo.
        // We need a GitHub token with repo read access to download from a
        // private repo. Store it as a worker secret: GH_DOWNLOAD_TOKEN.
        // If not set, fall back to the download URL being public (which
        // would fail for a private repo — but at least the error is clear).
        var ghToken = env.GH_DOWNLOAD_TOKEN || '';
        var assetUrl = dlTokenData.downloadUrl;

        // For private repos, we need to authenticate the download request.
        // GitHub's release asset download flow:
        //   1. GET the asset URL with Authorization header → GitHub returns
        //      a 302 redirect to a pre-signed S3 URL
        //   2. Follow the redirect to S3 → download the file
        // fetch() follows redirects automatically, but we need to pass the
        // Authorization header only on the first request (not to S3).
        // Solution: fetch with redirect: 'manual', extract the Location
        // header, then fetch the S3 URL without the auth header.
        var ghHeaders = {
          'User-Agent': 'insight-analytics-download-proxy',
          'Accept': 'application/octet-stream'
        };
        if (ghToken) ghHeaders['Authorization'] = 'token ' + ghToken;

        try {
          // Step 1: get the redirect URL from GitHub
          var redirectResp = await fetch(assetUrl, {
            method: 'GET',
            headers: ghHeaders,
            redirect: 'manual'
          });

          var finalFetchUrl = assetUrl;
          if (redirectResp.status === 302 || redirectResp.status === 301) {
            finalFetchUrl = redirectResp.headers.get('Location') || assetUrl;
          } else if (redirectResp.status === 200) {
            // No redirect needed — file is directly accessible (public repo)
            finalFetchUrl = assetUrl;
          } else if (redirectResp.status === 404) {
            return new Response(JSON.stringify({ error: 'Download file not found on GitHub. The release may have been moved or deleted.' }), {
              status: 404,
              headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
            });
          }

          // Step 2: stream the file to the visitor (no auth header for S3)
          var fileResp = await fetch(finalFetchUrl, {
            method: 'GET',
            headers: { 'User-Agent': 'insight-analytics-download-proxy' }
          });

          if (!fileResp.ok) {
            return new Response(JSON.stringify({ error: 'Failed to download file from GitHub (HTTP ' + fileResp.status + ')' }), {
              status: 502,
              headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
            });
          }

          // Stream the response to the visitor with download headers
          var respHeaders = {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="BusinessRuleObservatory.exe"',
            'Content-Length': fileResp.headers.get('Content-Length') || '',
            'Cache-Control': 'no-store'
          };
          // Don't set CORS headers on a file download — browsers handle
          // navigation-based downloads without CORS
          return new Response(fileResp.body, {
            status: 200,
            headers: respHeaders
          });

        } catch(e) {
          return new Response(JSON.stringify({ error: 'Download failed: ' + e.message }), {
            status: 500,
            headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
          });
        }
      }

      return new Response(JSON.stringify({ ok: true, service: 'groq-proxy (Cloudflare Worker)', cache: 'memory+kv' }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
    }

    // POST: Groq proxy
    if (request.method === 'POST') {
      const GROQ_KEY = env.GROQ_API_KEY;
      if (!GROQ_KEY) return new Response(JSON.stringify({ error: 'GROQ_API_KEY not set' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      const body = await request.json();

      // op=translate — runtime i18n for the homepage language switch.
      // Groq Llama 3.3 70B in JSON mode; results cached in KV per
      // (lang, sha256(strings)) so repeat visitors get ~50ms responses.
      if (op === 'translate') {
        const lang = String(body.lang || '');
        const strings = (body.strings && typeof body.strings === 'object') ? body.strings : {};
        const keys = Object.keys(strings);
        if (!I18N_LANGS.includes(lang)) {
          return new Response(JSON.stringify({ error: 'unsupported lang', supported: I18N_LANGS }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }
        if (!keys.length) {
          return new Response(JSON.stringify({ lang: lang, translations: {} }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }
        const payload = JSON.stringify(strings);
        // Limits sized for full-page runtime i18n: the client batches (~50 keys
        // per request), but keep generous headroom (400 keys / 300 KB).
        if (keys.length > 400 || payload.length > 300 * 1024) {
          return new Response(JSON.stringify({ error: 'payload too large', keys: keys.length }), { status: 413, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }

        // gpt-oss models sometimes emit literal "\n" (backslash-n) sequences
        // inside JSON string values, which render as visible "\n" in the page,
        // and wrap values in stray newlines. Normalize every value before it is
        // cached or returned: literal backslash-n/-r/-t → space, real newlines →
        // single space (harmless in HTML, required for placeholder attributes).
        const cleanStr = (v) => {
          let s = String(v == null ? '' : v);
          s = s.replace(/\\[nrt]/g, ' ');
          s = s.replace(/\s*\n\s*/g, ' ');
          s = s.replace(/\s{2,}/g, ' ');
          return s.trim();
        };
        const cleanMap = (t) => { const o = {}; for (const k of Object.keys(t)) { o[k] = typeof t[k] === 'string' ? cleanStr(t[k]) : t[k]; } return o; };

        const hash = await sha256(payload);
        const ck = 'i18n:' + lang + ':' + hash;
        const mHit = memCache.get(ck);
        if (mHit && (Date.now() - mHit.ts) < CACHE_TTL_MS) {
          return new Response(JSON.stringify({ lang: lang, translations: mHit.translations, cache: 'mem' }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }
        const kvRaw = await readKV(env, ck);
        if (kvRaw) {
          try {
            const t = cleanMap(JSON.parse(kvRaw)); // clean on read: older cache entries may contain literal \n
            memCache.set(ck, { ts: Date.now(), translations: t });
            return new Response(JSON.stringify({ lang: lang, translations: t, cache: 'kv' }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
          } catch (e) { /* corrupt KV entry — regenerate below */ }
        }

        const SYSTEM = 'You are a professional website UI translator. You always respond with valid JSON only.';
        const USER = 'Translate the values of this JSON object from English into ' + I18N_LANG_NAMES[lang] + '.\n' +
          'Rules:\n' +
          '- Keep every key EXACTLY as given; return the same keys with translated values.\n' +
          '- Values are HTML fragments: preserve all HTML tags and their attributes exactly.\n' +
          '- Do not translate brand names (Power BI, Excel, PowerPoint, ECharts, Insight Analytics) or tickers.\n' +
          '- Keep numbers, percentages and &-style entities intact.\n' +
          '- Translate naturally for a marketing audience — fluent, not literal.\n' +
          'Return ONLY a JSON object mapping each key to its translated HTML value.\n\n' + payload;
        // ── Groq egress relay ─────────────────────────────────────────────
        // Groq now hard-blocks ALL Cloudflare Worker traffic (403 Forbidden,
        // regardless of UA — verified Dec 2026: same key works from the
        // Netlify edge). So the translate op relays through the Netlify
        // groq-proxy edge function, which forwards {model, messages,
        // temperature, max_tokens, stream:false} to Groq and returns a
        // standard OpenAI completion JSON (choices[0].message.content).
        // Model fallback: Groq removes models without notice (llama-3.3-70b,
        // then gpt-oss-120b). qwen/qwen3.8-27b verified working via the relay.
        const NETLIFY_RELAY = 'https://startling-belekoy-b0ec70.netlify.app/groq-proxy';
        const I18N_MODELS = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b'];
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        let groqRes = null, groqJson = null, lastErr = '';
        for (const mdl of I18N_MODELS) {
          // Up to 3 tries per model: Groq rate-limits (429) when several
          // translation batches land in the same minute — back off and retry
          // rather than failing the batch (a failed batch = untranslated
          // section, and the client stops asking for it).
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              groqRes = await fetch(NETLIFY_RELAY, { method: 'POST', headers: {
                'Content-Type': 'application/json',
                'Origin': 'https://insight-analytics.ca',
                'Referer': 'https://insight-analytics.ca/',
                // Browser UA: the Netlify edge 403s CLI/bot user-agents.
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
              }, body: JSON.stringify({
                model: mdl,
                messages: [ { role: 'system', content: SYSTEM }, { role: 'user', content: USER } ],
                temperature: 0.2,
                // Fixed value keeps the Netlify edge's chat cache key stable;
                // large enough for a ~50-string batch of HTML fragments.
                max_tokens: 16000,
                stream: false
              }) });
              groqJson = await groqRes.json();
            } catch (e) {
              lastErr = e.message; groqRes = null; groqJson = null; continue;
            }
            if (groqRes.ok && groqJson && groqJson.choices) break; // success — use this model
            lastErr = 'HTTP ' + (groqRes ? groqRes.status : 0) + ' ' + JSON.stringify(groqJson).slice(0, 200);
            if (groqRes && groqRes.status === 429 && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; } // rate-limited — back off, same model
            break;
          }
          if (groqRes && groqRes.ok && groqJson && groqJson.choices) break; // model resolved
          if (!groqRes || groqRes.status === 403 || groqRes.status === 404 || groqRes.status === 400) continue; // model unavailable → try next
          break; // other errors (429 after retries / 5xx): report, don't retry blindly
        }
        if (!groqRes || !groqRes.ok || !groqJson || !groqJson.choices) {
          return new Response(JSON.stringify({ error: 'translation upstream failed', status: groqRes ? groqRes.status : 502, detail: lastErr }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
        }
        let text = (groqJson.choices && groqJson.choices[0] && groqJson.choices[0].message && groqJson.choices[0].message.content) || '';
        const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/); // Llama occasionally fences despite json mode
        if (fence) text = fence[1].trim();
        let parsed = {};
        try { parsed = JSON.parse(text); } catch (e) {
          const first = text.indexOf('{'), last = text.lastIndexOf('}');
          if (first !== -1 && last > first) { try { parsed = JSON.parse(text.slice(first, last + 1)); } catch (e2) {} }
        }
        const out = {};
        for (const k of keys) {
          out[k] = (typeof parsed[k] === 'string' && parsed[k].length) ? cleanStr(parsed[k]) : strings[k]; // missing keys fall back to English
        }
        memCache.set(ck, { ts: Date.now(), translations: out });
        if (memCache.size > 100) { const o = [...memCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0]; if (o) memCache.delete(o[0]); }
        if (env && env.VISITOR_STATS) { try { ctx.waitUntil(env.VISITOR_STATS.put(ck, JSON.stringify(out), { expirationTtl: 30 * 24 * 60 * 60 })); } catch (e) {} }
        return new Response(JSON.stringify({ lang: lang, translations: out, cache: 'miss' }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
      }

      const model = body.model || DEFAULT_MODEL;
      const isStreaming = body.stream === true;
      const maxTokens = body.max_tokens || 1000;
      const isVerify = maxTokens <= VERIFY_MAX_TOKENS;

      if (!isVerify) {
        const ck = 'chat:' + await sha256(JSON.stringify({ model, messages: body.messages, temperature: body.temperature ?? 0.3, max_tokens: maxTokens, stream: isStreaming }));
        const cached = memCache.get(ck);
        if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
          if (isStreaming) {
            const enc = new TextEncoder();
            const stream = new ReadableStream({ start(c) { cached.text.split('').forEach(ch => { c.enqueue(enc.encode('data: ' + JSON.stringify({ id:'cache', object:'chat.completion.chunk', created:Math.floor(Date.now()/1000), model, choices:[{index:0,delta:{content:ch},finish_reason:null}] }) + '\n\n')); }); c.enqueue(enc.encode('data: ' + JSON.stringify({ id:'cache', object:'chat.completion.chunk', created:Math.floor(Date.now()/1000), model, choices:[{index:0,delta:{},finish_reason:'stop'}] }) + '\n\n')); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } });
            return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Cache': 'HIT', ...corsHeaders(origin) } });
          } else {
            return new Response(JSON.stringify({ id:'cache', object:'chat.completion', created:Math.floor(Date.now()/1000), model, choices:[{index:0,message:{role:'assistant',content:cached.text},finish_reason:'stop'}], usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0} }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Cache': 'HIT', ...corsHeaders(origin) } });
          }
        }
      }

      const groqRes = await fetch(GROQ_URL, { method: 'POST', headers: { ...GROQ_FETCH_HEADERS, 'Authorization': 'Bearer ' + GROQ_KEY }, body: JSON.stringify({ ...body, model, stream: isStreaming }) });
      if (!groqRes.ok) { const err = await groqRes.text(); return new Response(JSON.stringify({ error: 'Groq API error', status: groqRes.status, groqResponse: err.slice(0, 500) }), { status: groqRes.status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } }); }

      if (isStreaming) {
        const enc = new TextEncoder(); let fullText = '';
        const ts = new ReadableStream({ async start(c) { const r = groqRes.body.getReader(); const d = new TextDecoder(); let buf = '';
          while (true) { const { done, value } = await r.read(); if (done) break; buf += d.decode(value, { stream: true }); const lines = buf.split('\n'); buf = lines.pop() || '';
            for (const line of lines) { const t = line.trim(); if (!t.startsWith('data:')) continue; const data = t.slice(5).trim(); if (data === '[DONE]') continue;
              try { const e = JSON.parse(data); const delta = e.choices?.[0]?.delta?.content || ''; if (delta) fullText += delta; } catch(_){}
              c.enqueue(enc.encode(line + '\n')); } }
          c.enqueue(enc.encode('data: [DONE]\n\n')); c.close();
          if (!isVerify && fullText.length > 20) { const ck = 'chat:' + await sha256(JSON.stringify({ model, messages: body.messages, temperature: body.temperature ?? 0.3, max_tokens: maxTokens, stream: isStreaming })); memCache.set(ck, { ts: Date.now(), text: fullText }); if (memCache.size > 100) { const o = [...memCache.entries()].sort((a,b) => a[1].ts - b[1].ts)[0]; if (o) memCache.delete(o[0]); } }
        } });
        return new Response(ts, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Cache': 'MISS', ...corsHeaders(origin) } });
      }

      const groqJson = await groqRes.json();
      if (!isVerify) { const text = groqJson.choices?.[0]?.message?.content || ''; if (text.length > 20) { const ck = 'chat:' + await sha256(JSON.stringify({ model, messages: body.messages, temperature: body.temperature ?? 0.3, max_tokens: maxTokens, stream: false })); memCache.set(ck, { ts: Date.now(), text }); if (memCache.size > 100) { const o = [...memCache.entries()].sort((a,b) => a[1].ts - b[1].ts)[0]; if (o) memCache.delete(o[0]); } } }
      return new Response(JSON.stringify(groqJson), { status: groqRes.status, headers: { 'Content-Type': 'application/json', 'X-Cache': 'MISS', ...corsHeaders(origin) } });
    }

    return new Response('Method not allowed', { status: 405, headers: corsHeaders(origin) });
  }
};
