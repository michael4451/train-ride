/*
 * Israel Railways (rail.co.il) – download all trips from a route-search results page.
 *
 * HOW TO USE
 *   1. Open the search results page on rail.co.il (the page that lists the train cards).
 *   2. Press F12 → Console, paste this whole script, press Enter.
 *   3. It clicks each train card one by one, reads the route panel (all stops,
 *      times, platforms, train numbers) and at the end downloads:
 *        - rail_trips_<from>_<to>_<date>.json  (full nested data)
 *        - rail_trips_<from>_<to>_<date>.csv   (one row per stop, opens in Excel)
 *
 * Options are at the top of the script.
 */
(async () => {
  // ---------------- options ----------------
  const EXPAND_ALL_STOPS = true;   // also open the "earlier stations" / "later stations" arrows
  const WAIT_TIMEOUT_MS  = 8000;   // max wait for the route panel to switch to the clicked train
  const DELAY_BETWEEN_MS = 400;    // pause between trains (be gentle with the site)
  const DOWNLOAD_JSON    = true;
  const DOWNLOAD_CSV     = true;
  // -----------------------------------------

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const txt = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
  const TIME_RE = /\b\d{1,2}:\d{2}\b/;
  // text with a space between every text node (textContent glues "616" and "05:02" together)
  const spacedText = el => {
    if (!el) return '';
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const parts = []; while (w.nextNode()) parts.push(w.currentNode.nodeValue);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };

  // ---------- train card (summary) ----------
  function parseCard(wrapper) {
    const card = wrapper.querySelector('.train_card') || wrapper;
    const label = card.getAttribute('aria-label') || '';
    const leaves = [...card.querySelectorAll('div')].filter(d => d.children.length === 0);

    const times = leaves.map(txt).filter(t => /^\d{1,2}:\d{2}$/.test(t));
    const platforms = leaves.map(txt).filter(t => t.startsWith('רציף'));
    const cardText = spacedText(card);
    const headerText = spacedText(card.firstElementChild?.firstElementChild);

    const route = label.match(/מתחנת\s+(.+?)\s+לתחנת\s+(.+?)\s+(?:מרציף|בשעה)/);
    const transfers = label.match(/מספר החלפות:\s*(\d+)/);
    const duration = cardText.match(/(?:^|\s)(\d+:\d{2})\s*ש'/);
    const loadImg = card.querySelector('img.loads');
    const load = loadImg?.getAttribute('src')?.match(/\/(\w+?)_load/)?.[1] || '';

    return {
      trainNumber: wrapper.id?.replace('trainNumber_', '') || '',
      trainNumbersShown: (headerText.match(/[\d][\d\s,]*/)?.[0] || '').trim(),
      from: route?.[1] || '',
      to: route?.[2] || '',
      departure: times[0] || '',
      arrival: times[times.length - 1] || '',
      departurePlatform: platforms[0] || '',
      arrivalPlatform: platforms[platforms.length - 1] || '',
      duration: duration?.[1] || '',
      transfers: transfers ? Number(transfers[1]) : null,
      transfersText: leaves.map(txt).find(t => t.includes('החלפ')) || '',
      accessible: label.includes('נגישה'),
      load,                       // light / medium / heavy (from the icon name)
      ariaLabel: label,
    };
  }

  // ---------- route panel (stops) ----------
  const panel = () => document.querySelector('#routeDetailsContainer');
  const routeSection = () => panel()?.querySelector('section.route-details');

  function routeRows() {
    const sec = routeSection();
    if (!sec) return [];
    return [...sec.querySelectorAll('.route-time')]
      .map(t => t.parentElement)
      .filter(r => r.querySelector('.route-station'));
  }

  function firstTrainInPanel() {
    const aside = routeSection()?.querySelector('aside.route-station-name');
    return spacedText(aside).match(/\d+/)?.[0] || '';
  }

  function parseRoute() {
    const rows = routeRows();
    const stops = [];
    let currentTrain = '', currentTowards = '';
    // rows that have an <aside> are boarding / alighting points of the trip
    const boundaryIdx = rows.map((r, i) => (r.querySelector('aside') ? i : -1)).filter(i => i >= 0);
    const tripStart = boundaryIdx.length ? boundaryIdx[0] : 0;
    const tripEnd = boundaryIdx.length ? boundaryIdx[boundaryIdx.length - 1] : rows.length - 1;

    rows.forEach((row, i) => {
      const timeRaw = txt(row.querySelector('.route-time'));
      const nameBox = [...row.querySelectorAll('.route-station-name')].find(e => e.tagName !== 'ASIDE');
      const spans = nameBox ? [...nameBox.querySelectorAll('span')].map(txt) : [];
      const aside = row.querySelector('aside.route-station-name');
      const asideText = spacedText(aside);
      const isBoarding = !!asideText;
      if (isBoarding) {
        currentTrain = asideText.match(/\d+/)?.[0] || '';
        currentTowards = asideText.replace(/^\D*\d+\s*/, '');   // e.g. "להרצליה"
      }
      const loadSrc = aside?.querySelector('img[src*="_load"]')?.getAttribute('src') || '';
      stops.push({
        order: i + 1,
        time: timeRaw.match(TIME_RE)?.[0] || '',
        timeRaw,                                      // keeps delay info if the site shows any
        station: spans[0] || '',
        platform: spans[1] || '',
        train: currentTrain,
        towards: currentTowards,
        load: loadSrc.match(/\/(\w+?)_load/)?.[1] || '',
        role: i === tripStart ? 'board'
            : i === tripEnd ? 'alight'
            : isBoarding ? 'transfer'
            : (i > tripStart && i < tripEnd) ? 'on-trip' : 'outside-trip',
      });
    });

    const header = panel()?.querySelector('.header-print');
    return {
      panelHeader: header ? [...header.children].map(txt).join(' | ') : '',
      stops,
    };
  }

  async function waitForPanel(expectedTrain, previousHtml) {
    const start = Date.now();
    let lastHtml = '', stable = 0;
    while (Date.now() - start < WAIT_TIMEOUT_MS) {
      const html = routeSection()?.innerHTML || '';
      const ok = html && (firstTrainInPanel() === expectedTrain || (html !== previousHtml && !expectedTrain));
      if (ok && html === lastHtml) { if (++stable >= 2) return true; } else stable = 0;
      lastHtml = html;
      await sleep(150);
    }
    return false;
  }

  async function expandStops() {
    for (const kind of ['route_details_arrow_up', 'route_details_arrow_down']) {
      const btn = panel()?.querySelector(`img[src*="${kind}"]`);
      if (!btn) continue;
      const before = routeRows().length;
      btn.click();
      await sleep(600);
      // the arrow is a toggle – if the list got shorter we collapsed it, so click again
      if (routeRows().length < before) { btn.click(); await sleep(600); }
    }
  }

  // ---------- main loop ----------
  const wrappers = [...document.querySelectorAll('div.train-card[id^="trainNumber_"]')];
  if (!wrappers.length) { console.error('No train cards found on this page.'); return; }
  console.log(`Found ${wrappers.length} trains. Collecting route details…`);

  const trips = [];
  for (const [n, w] of wrappers.entries()) {
    const summary = parseCard(w);
    const prev = routeSection()?.innerHTML || '';
    const card = w.querySelector('.train_card') || w;
    card.scrollIntoView({ block: 'center' });
    card.click();
    let ok = await waitForPanel(summary.trainNumber, prev);
    if (!ok) {                                      // fallback: click "הצגת מסלול"
      const show = [...w.querySelectorAll('span')].find(s => txt(s) === 'הצגת מסלול');
      show?.click();
      ok = await waitForPanel(summary.trainNumber, prev);
    }
    if (ok && EXPAND_ALL_STOPS) await expandStops();
    const route = ok ? parseRoute() : { panelHeader: '', stops: [] };
    if (!ok) console.warn(`Train ${summary.trainNumber}: route panel did not update, stops skipped.`);
    trips.push({ ...summary, ...route });
    console.log(`${n + 1}/${wrappers.length}  train ${summary.trainNumber}  ${summary.departure}→${summary.arrival}  (${route.stops.length} stops)`);
    await sleep(DELAY_BETWEEN_MS);
  }

  // ---------- output ----------
  const params = new URLSearchParams(location.search);
  const meta = {
    url: location.href,
    fromStationId: params.get('fromStation'),
    toStationId: params.get('toStation'),
    date: params.get('date'),
    scrapedAt: new Date().toISOString(),
    count: trips.length,
  };
  const base = `rail_trips_${meta.fromStationId || ''}_${meta.toStationId || ''}_${meta.date || ''}`;

  function download(name, content, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  if (DOWNLOAD_JSON) {
    download(`${base}.json`, JSON.stringify({ meta, trips }, null, 2), 'application/json');
  }

  if (DOWNLOAD_CSV) {
    const cols = ['date', 'tripTrainNumber', 'from', 'to', 'departure', 'arrival', 'duration',
      'transfers', 'accessible', 'tripLoad', 'stopOrder', 'stopRole', 'stopTime', 'stopTimeRaw',
      'station', 'platform', 'stopTrain', 'towards', 'stopLoad'];
    const esc = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [cols.join(',')];
    for (const t of trips) {
      const base = [meta.date, t.trainNumber, t.from, t.to, t.departure, t.arrival, t.duration,
        t.transfers, t.accessible, t.load];
      const stops = t.stops.length ? t.stops : [{}];
      for (const s of stops) {
        lines.push([...base, s.order, s.role, s.time, s.timeRaw, s.station, s.platform,
          s.train, s.towards, s.load].map(esc).join(','));
      }
    }
    // BOM so Excel shows Hebrew correctly
    download(`${base}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
  }

  window.railTrips = { meta, trips };   // also available in the console
  console.log('Done. Data is also in window.railTrips', window.railTrips);
})();
