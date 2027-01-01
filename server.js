const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseLines } = require('./lib/parse');
const { fetchArrivals, matchFlight, diagnose, SOURCE_URL } = require('./lib/scraper');

const PORT = Number(process.env.PORT || 3000);
const PIN = String(process.env.DASHBOARD_PIN || '');
const POLL_MINUTES = Math.max(1, Number(process.env.POLL_MINUTES || 5));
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
let db = { flights: [], lastPoll: null };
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
const isDone = (f) => f.live && ['arrived', 'cancelled', 'diverted'].includes(f.live.status);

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

const state = () => ({ flights: db.flights, lastPoll: db.lastPoll, pollMinutes: POLL_MINUTES, source: SOURCE_URL, polling });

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
      if (changed && isDone(ex)) ex.live = null; // re-track if STA was revised
      updated++;
    } else {
      db.flights.push({ id: crypto.randomUUID(), ...f, addedAt: new Date().toISOString(), live: null });
      added++;
    }
  }
  save();
  if (flights.length) poll(true);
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
  await poll(true);
  res.json(state());
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`SHJ arrivals dashboard on :${PORT}, polling every ${POLL_MINUTES} min`));
