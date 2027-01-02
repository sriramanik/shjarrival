// Airline watch (default: Airblue, PA): every arrival into and departure out of SHJ for
// today and tomorrow, read from the SHJ Airport arrivals and departures pages.
// Runs on the server on its own timer, whether or not anyone has the dashboard open.
// If the airport site doesn't load, the last data is kept and the next run tries again.

const { getPage, parseArrivals } = require('./scraper');

const ARRIVALS_URL = process.env.SOURCE_URL ||
  'https://www.sharjahairport.ae/en/traveller/flight-information/passenger-arrivals/';
const DEPARTURES_URL = process.env.DEPARTURES_URL ||
  'https://www.sharjahairport.ae/en/traveller/flight-information/passenger-departures/';
const PREFIXES = String(process.env.WATCH_PREFIXES || 'PA').toUpperCase().split(/[\s,]+/).filter(Boolean);
const WATCH_NAME = process.env.WATCH_NAME || 'Airblue';

// ---------- dates in UAE time ----------
function uaeDate(offsetDays = 0, base = new Date()) {
  const d = new Date(base.getTime() + offsetDays * 864e5);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// the date a status time falls on: an estimate/departure can roll past midnight
function statusDate(date, sched, time) {
  if (!time || !sched) return date;
  const s = toMin(sched), t = toMin(time);
  if (t < s - 360) return addDays(date, 1);
  if (t > s + 1080) return addDays(date, -1);
  return date;
}

function isWatched(rec) {
  return PREFIXES.some((p) => rec.flight.startsWith(p)) || new RegExp(WATCH_NAME, 'i').test(rec.airline || '');
}

// Turn one page's rows into dated records for the watched airline
function extract(html, dir, today) {
  const { flights, todayFound } = parseArrivals(html);
  const out = [];
  for (const list of flights.values()) {
    for (const r of list) {
      if (!isWatched(r)) continue;
      const date = addDays(today, r.day);
      const sched = r.scheduled || r.statusTime;
      out.push({
        key: `${dir}|${date}|${r.flight}|${(r.origin || '').toUpperCase()}`,
        dir, date, flight: r.flight, airline: r.airline, station: r.origin,
        sched, status: r.status, statusText: r.statusText, time: r.statusTime,
        timeDate: statusDate(date, sched, r.statusTime),
      });
    }
  }
  return { out, todayFound };
}

// store: { records: {key: rec}, runs: {arrivals:{...}, departures:{...}} }
async function run(store) {
  store.records = store.records || {};
  store.runs = store.runs || {};
  const today = uaeDate(0);
  const now = new Date().toISOString();

  for (const [dir, url] of [['arr', ARRIVALS_URL], ['dep', DEPARTURES_URL]]) {
    const runInfo = { at: now, ok: false };
    try {
      const res = await getPage(url);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const { out, todayFound } = extract(res.body, dir, today);
      if (!todayFound) throw new Error('page loaded but the Today tab was not found');
      const seenKeys = new Set();
      for (const r of out) {
        seenKeys.add(r.key);
        const prev = store.records[r.key];
        const changed = !prev || prev.statusText !== r.statusText;
        store.records[r.key] = {
          ...prev, ...r,
          firstSeen: prev?.firstSeen || now,
          lastSeen: now,
          changedAt: changed ? now : prev.changedAt,
          prevStatus: changed && prev ? prev.statusText : prev?.prevStatus || null,
          gone: false,
        };
      }
      // a flight we had for today/tomorrow that's no longer on the page
      for (const rec of Object.values(store.records)) {
        if (rec.dir === dir && rec.date >= today && !seenKeys.has(rec.key)) rec.gone = true;
      }
      Object.assign(runInfo, { ok: true, found: out.length });
      store.runs[dir] = runInfo;
      store.runs[dir + 'LastOk'] = now;
    } catch (e) {
      runInfo.error = String(e.message || e);
      store.runs[dir] = runInfo;
      console.error(`watch ${dir} failed:`, runInfo.error);
    }
  }

  // keep only today onwards: yesterday's flights are dropped once the UAE date changes
  for (const [k, rec] of Object.entries(store.records)) if (rec.date < today) delete store.records[k];
  store.today = today;
  console.log(`watch ${WATCH_NAME}: ${Object.keys(store.records).length} flights kept (today ${today})`);
}

function view(store) {
  const today = uaeDate(0), tomorrow = addDays(today, 1);
  const recs = Object.values(store.records || {}).filter((r) => r.date === today || r.date === tomorrow);
  const sort = (a, b) => (a.date + a.sched).localeCompare(b.date + b.sched);
  return {
    name: WATCH_NAME, prefixes: PREFIXES, today, tomorrow,
    arrivals: recs.filter((r) => r.dir === 'arr').sort(sort),
    departures: recs.filter((r) => r.dir === 'dep').sort(sort),
    runs: store.runs || {},
    urls: { arrivals: ARRIVALS_URL, departures: DEPARTURES_URL },
  };
}

module.exports = { run, view, extract, uaeDate, addDays, statusDate };
