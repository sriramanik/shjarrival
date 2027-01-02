// Parses pasted flight lines like:
//   G9549	A6-AOC	KHI/SHJ	05:25	03:55	...	02:25
//   G9549	A6-ANS	KHI	2-Jan	4:40        (single station = origin, destination SHJ)
// Only lines that start with a flight number are used; remark/continuation lines are ignored.
// Takes: flight number, registration, route, and the FIRST time after the route as STA.

const FLIGHT_RE = /^([A-Z0-9]{2})\s?0*(\d{1,4}[A-Z]?)$/i;
const REG_RE = /^[A-Z0-9]{1,2}-[A-Z0-9]{2,5}$/i;
const ROUTE_RE = /^([A-Z]{3})[\/-]([A-Z]{3})$/i;      // KHI/SHJ or KHI-SHJ
const STATION_RE = /^[A-Z]{3}$/i;                      // KHI on its own
const MONTHS = new Set(['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']);
const HOME = (process.env.HOME_STATION || 'SHJ').toUpperCase();
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function normFlight(code) {
  const m = String(code).replace(/\s+/g, '').toUpperCase().match(/^([A-Z0-9]{2})0*(\d{1,4}[A-Z]?)$/);
  return m ? m[1] + m[2] : String(code).replace(/\s+/g, '').toUpperCase();
}

function displayFlight(code) {
  const m = normFlight(code).match(/^([A-Z0-9]{2})(.+)$/);
  return m ? `${m[1]} ${m[2].replace(/^(\d+)/, (d) => d.padStart(3, '0'))}` : code;
}

function parseLines(text) {
  const out = [];
  const errors = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let tokens = line.split(/\s+/);
    // allow "G9 549" with a space
    if (tokens.length > 1 && /^[A-Z0-9]{2}$/i.test(tokens[0]) && /^\d{1,4}[A-Z]?$/i.test(tokens[1])) {
      tokens = [tokens[0] + tokens[1], ...tokens.slice(2)];
    }
    if (!FLIGHT_RE.test(tokens[0]) || !/\d/.test(tokens[0].slice(2))) continue; // not a flight line
    const flight = normFlight(tokens[0]);
    let reg = '', route = '', from = '', to = '', sta = '';
    let routeIdx = -1;
    tokens.slice(1).forEach((t, i) => {
      if (!reg && REG_RE.test(t) && !ROUTE_RE.test(t)) reg = t.toUpperCase();
      const r = t.match(ROUTE_RE);
      if (r && routeIdx < 0) { from = r[1].toUpperCase(); to = r[2].toUpperCase(); route = `${from}/${to}`; routeIdx = i + 1; }
    });
    // no "KHI/SHJ": take the first 3-letter station before the time as the origin, destination SHJ
    if (routeIdx < 0) {
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i].toUpperCase();
        if (TIME_RE.test(t)) break;
        if (STATION_RE.test(t) && !MONTHS.has(t) && t !== HOME) {
          from = t; to = HOME; route = `${from}/${to}`; routeIdx = i; break;
        }
      }
    }
    const startIdx = routeIdx >= 0 ? routeIdx + 1 : 1;
    for (let i = startIdx; i < tokens.length; i++) {
      const m = tokens[i].match(TIME_RE);
      if (m) { sta = m[1].padStart(2, '0') + ':' + m[2]; break; }
    }
    if (!sta) { errors.push(`${tokens[0]}: no STA time found`); continue; }
    out.push({ flight, display: displayFlight(flight), reg, route, from, to, sta });
  }
  return { flights: out, errors };
}

module.exports = { parseLines, normFlight, displayFlight };
