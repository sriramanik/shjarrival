// Reads the "Today" tab of the Sharjah Airport passenger arrivals page.
const cheerio = require('cheerio');
const { normFlight } = require('./parse');

const SOURCE_URL = process.env.SOURCE_URL ||
  'https://www.sharjahairport.ae/en/traveller/flight-information/passenger-arrivals/';

const FLIGHT_TEXT_RE = /^([A-Z0-9]{2})\s*(\d{1,4}[A-Z]?)$/i;
const STATUS_RE = /\b(Scheduled|Estimated|Arrived|Landed|Delayed|Cancelled|Canceled|Diverted|Expected|On Time)\b\s*((?:[01]?\d|2[0-3]):[0-5]\d)?/i;
const TIME_RE = /\b((?:[01]?\d|2[0-3]):[0-5]\d)\b/g;
const clean = (s) => String(s || '').replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim();

function statusKind(word) {
  const w = word.toLowerCase();
  if (w === 'arrived' || w === 'landed') return 'arrived';
  if (w === 'estimated' || w === 'expected' || w === 'delayed') return 'estimated';
  if (w === 'scheduled' || w === 'on time') return 'scheduled';
  if (w.startsWith('cancel')) return 'cancelled';
  if (w === 'diverted') return 'diverted';
  return 'other';
}

function findTodayScope($) {
  // The tab link "Today" points at the pane id (currently "#today").
  let id = null;
  $('a').each((_, a) => {
    if (clean($(a).text()).toLowerCase() === 'today') {
      const href = $(a).attr('href') || '';
      if (href.startsWith('#') && href.length > 1) { id = href.slice(1); return false; }
    }
  });
  const candidates = [id, 'today'].filter(Boolean);
  for (const c of candidates) {
    const el = $(`[id="${c}"]`);
    if (el.length) return { scope: el.first(), todayFound: true };
  }
  return { scope: $('body'), todayFound: false };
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

function parseArrivals(html) {
  const $ = cheerio.load(html);
  const { scope, todayFound } = findTodayScope($);
  const flights = new Map();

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
    if (!row.length) return;
    const nodes = textNodes($, row[0]);
    const rowText = nodes.join(' ');
    const sm = rowText.match(STATUS_RE);
    if (!sm) return;
    // guard: row must not contain several flights
    const statuses = rowText.match(new RegExp(STATUS_RE.source, 'gi')) || [];
    if (statuses.length > 1) return;

    const key = normFlight(fm[1] + fm[2]);
    if (flights.has(key)) return; // keep first occurrence in Today

    const fIdx = nodes.findIndex((t) => t === own);
    const airline = fIdx > 0 ? nodes[fIdx - 1] : '';
    let origin = '';
    for (let i = fIdx + 1; i < nodes.length; i++) {
      const t = nodes[i];
      if (/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(t) || STATUS_RE.test(t) || /^track$/i.test(t)) continue;
      origin = t; break;
    }
    const beforeStatus = rowText.slice(0, sm.index);
    const times = beforeStatus.match(TIME_RE) || [];
    flights.set(key, {
      flight: key,
      airline,
      origin,
      scheduled: times[times.length - 1] || null,
      statusText: clean(sm[0]),
      status: statusKind(sm[1]),
      statusTime: sm[2] ? sm[2].padStart(5, '0') : null,
    });
  });

  return { todayFound, flights };
}

async function fetchArrivals() {
  const res = await fetch(SOURCE_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Airport site returned HTTP ${res.status}`);
  return parseArrivals(await res.text());
}

module.exports = { fetchArrivals, parseArrivals, SOURCE_URL };
