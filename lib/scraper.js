// Reads the "Today" tab of the Sharjah Airport passenger arrivals page.
const cheerio = require('cheerio');
const { normFlight } = require('./parse');

const SOURCE_URL = process.env.SOURCE_URL ||
  'https://www.sharjahairport.ae/en/traveller/flight-information/passenger-arrivals/';

const FLIGHT_TEXT_RE = /^([A-Z0-9]{2})\s*(\d{1,4}[A-Z]?)$/i;
const STATUS_RE = /\b(Scheduled|Estimated|Arrived|Landed|Delayed|Cancelled|Canceled|Diverted|Expected|On Time|Departed|Airborne|Boarding|Final Call|Gate Closed|Gate Open|Go To Gate|Check-?in Open|Check-?in Closed|Closed)\b\s*((?:[01]?\d|2[0-3]):[0-5]\d)?/i;
const TIME_RE = /\b((?:[01]?\d|2[0-3]):[0-5]\d)\b/g;
const clean = (s) => String(s || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();

function statusKind(word) {
  const w = word.toLowerCase();
  if (w === 'arrived' || w === 'landed') return 'arrived';
  if (w === 'estimated' || w === 'expected' || w === 'delayed') return 'estimated';
  if (w === 'scheduled' || w === 'on time') return 'scheduled';
  if (w.startsWith('cancel')) return 'cancelled';
  if (w === 'diverted') return 'diverted';
  if (w === 'departed' || w === 'airborne') return 'departed';
  if (/boarding|final call|gate|check-?in|closed/.test(w)) return 'boarding';
  return 'other';
}

// Finds the Yesterday / Today / Tomorrow tab panes (linked from the tab buttons, currently #yesterday/#today/#tomorrow).
function findDayScopes($) {
  const ids = { yesterday: 'yesterday', today: 'today', tomorrow: 'tomorrow' };
  $('a').each((_, a) => {
    const t = clean($(a).text()).toLowerCase();
    const href = $(a).attr('href') || '';
    if (t in ids && href.startsWith('#') && href.length > 1) ids[t] = href.slice(1);
  });
  const offset = { yesterday: -1, today: 0, tomorrow: 1 };
  const scopes = [];
  for (const k of Object.keys(ids)) {
    const el = $(`[id="${ids[k]}"]`);
    if (el.length) scopes.push({ scope: el.first(), day: offset[k] });
  }
  const todayFound = scopes.some((x) => x.day === 0);
  if (!todayFound) return { scopes: [{ scope: $('body'), day: 0 }], todayFound: false };
  return { scopes, todayFound };
}

function textNodes($, el) {
  const out = [];
  const walk = (node) => {
    if (node.type === 'text') { const t = clean(node.data); if (t) out.push(t); }
    else if (node.children && !['script', 'style'].includes(node.name)) node.children.forEach(walk);
  };
  walk(el);
  return out;
}

function parseScope($, scope, day, all) {
  const seen = new Set();
  scope.find('*').each((_, el) => {
    const $el = $(el);
    if ($el.children().length) return;
    const own = clean($el.text());
    const fm = own.match(FLIGHT_TEXT_RE);
    if (!fm || !/\d/.test(fm[2])) return;

    // climb to the row: the first ancestor that also holds a status
    let row = $el.parent();
    for (let i = 0; i < 6 && row.length; i++) {
      if (STATUS_RE.test(textNodes($, row[0]).join(' '))) break;
      row = row.parent();
    }
    if (!row.length || seen.has(row[0])) return;
    const nodes = textNodes($, row[0]);
    const rowText = nodes.join(' ');
    const sm = rowText.match(STATUS_RE);
    if (!sm) return;
    const statuses = rowText.match(new RegExp(STATUS_RE.source, 'gi')) || [];
    if (statuses.length > 1) return; // row must hold one flight only
    seen.add(row[0]);

    const key = normFlight(fm[1] + fm[2]);
    const fIdx = nodes.findIndex((t) => t === own);
    const airline = fIdx > 0 ? nodes[fIdx - 1] : '';
    let origin = '';
    for (let i = fIdx + 1; i < nodes.length; i++) {
      const t = nodes[i];
      if (/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(t) || STATUS_RE.test(t) || /^track$/i.test(t)) continue;
      origin = t; break;
    }
    const times = rowText.slice(0, sm.index).match(TIME_RE) || [];
    const rec = {
      flight: key, airline, origin, day,
      scheduled: times.length ? times[times.length - 1].padStart(5, '0') : null,
      statusText: clean(sm[0]),
      status: statusKind(sm[1]),
      statusTime: sm[2] ? sm[2].padStart(5, '0') : null,
    };
    if (!all.has(key)) all.set(key, []);
    all.get(key).push(rec);
  });
}

// Returns every occurrence of each flight across the three tabs: Map<flight, [{..., day: -1|0|1}]>
function parseArrivals(html) {
  const $ = cheerio.load(html);
  const { scopes, todayFound } = findDayScopes($);
  const all = new Map();
  for (const { scope, day } of scopes) parseScope($, scope, day, all);
  const todayCount = [...all.values()].reduce((n, arr) => n + arr.filter((r) => r.day === 0).length, 0);
  return { todayFound, flights: all, todayCount };
}

const MATCH_WINDOW_MIN = Number(process.env.MATCH_WINDOW_MIN || 360);
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// Picks the occurrence whose scheduled time is closest to our STA.
// nowMin = current UAE minutes since midnight. Our STA is placed on the day (yesterday/today/tomorrow)
// nearest to now, so a 00:30 STA pasted at 23:00 is treated as tomorrow's.
function matchFlight(candidates, sta, nowMin) {
  if (!candidates?.length || !sta) return { match: null, others: candidates || [] };
  let s = toMin(sta);
  const k = [-1, 0, 1].reduce((best, d) => (Math.abs(s + d * 1440 - nowMin) < Math.abs(s + best * 1440 - nowMin) ? d : best), 0);
  s += k * 1440;
  let best = null, bestDiff = Infinity;
  for (const c of candidates) {
    // compare our STA with both the airport's scheduled time and its estimate/actual time;
    // a delayed flight can keep yesterday's schedule (22:05) but be estimated for this morning (07:14)
    const times = [];
    const sch = c.scheduled ? c.day * 1440 + toMin(c.scheduled) : null;
    if (sch != null) times.push(sch);
    if (c.statusTime) {
      let st = c.day * 1440 + toMin(c.statusTime);
      if (sch != null && st < sch - 360) st += 1440;      // estimate/arrival rolled past midnight
      else if (sch != null && st > sch + 1080) st -= 1440; // early arrival before midnight
      times.push(st);
      c.statusAbs = st;
    }
    for (const t of times) {
      const diff = Math.abs(t - s);
      if (diff < bestDiff) { best = c; bestDiff = diff; }
    }
  }
  if (best && bestDiff <= MATCH_WINDOW_MIN) return { match: best, others: candidates.filter((c) => c !== best) };
  return { match: null, others: candidates };
}

// ---------- HTTP layer (node:https so we can see the real error and retry) ----------
const https = require('node:https');
const http = require('node:http');
const zlib = require('node:zlib');
const dns = require('node:dns').promises;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
};
// TLS errors caused by the site's certificate chain (e.g. missing intermediate cert).
const CERT_CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_UNTRUSTED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED']);
const ALLOW_INSECURE = process.env.ALLOW_INSECURE_TLS !== '0';

function describe(e) {
  const c = e && (e.cause || e);
  const code = c?.code || e?.code || '';
  const hints = {
    ENOTFOUND: 'DNS lookup failed inside the container (check the VPS/Docker DNS)',
    EAI_AGAIN: 'DNS lookup timed out inside the container (check the VPS/Docker DNS)',
    ECONNREFUSED: 'connection refused',
    ECONNRESET: 'connection reset by the site (often a firewall/bot block for server IPs)',
    HPE_INVALID_HEADER_TOKEN: 'the site sent a malformed HTTP header',
    ETIMEDOUT: 'connection timed out (site may block your VPS IP or country)',
    UND_ERR_CONNECT_TIMEOUT: 'connection timed out (site may block your VPS IP or country)',
    ENETUNREACH: 'network unreachable (IPv6 problem?)',
    EHOSTUNREACH: 'host unreachable',
    TIMEOUT: 'no response within 30 s (site may block your VPS IP or country)',
  };
  const hint = hints[code] || (CERT_CODES.has(code) ? 'the site\u2019s SSL certificate chain is not trusted by Node' : '');
  return `${code ? code + ': ' : ''}${c?.message || e?.message || e}${hint ? ' \u2014 ' + hint : ''}`;
}

function get(url, { insecure = false, family = 0, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    // insecureHTTPParser: the airport server sends a header with stray whitespace that Node's strict parser rejects (HPE_INVALID_HEADER_TOKEN)
    const req = mod.get(u, { headers: HEADERS, family, rejectUnauthorized: !insecure, timeout: 30000, insecureHTTPParser: true }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, u).href, { insecure, family, redirects: redirects - 1 }));
      }
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      const stream = enc === 'br' ? res.pipe(zlib.createBrotliDecompress()) : enc === 'gzip' ? res.pipe(zlib.createGunzip())
        : enc === 'deflate' ? res.pipe(zlib.createInflate()) : res;
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      stream.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', reject);
  });
}

// Try normally, then IPv4-only, then (only for certificate-chain errors) without cert verification.
async function getPage(url = SOURCE_URL) {
  const attempts = [{ label: 'default' }, { label: 'ipv4', family: 4 }];
  let lastErr, certErr = false;
  for (const a of attempts) {
    try { return { ...(await get(url, a)), via: a.label, insecure: false }; }
    catch (e) { lastErr = e; if (CERT_CODES.has(e.code)) { certErr = true; break; } }
  }
  if (certErr && ALLOW_INSECURE) {
    try { return { ...(await get(url, { insecure: true })), via: 'cert-check-skipped', insecure: true }; }
    catch (e) { lastErr = e; }
  }
  throw new Error(describe(lastErr));
}

async function fetchArrivals() {
  const res = await getPage();
  if (res.status !== 200) {
    throw new Error(`Airport site returned HTTP ${res.status}${res.status === 403 || res.status === 429 ? ' \u2014 the site is blocking requests from your VPS' : ''}`);
  }
  const out = parseArrivals(res.body);
  if (!out.todayCount) throw new Error(`Page loaded (${res.body.length} bytes) but no flights were found in it \u2014 the page layout may have changed or a bot-check page was returned`);
  return { ...out, via: res.via, insecure: res.insecure };
}

// Step-by-step check for the Diagnose button.
async function diagnose() {
  const host = new URL(SOURCE_URL).hostname;
  const steps = [];
  const step = async (name, fn) => {
    const t = Date.now();
    try { const r = await fn(); steps.push({ name, ok: true, ms: Date.now() - t, detail: r }); return true; }
    catch (e) { steps.push({ name, ok: false, ms: Date.now() - t, detail: describe(e) }); return false; }
  };
  await step(`DNS lookup ${host}`, async () => (await dns.lookup(host, { all: true })).map((a) => a.address).join(', '));
  await step('Public internet (example.com)', async () => `HTTP ${(await get('https://example.com/')).status}`);
  await step('Airport page (normal)', async () => { const r = await get(SOURCE_URL); return `HTTP ${r.status}, ${r.body.length} bytes`; });
  await step('Airport page (IPv4 only)', async () => { const r = await get(SOURCE_URL, { family: 4 }); return `HTTP ${r.status}, ${r.body.length} bytes`; });
  await step('Airport page (cert check skipped)', async () => { const r = await get(SOURCE_URL, { insecure: true }); return `HTTP ${r.status}, ${r.body.length} bytes`; });
  await step('Parse Today tab', async () => {
    const r = await getPage();
    const p = parseArrivals(r.body);
    if (!p.todayCount) throw new Error(`no flights found (Today tab ${p.todayFound ? 'found' : 'NOT found'}); page starts: ${r.body.slice(0, 200).replace(/\s+/g, ' ')}`);
    return `${p.todayCount} flights on Today tab, ${p.flights.size} flight numbers across all tabs (via ${r.via})`;
  });
  await step('Radar: aircraft near SHJ (airplanes.live)', async () => { const r = await get('https://api.airplanes.live/v2/point/25.3286/55.5172/250'); return `HTTP ${r.status}, ${(JSON.parse(r.body).ac || []).length} aircraft within 250 nm`; });
  await step('Radar: callsign lookup (airplanes.live)', async () => { const r = await get('https://api.airplanes.live/v2/callsign/ABY1'); return `HTTP ${r.status}`; });
  await step('ADS-B live data (adsb.fi)', async () => { const r = await get('https://opendata.adsb.fi/api/v2/registration/A6-ANA'); return `HTTP ${r.status}`; });
  let ip = '';
  try { ip = (await get('https://api.ipify.org/')).body.trim(); } catch {}
  return { at: new Date().toISOString(), source: SOURCE_URL, serverIp: ip, steps };
}

module.exports = { fetchArrivals, parseArrivals, matchFlight, diagnose, get, getPage, SOURCE_URL };
