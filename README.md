# SHJ Arrivals Dashboard

Paste flight lines from your sheet and track them live against the **Today** tab of the
[Sharjah Airport arrivals page](https://www.sharjahairport.ae/en/traveller/flight-information/passenger-arrivals/).

- PIN login (one shared PIN)
- Paste many lines at once: `G9549  A6-AOC  KHI/SHJ  05:25 ...`. The flight, registration, route and the first time after the route (your STA) are read; everything else is ignored
- Checks the airport site every 5 minutes, and stops checking a flight once it has **Arrived** (or is cancelled/diverted)
- Status: **Scheduled** (no estimate yet) / **Estimated** / **Arrived**, with a countdown and the difference from your STA
- The flight list is saved on the server, so every device sees the same board

## Environment variables

| Variable | Required | Default | Notes |
|---|---|---|---|
| `DASHBOARD_PIN` | yes | – | 4–8 digits |
| `SESSION_SECRET` | recommended | derived from PIN | any long random string |
| `POLL_MINUTES` | no | `5` | how often the airport site is checked |
| `SESSION_DAYS` | no | `30` | how long a login lasts |
| `ADSB_MINUTES` | no | `3` | how often live ADS-B positions are checked |
| `ADSB` | no | on | set to `0` to turn ADS-B tracking off |
| `MATCH_WINDOW_MIN` | no | `360` | max difference (minutes) between your STA and the airport's time to count as the same flight |
| `ALLOW_INSECURE_TLS` | no | on | set to `0` to never skip the certificate check |
| `PORT` | no | `3000` | |

## Run locally

```bash
npm install
DASHBOARD_PIN=1234 npm start   # http://localhost:3000
```

## 1. Push to GitHub

```bash
cd shj-arrivals
git init && git add . && git commit -m "SHJ arrivals dashboard"
git branch -M main
git remote add origin https://github.com/<you>/shj-arrivals.git   # create the empty repo on GitHub first (private is fine)
git push -u origin main
```

## 2. DuckDNS

1. Sign in at duckdns.org and create a subdomain, e.g. `myflights` → `myflights.duckdns.org`.
2. Set its IP to your VPS's public IP and click **update ip**.
3. Check: `ping myflights.duckdns.org` should show your VPS IP.

## 3. Deploy in Coolify

1. **Projects → + New → Resource → Private Repository (GitHub App)** (or *Public Repository* if the repo is public), then pick the repo and the `main` branch.
2. **Build Pack:** `Dockerfile`.
3. **Ports Exposes:** `3000`.
4. **Domains:** `https://myflights.duckdns.org`. Coolify gets a Let's Encrypt certificate automatically (ports 80/443 must be open on the VPS).
5. **Environment Variables:** add `DASHBOARD_PIN` and `SESSION_SECRET`.
6. **Persistent Storage → + Add → Volume:** destination path `/app/data` (keeps your flight list across redeploys).
7. **Deploy**, then open the domain and enter your PIN.

Turn on *Auto Deploy* in Coolify if you want a redeploy on every push.

## Live ETA from radar (free ADS-B, no key)

The radar tracks each flight by its **flight number**, not the registration (registrations change):
G9 817 is looked up as its ICAO callsign **ABY817**.

1. One request fetches every aircraft within 250 nm of SHJ (airplanes.live, then adsb.fi / adsb.lol as fallbacks).
2. Flights not in that set are looked up by callsign one by one (up to `ADSB_CALLSIGN_MAX`, default 20, per cycle).
3. Only airlines without a known ICAO prefix fall back to the registration.

Every `ADSB_MINUTES` (default 3), for flights with an STA between 4 h ago and 10 h ahead.

- **Live ETA**: airborne on this flight number and heading to SHJ; ETA = distance ÷ ground speed + 7 min approach.
- **Landed**: seen on the ground at SHJ after being airborne on this flight (or around the STA).
- **Registration check**: when the radar sees the flight's callsign, it records the aircraft operating it.
  Same as the sheet → `A6-ARF ✓`. Different → `A6-ARF / A6-ARX ✓` (old struck through, new in orange) plus a note.
  A registration is only shown as changed once the flight itself has been seen on that aircraft.

Each flight shows both sources side by side: **🏢 SHJ Airport arrivals page** (linked) and **📡 Radar**, each with its
own time and difference from STA; the one marked *USED ABOVE* drives the main ETA (the airport page wins when it has a
fresh time).

## Airblue tab (arrivals + departures)

A second tab lists every **Airblue (PA)** arrival into and departure out of SHJ for **today and tomorrow** (UAE dates),
read from the SHJ Airport arrivals and departures pages: date, flight, from/to, STA/STD, ETA/ETD, ATA/ATD, status and
the difference from schedule. Times past midnight are marked +1.

- Runs on the server every `POLL_MINUTES` (5), whether or not anyone has the dashboard open.
- If the airport site doesn't load, the last data is kept (with "showing data from …") and it tries again next run.
- At UAE midnight yesterday's flights are deleted and the site's new Tomorrow tab (the day after) is collected.
- `WATCH_PREFIXES` (default `PA`) and `WATCH_NAME` (default `Airblue`) choose the airline; `DEPARTURES_URL` overrides the page.

## Notes

- The page is read on the server. If Sharjah Airport changes its page layout, the top bar shows "Last check failed" or "Today tab not found". The scraping code is in `lib/scraper.js`.
- Times are UAE local time. Flights are compared using the airport's **Today** tab, so a flight landing after midnight moves to the next day's list. Use **Clear arrived** / **Clear all** to start a new day.
