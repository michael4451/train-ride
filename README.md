# Train Ride

A phone web app that shows how far along an Israel Railways trip you are: % of the distance and
of the time, km done and left, speed (now / average / top), next stop with countdown, delay
against the timetable, ground elevation profile, a map, a speed-along-the-line chart and the
list of stations passed.

It runs **fully offline**: the track network, stations, elevation and timetable are bundled in
`docs/data/`, and position comes from the phone's GPS, which works without mobile data.
Open it once with signal, add it to the home screen, and it works in airplane mode.

## Use

1. Open the site on the phone and tap **Share → Add to Home Screen** (iPhone) or
   **⋮ → Install app** (Android).
2. Pick **From** and **To**. Trains from the saved timetable are listed, so tap yours. Otherwise
   type the times, or leave them empty.
3. **Start ride**, allow location. Keep the app in front: phones stop giving GPS to web pages
   when the screen is locked. The app asks the phone to keep the screen on.
4. **Demo** replays the trip at up to 90× speed, so you can see it work at your desk.

When GPS is weak or gone, the position is estimated: last speed for a minute, then the timetable's
pace, with a wait at each stop. Rough fixes (up to ±6 km) keep the estimate inside the area they
cover. Estimated values are marked with `~` and the dot turns orange.

## Connection log

During a ride the app logs, by position on the line: internet response time (every 10 s), download
speed (a 100 KB test once a minute, up to about 7 MB per hour) and GPS accuracy. The chart shows this
ride against earlier ones, and lists stretches with weak or no internet. It only measures while the
app is on screen. The log is kept on the phone only and can be deleted from the first screen.

## Export

**Export JSON** at the top of a ride saves everything recorded so far: stations with actual times,
track points, speed, internet and GPS quality. After **End**, the last ride can still be exported from
the first screen, and **Export all** there saves the connection log of every ride.

## Files

| Path | What |
|---|---|
| `docs/` | The web app (served by GitHub Pages from `/docs`) |
| `docs/data/network.json` | Track graph, stations, elevation grid (built) |
| `docs/data/timetable.json` | Trains from the `rail_trips_*.json` files (built) |
| `tools/build-data.mjs` | Rebuilds `docs/data/` from `rail_network.json`, `train_map.py` stations and `rail_trips_*.json` |
| `tools/serve.mjs` | Local test server: `node tools/serve.mjs` → http://127.0.0.1:8766 |
| `tools/make-icons.mjs` | Draws the app icons |

## Updating the timetable

Scrape more routes with `rail_trips_scraper.js` (instructions inside), save the JSON next to this
README, then:

```
node tools/build-data.mjs
```

Then bump `VERSION` in `docs/sw.js` (needed for every change under `docs/`), commit and push.
Phones download the new version in the background; the ↻ button gets a green dot, and tapping it
applies the update. A running ride is saved first and carries on after the reload.

## Data

Track geometry and stations © OpenStreetMap contributors (ODbL). Elevation: Copernicus DEM
(GLO-90) via the Open-Meteo elevation API. This is ground level, so it does not show tunnels
or bridges. Timetable: rail.co.il, as scraped.
