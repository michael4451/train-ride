/* JSON export: the running ride at any moment, the last finished ride, or the whole connection log. */
'use strict';

const LS_DONE = 'trainride.lastride.v1';

/** ISO time with the phone's own UTC offset, e.g. 2026-12-21T07:42:10+02:00 */
function isoLocal(ms) {
  if (ms == null) return null;
  const off = -new Date(ms).getTimezoneOffset(), p = n => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return new Date(ms + off * 60000).toISOString().slice(0, 19) + (off < 0 ? '-' : '+') + p(off / 60) + ':' + p(off % 60);
}
const connRow = (t, la, lo, ms, mbps, acc, est) => ({
  time: t ? isoLocal(t) : null, lat: la ?? null, lon: lo ?? null, positionEstimated: !!est,
  internet: ms >= 0, responseMs: ms >= 0 ? ms : null, downloadMbps: mbps, gpsFix: acc == null ? null : acc >= 0, gpsAccuracyM: acc >= 0 ? acc : null });
const NOTES = {
  internet: 'false = no answer within 8 s',
  downloadMbps: 'tested about once a minute; null = not tested then, 0 = test failed',
  gpsFix: 'null = location access was off',
  positionEstimated: 'true = GPS was weak or missing, so the position is an estimate',
};

function rideExport(ride, route, ended) {
  const st = id => { const s = NET.byId.get(id); return { name: s.en, nameHe: s.he }; };
  const conn = ride.conn || [], bins = connBins(conn, route.total), now = ride.demo ? clock.now() : Date.now();
  return {
    app: 'Train Ride', format: 1, type: 'ride', exportedAt: isoLocal(Date.now()), demo: !!ride.demo,
    ride: {
      from: st(ride.sel.from), to: st(ride.sel.to), train: ride.trainNo ?? null,
      scheduledDeparture: isoLocal(ride.depMs), scheduledArrival: isoLocal(ride.arrMs),
      trackingStarted: isoLocal(ride.demo ? ride.dayBase + (ride.sel.dep ?? 0) * 60000 : ride.startedAt), trackingEnded: ended ? isoLocal(ended === true ? now : ended) : null,
      routeKm: +route.total.toFixed(2), kmReached: ride.km == null ? null : +ride.km.toFixed(2), positionEstimated: !!ride.estimated,
      topSpeedKmh: ride.maxSpeed ? Math.round(ride.maxSpeed) : null, climbM: Math.round(ride.climb), descentM: Math.round(ride.descent),
    },
    connectionSummary: {
      checks: conn.length, internetPercent: conn.length ? Math.round(conn.filter(p => p.ms >= 0).length / conn.length * 100) : null,
      weakStretches: connZones(bins).map(z => ({ fromKm: z.from, toKm: +Math.min(z.to, route.total).toFixed(2), state: z.state === 'none' ? 'no internet' : 'weak' })),
    },
    stations: route.stations.map(s => {
      const p = ride.passed[s.sid], known = p && !p.unknown, sched = s.sched == null ? null : ride.dayBase + s.sched * 60000;
      return { name: s.en, nameHe: s.he, km: +s.km.toFixed(2), stop: s.stop, scheduled: isoLocal(sched), passed: !!p,
        passedAt: known ? isoLocal(p.at) : null, passedAtEstimated: known ? !!p.est : null,
        delayMin: known && !p.est && sched != null ? Math.round((p.at - sched) / 60000) : null };
    }),
    connection: conn.map(p => ({ km: +p.km.toFixed(3), ...connRow(p.t, p.la, p.lo, p.ms, p.mbps, p.acc, p.est) })),
    track: ride.track.map(([km, t, v, acc]) => ({ time: isoLocal(t), km, speedKmh: v ?? null, gpsAccuracyM: acc ?? null })),
    notes: NOTES,
  };
}
const slug = s => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
const rideFile = d => `train-ride_${slug(d.ride.from.name)}_${slug(d.ride.to.name)}_${(d.ride.trackingStarted || d.exportedAt).slice(0, 16).replace(/[:T]/g, '-')}${d.demo ? '_demo' : ''}.json`;

/** the phone's share sheet when it takes files (Save to Files, WhatsApp, mail…), otherwise a download */
async function sendJson(data, name) {
  const text = JSON.stringify(data, null, 1), file = new File([text], name, { type: 'application/json' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  toast('Saved ' + name);
}

function exportCurrent() { if (RIDE) { const d = rideExport(RIDE, ROUTE, false); return sendJson(d, rideFile(d)); } }
function exportLast() { const d = lastRide(); if (d) return sendJson({ ...d, exportedAt: isoLocal(Date.now()) }, rideFile(d)); }
function exportLog() {
  return sendJson({ app: 'Train Ride', format: 1, type: 'connection-log', exportedAt: isoLocal(Date.now()),
    connection: connHistory().map(s => connRow(...s)), notes: NOTES }, `train-ride_connection-log_${isoLocal(Date.now()).slice(0, 10)}.json`);
}

function lastRide() { try { return JSON.parse(localStorage.getItem(LS_DONE)); } catch { return null; } }
/** keeps the finished ride so it can still be exported from the first screen */
function keepLastRide(ride, route, ended) {
  if (ride.demo || !route || (!ride.conn?.length && !ride.track?.length)) return;
  try { localStorage.setItem(LS_DONE, JSON.stringify(rideExport(ride, route, ended))); } catch { /* storage full */ }
  renderLastRide();
}
function renderLastRide() {
  const d = lastRide();
  $('lastSection').hidden = !d;
  if (d) $('lastInfo').innerHTML = `<b>${esc(d.ride.from.name)} → ${esc(d.ride.to.name)}</b><br>${d.ride.trackingStarted.slice(0, 16).replace('T', ' ')} · ${d.ride.kmReached ?? 0} of ${d.ride.routeKm} km${d.connectionSummary.checks ? ` · internet ${d.connectionSummary.internetPercent}% of the time` : ''}`;
}
function initExport() {
  $('exportNow').onclick = exportCurrent; $('exportLast').onclick = exportLast; $('exportLog').onclick = exportLog;
  $('forgetLast').onclick = () => { if (confirm('Delete the data of the last ride from this phone?')) { localStorage.removeItem(LS_DONE); renderLastRide(); } };
  renderLastRide();
}
