// Live aircraft position by registration from free community ADS-B networks,
// turned into a simple ETA to Sharjah (OMSJ).
//
// Sources (no key, non-commercial use, ~1 request/second):
//   airplanes.live  https://api.airplanes.live/v2/reg/A6-ATD,A6-AOC   (batch)
//   adsb.fi         https://opendata.adsb.fi/api/v2/registration/A6-ATD
//   adsb.lol        https://api.adsb.lol/v2/reg/A6-ATD

const SHJ = { lat: 25.3286, lon: 55.5172 };
// IATA -> ICAO callsign prefix (flight G9 817 is transmitted as ABY817)
const AIRLINE_ICAO = {
  G9: 'ABY', '3L': 'ADY', E5: 'RBG', '3O': 'MAC', '5W': 'AWW', '9P': 'FJL', '6E': 'IGO', IX: 'AXB', QR: 'QTR',
  PC: 'PGT', SM: 'MSC', MS: 'MSR', ET: 'ETH', BS: 'UBG', PA: 'ABQ', PK: 'PIA', OV: 'OMS', RB: 'SYR', NP: 'NIA',
  FZ: 'FDB', EK: 'UAE', EY: 'ETD', WY: 'OMA', SV: 'SVA', XY: 'KNE', J9: 'JZR', KU: 'KAC', GF: 'GFA', '6S': 'KAT',
};

const SOURCES = [
  { name: 'airplanes.live', batch: true, url: (regs) => `${process.env.ADSB_AIRPLANES_URL || 'https://api.airplanes.live/v2/reg/'}${regs.join(',')}` },
  { name: 'adsb.fi', batch: false, url: (regs) => `https://opendata.adsb.fi/api/v2/registration/${regs[0]}` },
  { name: 'adsb.lol', batch: false, url: (regs) => `https://api.adsb.lol/v2/reg/${regs[0]}` },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rad = (d) => (d * Math.PI) / 180;
function distNm(a, b) {
  const R = 3440.065;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const normReg = (r) => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function uaeHHMM(date) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
}

// Does the callsign (e.g. "ABY817 ") belong to our flight (G9817)?
function callsignMatches(callsign, flight) {
  const cs = String(callsign || '').trim().toUpperCase();
  if (!cs) return null; // unknown
  const m = flight.match(/^([A-Z0-9]{2})(\d+)([A-Z]?)$/);
  if (!m) return null;
  const num = String(Number(m[2]));
  const prefixes = [m[1], AIRLINE_ICAO[m[1]]].filter(Boolean);
  return prefixes.some((p) => {
    const rest = cs.startsWith(p) ? cs.slice(p.length) : null;
    return rest != null && String(Number(rest.replace(/[A-Z]+$/, ''))) === num;
  });
}

// Turn one ADS-B aircraft record into our view of the flight.
function assess(ac, flight, nowMs) {
  const out = {
    at: new Date(nowMs).toISOString(),
    hex: ac.hex, callsign: String(ac.flight || '').trim(), type: ac.t || '',
    seenPosSec: ac.seen_pos != null ? Math.round(ac.seen_pos) : ac.seen != null ? Math.round(ac.seen) : null,
  };
  out.matchesFlight = callsignMatches(out.callsign, flight);
  if (ac.lat == null || ac.lon == null) { out.state = 'no_position'; return out; }
  const pos = { lat: ac.lat, lon: ac.lon };
  const onGround = ac.alt_baro === 'ground' || (typeof ac.gs === 'number' && ac.gs < 45 && (ac.alt_baro == null || ac.alt_baro < 1500));
  out.lat = +ac.lat.toFixed(3); out.lon = +ac.lon.toFixed(3);
  out.alt = typeof ac.alt_baro === 'number' ? ac.alt_baro : 0;
  out.gs = typeof ac.gs === 'number' ? Math.round(ac.gs) : null;
  out.distNm = Math.round(distNm(pos, SHJ));
  out.stale = out.seenPosSec != null && out.seenPosSec > 180;
  out.onGround = onGround;

  if (onGround) {
    out.state = out.distNm <= 5 ? 'on_ground_shj' : 'on_ground_elsewhere';
    return out;
  }
  // heading towards SHJ?
  const toShj = bearing(pos, SHJ);
  out.headingToShj = typeof ac.track === 'number' ? angDiff(ac.track, toShj) <= 75 || out.distNm < 40 : null;
  if (out.matchesFlight === false) { out.state = 'other_flight'; return out; }
  if (out.headingToShj === false && out.distNm > 40) { out.state = 'not_heading_shj'; return out; }

  // ETA: distance / ground speed, plus time for descent & approach
  const gs = Math.max(out.gs || 0, out.distNm > 60 ? 300 : 180);
  let mins = (out.distNm / gs) * 60 + (out.distNm > 40 ? 7 : 3);
  if (out.stale) mins -= out.seenPosSec / 60; // position is old: it has flown on since
  mins = Math.max(1, Math.round(mins));
  const eta = new Date(nowMs + mins * 60e3);
  out.state = 'airborne';
  out.etaIso = eta.toISOString();
  out.eta = uaeHHMM(eta);
  out.minsToGo = mins;
  return out;
}

async function fetchJson(get, url) {
  const r = await get(url);
  if (r.status === 429) throw new Error('rate limited (429)');
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  return JSON.parse(r.body);
}
const acList = (j) => j.ac || j.aircraft || [];

// regs: array of registrations. Returns { byReg: Map<normReg, acRecord>, source, errors }
async function lookup(get, regs) {
  const want = [...new Set(regs.map(normReg).filter(Boolean))];
  const original = new Map(regs.filter(Boolean).map((r) => [normReg(r), r.toUpperCase()]));
  const byReg = new Map();
  const errors = [];
  if (!want.length) return { byReg, source: null, errors };

  // 1) airplanes.live, in batches of 25
  const src = SOURCES[0];
  let ok = true;
  for (let i = 0; i < want.length; i += 25) {
    const chunk = want.slice(i, i + 25).map((r) => original.get(r));
    try {
      for (const ac of acList(await fetchJson(get, src.url(chunk)))) byReg.set(normReg(ac.r), ac);
    } catch (e) { ok = false; errors.push(`${src.name}: ${e.message}`); break; }
    await sleep(1100);
  }
  if (ok) return { byReg, source: src.name, errors };

  // 2) fallbacks, one registration per request, 1.1 s apart
  for (const fb of SOURCES.slice(1)) {
    let worked = false;
    for (const r of want) {
      if (byReg.has(r)) continue;
      try {
        for (const ac of acList(await fetchJson(get, fb.url([original.get(r)])))) byReg.set(normReg(ac.r || r), ac);
        worked = true;
      } catch (e) { errors.push(`${fb.name}: ${e.message}`); if (!worked) break; }
      await sleep(1100);
    }
    if (worked) return { byReg, source: fb.name, errors };
  }
  throw new Error(errors.join('; ') || 'all ADS-B sources failed');
}

// G9817 -> ABY817 (ICAO callsign used on ADS-B)
function icaoCallsign(flight) {
  const m = String(flight).match(/^([A-Z0-9]{2})(\d+)([A-Z]?)$/);
  if (!m || !AIRLINE_ICAO[m[1]]) return null;
  return `${AIRLINE_ICAO[m[1]]}${Number(m[2])}${m[3] || ''}`;
}

const CS_SOURCES = [
  { name: 'airplanes.live', url: (cs) => `${process.env.ADSB_AIRPLANES_CS_URL || 'https://api.airplanes.live/v2/callsign/'}${cs}` },
  { name: 'adsb.fi', url: (cs) => `https://opendata.adsb.fi/api/v2/callsign/${cs}` },
  { name: 'adsb.lol', url: (cs) => `https://api.adsb.lol/v2/callsign/${cs}` },
];
// Find the aircraft currently flying a callsign (catches aircraft swaps). Returns { ac, source } or null.
async function lookupCallsign(get, callsign) {
  let lastErr;
  for (const src of CS_SOURCES) {
    try {
      const list = acList(await fetchJson(get, src.url(callsign)));
      await sleep(1100);
      const ac = list.find((a) => String(a.flight || '').trim().toUpperCase() === callsign); // exact callsign only
      return ac ? { ac, source: src.name } : { ac: null, source: src.name };
    } catch (e) { lastErr = e; await sleep(1100); }
  }
  throw lastErr || new Error('callsign lookup failed');
}

// Every aircraft within 250 nm of SHJ in one request (covers most flights close to landing).
const POINT_SOURCES = [
  { name: 'airplanes.live', url: () => `${process.env.ADSB_AIRPLANES_POINT_URL || 'https://api.airplanes.live/v2/point/'}${SHJ.lat}/${SHJ.lon}/250` },
  { name: 'adsb.fi', url: () => `https://opendata.adsb.fi/api/v2/lat/${SHJ.lat}/lon/${SHJ.lon}/dist/250` },
  { name: 'adsb.lol', url: () => `https://api.adsb.lol/v2/point/${SHJ.lat}/${SHJ.lon}/250` },
];
async function lookupNearShj(get) {
  const errors = [];
  for (const src of POINT_SOURCES) {
    try {
      const list = acList(await fetchJson(get, src.url()));
      await sleep(1100);
      const byCs = new Map();
      for (const ac of list) { const cs = String(ac.flight || '').trim().toUpperCase(); if (cs) byCs.set(cs, ac); }
      return { byCs, source: src.name, errors };
    } catch (e) { errors.push(`${src.name}: ${e.message}`); await sleep(1100); }
  }
  throw new Error(errors.join('; '));
}

module.exports = { lookup, lookupCallsign, lookupNearShj, icaoCallsign, assess, normReg, callsignMatches, distNm, SHJ };
