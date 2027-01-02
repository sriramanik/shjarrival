const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseLines } = require('./lib/parse');
const { fetchArrivals, matchFlight, diagnose, get, SOURCE_URL } = require('./lib/scraper');
const adsb = require('./lib/adsb');
const watch = require('./lib/watch');

const PORT = Number(process.env.PORT || 3000);
const PIN = String(process.env.DASHBOARD_PIN || '');
const POLL_MINUTES = Math.max(1, Number(process.env.POLL_MINUTES || 5));
const ADSB_MINUTES = Math.max(1, Number(process.env.ADSB_MINUTES || 3));
const ADSB_ENABLED = process.env.ADSB !== '0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'flights.json');
const SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('shj:' + PIN).digest('hex');
const SESSION_DAYS = Number(process.env.SESSION_DAYS || 30);

if (!/^\d{4,8}$/.test(PIN)) {
  console.error('DASHBOARD_PIN must be set to 4-8 digits.');
  process.exit(1);
}

// ---------- storage ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { flights: [], lastPoll: null, lastAdsb: null, watch: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
function save() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
function uaeNowMin() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
const isDone = (f) => (f.live && ['arrived', 'cancelled', 'diverted'].includes(f.live.status)) || !!f.adsb?.landed;

// ---------- auth ----------
function sign(exp) { return crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex'); }
function makeToken() { const exp = Date.now() + SESSION_DAYS * 864e5; return `${exp}.${sign(exp)}`; }
function validToken(t) {
  if (!t) return false;
  const [exp, sig] = t.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const a = Buffer.from(sig), b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
const attempts = new Map(); // ip -> {n, until}

// ---------- polling ----------
let polling = false;
let lastManual = 0;
async function poll(force = false) {
  if (polling) return;
  const pending = db.flights.filter((f) => !isDone(f));
  if (!pending.length && !force) return;
  polling = true;
  try {
    const { todayFound, flights, via, insecure } = await fetchArrivals();
    const now = new Date().toISOString();
    for (const f of db.flights) {
      if (isDone(f)) continue;
      const { match: hit, others } = matchFlight(flights.get(f.flight), f.sta, uaeNowMin());
      const prev = f.live;
      const otherTimes = others.map((o) => `${o.scheduled || o.statusTime}${o.day ? (o.day < 0 ? ' yesterday' : ' tomorrow') : ''}`);
      if (hit) {
        f.live = { ...hit, checkedAt: now };
        if (hit.day) f.live.note = `Listed on the airport's ${hit.day < 0 ? 'Yesterday' : 'Tomorrow'} tab`;
        if (!prev || prev.statusText !== hit.statusText) f.live.changedAt = now;
        else f.live.changedAt = prev.changedAt || now;
      } else {
        f.live = { status: 'not_found', statusText: 'Not on airport list', checkedAt: now, changedAt: prev?.changedAt || now,
          note: otherTimes.length ? `Airport only lists ${f.display} at ${otherTimes.join(', ')} \u2014 a different rotation, not matched` : '' };
      }
    }
    db.lastPoll = { at: now, ok: true, todayFound, onPage: flights.size, via, insecure };
    console.log(`poll ok: ${flights.size} flights on page (via ${via})`);
  } catch (e) {
    db.lastPoll = { at: new Date().toISOString(), ok: false, error: String(e.message || e) };
    console.error('poll failed:', e.message);
  } finally {
    polling = false;
    save();
  }
}
setInterval(() => poll(), POLL_MINUTES * 60e3);

// ---------- ADS-B live tracking (by registration) ----------
let adsbBusy = false;
const staRel = (f) => { let d = Number(f.sta.slice(0, 2)) * 60 + Number(f.sta.slice(3)) - uaeNowMin(); if (d > 720) d -= 1440; if (d < -720) d += 1440; return d; };
async function pollAdsb(force = false) {
  if (!ADSB_ENABLED || adsbBusy) return;
  // flights still to land, STA from 4 h ago to 10 h ahead
  const targets = db.flights.filter((f) => !isDone(f) && (force || (staRel(f) > -240 && staRel(f) < 600)));
  if (!targets.length) return;
  adsbBusy = true;
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  const errors = [];
  let csBudget = Number(process.env.ADSB_CALLSIGN_MAX || 20); // single callsign lookups per cycle (~1 s each)
  let nearSource = null, seen = 0;
  try {
    // 1) everything within 250 nm of SHJ, one request
    let near = new Map();
    try { const r = await adsb.lookupNearShj(get); near = r.byCs; nearSource = r.source; errors.push(...r.errors); }
    catch (e) { errors.push(`near SHJ: ${e.message}`); }

    // flights are tracked by FLIGHT NUMBER (ICAO callsign), not by registration
    const noCs = [];
    for (const f of targets) {
      const cs = adsb.icaoCallsign(f.flight);
      if (!cs) { noCs.push(f); continue; }
      let ac = near.get(cs), source = nearSource;
      // 2) not near SHJ: look the callsign up directly (farther away, or on ground at origin)
      if (!ac && csBudget > 0 && (force || staRel(f) < 480)) {
        csBudget--;
        try { const hit = await adsb.lookupCallsign(get, cs); if (hit?.ac) { ac = hit.ac; source = hit.source; } }
        catch (e) { errors.push(`callsign ${cs}: ${e.message}`); }
      }
      applyRadar(f, ac, source, cs, nowMs);
      if (ac) seen++;
    }
    // 3) fallback for airlines without a known ICAO prefix: by registration
    if (noCs.some((f) => f.reg)) {
      try {
        const { byReg, source } = await adsb.lookup(get, noCs.map((f) => f.reg).filter(Boolean));
        for (const f of noCs) { const ac = byReg.get(adsb.normReg(f.reg)); applyRadar(f, ac, source + ' (by reg)', null, nowMs); if (ac) seen++; }
      } catch (e) { errors.push(`registration fallback: ${e.message}`); }
    }
    db.lastAdsb = { at, ok: true, source: nearSource || 'callsign lookups', checked: targets.length, seen, warnings: errors };
    console.log(`radar ok: ${seen}/${targets.length} flights seen${errors.length ? ' · ' + errors.join(' | ') : ''}`);
  } catch (e) {
    db.lastAdsb = { at, ok: false, error: String(e.message || e) };
    console.error('radar failed:', e.message);
  } finally { adsbBusy = false; save(); }
}

// Store what the radar says about a flight; record which aircraft is actually operating it.
function applyRadar(f, ac, source, cs, nowMs) {
  const prev = f.adsb;
  const at = new Date(nowMs).toISOString();
  if (!ac) { f.adsb = { at, state: 'not_seen', source, callsign: cs || '', wasAirborneOurs: !!prev?.wasAirborneOurs }; return; }
  const a = adsb.assess(ac, f.flight, nowMs);
  a.source = source;
  a.reg = ac.r || '';
  const wasAirborneOurs = prev?.state === 'airborne' || prev?.wasAirborneOurs;
  a.wasAirborneOurs = !!(wasAirborneOurs || a.state === 'airborne');
  if (a.state === 'on_ground_shj' && (wasAirborneOurs || (staRel(f) > -180 && staRel(f) < 90))) {
    a.landed = true;
    a.landedAt = at;
    a.ata = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(nowMs));
  }
  f.adsb = a;
  // Verified operating aircraft: the flight's own callsign was seen on this registration
  if (cs && ac.r && ['airborne', 'on_ground_shj', 'on_ground_elsewhere'].includes(a.state)) {
    f.regRadar = { reg: String(ac.r).toUpperCase(), same: adsb.normReg(ac.r) === adsb.normReg(f.reg), callsign: cs, source, at };
  }
}
setInterval(() => pollAdsb(), ADSB_MINUTES * 60e3);

// ---------- airline watch (Airblue arrivals + departures), always on ----------
let watchBusy = false;
async function runWatch() {
  if (watchBusy) return;
  watchBusy = true;
  try { db.watch = db.watch || {}; await watch.run(db.watch); }
  catch (e) { console.error('watch failed:', e.message); }
  finally { watchBusy = false; save(); }
}
setInterval(runWatch, POLL_MINUTES * 60e3);
setTimeout(runWatch, 15000);
setTimeout(() => pollAdsb(), 8000);
setTimeout(() => poll(), 3000);

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (a.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
  const given = Buffer.from(String(req.body?.pin || ''));
  const real = Buffer.from(PIN);
  if (given.length === real.length && crypto.timingSafeEqual(given, real)) {
    attempts.delete(ip);
    const secure = req.secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `sess=${makeToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}${secure}`);
    return res.json({ ok: true });
  }
  a.n += 1;
  if (a.n >= 5) { a.n = 0; a.until = Date.now() + 5 * 60e3; }
  attempts.set(ip, a);
  res.status(401).json({ error: 'Wrong PIN' });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'sess=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api', (req, res, next) => (validToken(getCookie(req, 'sess')) ? next() : res.status(401).json({ error: 'auth' })));

const state = () => ({ watch: watch.view(db.watch || {}), flights: db.flights, lastPoll: db.lastPoll, lastAdsb: db.lastAdsb, adsbMinutes: ADSB_ENABLED ? ADSB_MINUTES : 0, pollMinutes: POLL_MINUTES, source: SOURCE_URL, polling });

app.get('/api/state', (req, res) => res.json(state()));

app.post('/api/parse', (req, res) => res.json(parseLines(req.body?.text)));

app.post('/api/flights', async (req, res) => {
  const { flights, errors } = parseLines(req.body?.text);
  let added = 0, updated = 0;
  for (const f of flights) {
    const ex = db.flights.find((x) => x.flight === f.flight);
    if (ex) {
      const changed = ex.sta !== f.sta;
      Object.assign(ex, f);
      if (changed && isDone(ex)) { ex.live = null; ex.adsb = null; ex.regRadar = null; } // re-track if STA was revised
      updated++;
    } else {
      db.flights.push({ id: crypto.randomUUID(), ...f, addedAt: new Date().toISOString(), live: null });
      added++;
    }
  }
  save();
  if (flights.length) { poll(true); setTimeout(() => pollAdsb(), 4000); }
  res.json({ added, updated, errors, ...state() });
});

app.delete('/api/flights/:id', (req, res) => {
  db.flights = db.flights.filter((f) => f.id !== req.params.id);
  save();
  res.json(state());
});

app.post('/api/clear', (req, res) => {
  const mode = req.body?.mode;
  db.flights = mode === 'arrived' ? db.flights.filter((f) => !isDone(f)) : [];
  save();
  res.json(state());
});

app.get('/api/diagnose', async (req, res) => {
  try { res.json(await diagnose()); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

app.post('/api/refresh', async (req, res) => {
  if (Date.now() - lastManual < 30e3) return res.status(429).json({ error: 'Please wait 30 seconds between manual refreshes.' });
  lastManual = Date.now();
  await Promise.all([poll(true), pollAdsb(), runWatch()]);
  res.json(state());
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`SHJ arrivals dashboard on :${PORT}, polling every ${POLL_MINUTES} min`));
