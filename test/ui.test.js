// Headless Chrome run of dist/index.html with mocked Overpass + map tiles.
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('/opt/npm-tools/node_modules/playwright');
const sharp = require('/opt/npm-tools/node_modules/sharp');
const F = require('./fixture.js');

const OUT = path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const HTML = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');

(async () => {
  const _unused = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#eef2ee' } })
    .composite([{ input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect x="0.5" y="0.5" width="255" height="255" fill="none" stroke="#d5ddd6"/><path d="M0 128H256" stroke="#fff" stroke-width="6"/></svg>'), top: 0, left: 0 }])
    .png().toBuffer();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const results = [];
  for (const vp of [{ name: 'mobile', width: 390, height: 844, mobile: true }, { name: 'desktop', width: 1280, height: 820 }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 2, isMobile: !!vp.mobile, hasTouch: !!vp.mobile });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    let overpassCalls = 0, tileCalls = 0, photonDown = false, aroundBusy = false, slowAround = false;
    const geoCalls = { photon: 0, nominatim: 0 };
    const busyFirst = vp.name === 'desktop';
    await page.route('**/*', async (route) => {
      const u = route.request().url();
      if (u.startsWith('https://pb.test/')) return route.fulfill({ contentType: 'text/html', body: HTML });
      if (u === 'https://tiles.openfreemap.org/planet') {
        return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ tiles: ['https://tiles.openfreemap.org/planet/20261105_001001_pt/{z}/{x}/{y}.pbf'], maxzoom: 14 }) });
      }
      const m = u.match(/planet\/\d+_\d+_pt\/(\d+)\/(\d+)\/(\d+)\.pbf/);
      if (m) {
        tileCalls++;
        const [z, x, y] = m.slice(1).map(Number);
        const body = F.tileResponse(z, x, y, x % 2 === 1); // odd x: raw gzip bytes (app must unzip)
        return route.fulfill({ status: body.length ? 200 : 204, contentType: 'application/x-protobuf', headers: { 'access-control-allow-origin': '*' }, body });
      }
      if (u.startsWith('https://photon.komoot.io/api/')) {
        geoCalls.photon++;
        if (photonDown) return route.fulfill({ status: 503, body: 'down' });
        const q = new URL(u).searchParams.get('q');
        const feats = q.includes('Test Park') ? [
          { geometry: { coordinates: [F.P(250, 275)[1], F.P(250, 275)[0]] }, properties: { name: 'Test Park', city: 'Seattle', state: 'Washington', country: 'United States' } },
          { geometry: { coordinates: [F.P(5000, 5000)[1], F.P(5000, 5000)[0]] }, properties: { name: 'Test Park Annex', city: 'Elsewhere', country: 'United States' } },
        ] : [];
        return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ type: 'FeatureCollection', features: feats }) });
      }
      if (u.startsWith('https://nominatim.openstreetmap.org/search')) {
        geoCalls.nominatim++;
        const [la, lo] = F.P(-200, 80);
        return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify([{ lat: String(la), lon: String(lo), name: 'Diner', display_name: 'Diner, 1 Main St, Seattle, WA' }]) });
      }
      if (u.includes('/api/interpreter')) {
        overpassCalls++;
        const pd = decodeURIComponent((route.request().postData() || '').replace(/^data=/, '').replace(/\+/g, ' '));
        if (aroundBusy && pd.includes('around:')) return route.fulfill({ status: 504, body: 'busy' });
        if (slowAround && pd.includes('around:')) await new Promise((r) => setTimeout(r, 4000));
        if (busyFirst && overpassCalls === 1) return route.fulfill({ status: 429, body: 'rate limited' });
        const body = decodeURIComponent(route.request().postData().replace(/^data=/, '').replace(/\+/g, ' '));
        return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(F.respond(body)) });
      }
      return route.fulfill({ status: 404, body: '' });
    });
    await page.addInitScript(([lat, lon]) => {
      localStorage.setItem('pbdecor.v1', JSON.stringify({ view: { lat, lon, zoom: 16.4 } }));
    }, [F.LAT0 + 0.0005, F.LON0]);
    await page.goto('https://pb.test/');
    await page.waitForFunction(() => window.PBApp && window.PBApp.state.index, null, { timeout: 20000 });
    await page.screenshot({ path: `${OUT}/${vp.name}-1-explore.png` });

    // choose Park via the picker
    await page.click('#pick');
    await page.fill('#pickSearch', 'park');
    await page.click('.pi[data-id="park"]');
    await page.waitForFunction(() => window.PBApp.state.spots.length > 0, null, { timeout: 10000 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/${vp.name}-2-park.png` });
    const spots = await page.evaluate(() => window.PBApp.state.spots.map((s) => ({ level: s.level, safe: Math.round(s.safe), det: s.detector })));

    // "Show" first spot → detector tab
    await page.click('[data-go="0"]');
    await page.waitForTimeout(700);
    await page.click('#tabs button[data-tab="detector"]');
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/${vp.name}-3-detector.png` });
    const badge = await page.textContent('#p-detector .badge').catch(() => null);

    // tap a busy place on the map (near diner/burger)
    const [la, lo] = F.P(-190, 70);
    await page.evaluate(([la, lo]) => window.PBApp.map.setView(la, lo + 0.0006, 17), [la, lo]);
    await page.waitForTimeout(900);
    const xy = await page.evaluate(([la, lo]) => window.PBApp.map.toScreen(la, lo), [la, lo]);
    await page.mouse.click(xy[0], xy[1]);
    await page.waitForTimeout(600);
    const det2 = await page.evaluate(() => window.PBApp.state.probeDet && window.PBApp.state.probeDet.shown);

    // calibrate: log a reading at the tapped place, then test models
    await page.click('#tabs button[data-tab="calibrate"]');
    await page.waitForTimeout(400);
    await page.mouse.click(xy[0], xy[1]);
    await page.waitForTimeout(500);
    // typed coordinates set the reading location too
    await page.fill('#calCoords', `${la.toFixed(7)}, ${lo.toFixed(7)}`);
    await page.click('#calCoordsForm button[type="submit"]');
    await page.waitForTimeout(600);
    const typedOk = await page.evaluate(([la, lo]) => { const c = window.PBApp.state.cal; return c.src === 'typed' && Math.abs(c.lat - la) < 1e-6 && Math.abs(c.lon - lo) < 1e-6; }, [la, lo]);
    if (!typedOk) errors.push('typed calibration coordinates not applied');
    for (const id of det2) await page.click(`#calChips .chip[data-id="${id}"]`);
    await page.click('#calSave');
    await page.click('#calTest');
    await page.waitForSelector('[data-use]', { timeout: 20000 });
    await page.screenshot({ path: `${OUT}/${vp.name}-4-calibrate.png`, fullPage: false });
    const calTop = await page.evaluate(() => { const r = window.PBApp.state.calResults; return { best: Math.round(r.list[0].score * 100), cur: Math.round(r.current.score * 100) }; });

    // Find nearest Park from a spot with no park in view
    await page.click('#tabs button[data-tab="spots"]');
    await page.evaluate(([la, lo]) => window.PBApp.map.setView(la, lo, 16.5), F.P(-650, -300));
    await page.waitForTimeout(900);
    await page.click('#findNearest');
    await page.waitForFunction(() => { const n = window.PBApp.state.nearest; return n && !n.busy; }, null, { timeout: 30000 });
    const nearest = await page.evaluate(() => { const n = window.PBApp.state.nearest; return n.spot ? { level: n.spot.level, d: Math.round(n.spot.distance), safe: Math.round(n.spot.safe) } : n; });
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/${vp.name}-6-nearest.png` });

    // cuisine target: Sushi (needs the polite Overpass top-up)
    await page.click('#pick');
    await page.fill('#pickSearch', 'sushi');
    await page.click('.pi[data-id="sushi"]');
    const t0 = Date.now();
    if (busyFirst) {
      await page.waitForFunction(() => /extra-data server busy/.test(document.querySelector('#status').textContent), null, { timeout: 15000 });
      await page.screenshot({ path: `${OUT}/${vp.name}-7-cuisine-busy.png` });
    }
    await page.waitForFunction(() => [...window.PBApp.state.index.cells.values()].some((c) => c.cats.includes('sushi')), null, { timeout: 90000 });
    const sushiWait = Math.round((Date.now() - t0) / 1000);

    // deep search for a rare type: Appliances Store, from 650 m west of centre
    const deep = async () => {
      await page.click('#tabs button[data-tab="spots"]');
      await page.evaluate(([la, lo]) => window.PBApp.map.setView(la, lo, 16.5), F.P(-650, -300));
      await page.waitForTimeout(700);
      await page.click('#pick'); await page.fill('#pickSearch', 'appliance'); await page.click('.pi[data-id="appliances"]');
      await page.waitForTimeout(500);
      await page.click('#findNearest');
      await page.waitForFunction(() => { const n = window.PBApp.state.nearest; return n && !n.busy; }, null, { timeout: 120000 });
      await page.waitForTimeout(1500);
      return page.evaluate(() => {
        const n = window.PBApp.state.nearest, m = window.PBApp.map;
        if (n.error) return { error: n.error };
        if (!n.spot) return { none: true, note: n.note };
        const pr = window.PBApp.state.probe;
        return { name: n.spot.name, level: n.spot.level, d: Math.round(n.spot.distance), note: !!n.note,
          probeAtSpot: !!pr && Math.abs(pr.lat - n.spot.lat) < 1e-9, spotOnScreen: (([x, y]) => x > 0 && y > 0 && x < m.w && y < m.h)(m.toScreen(n.spot.lat, n.spot.lon)) };
      });
    };
    if (vp.name === 'desktop') { aroundBusy = true; await new Promise((r) => setTimeout(r, 31000)); } // let any cooldown pass, then make the list query fail
    const deepResult = await deep();
    await page.screenshot({ path: `${OUT}/${vp.name}-9-deep.png` });
    aroundBusy = false;

    // far search: Mountain (one peak 250 km north)
    await page.evaluate(([la, lo]) => window.PBApp.map.setView(la, lo, 16.4), [F.LAT0, F.LON0]);
    await page.waitForTimeout(500);
    await page.click('#pick'); await page.fill('#pickSearch', 'mountain'); await page.click('.pi[data-id="mountain"]');
    await page.waitForTimeout(400);
    await page.click('#tabs button[data-tab="spots"]');
    await page.click('#farSearch');
    await page.waitForFunction(() => { const f = window.PBApp.state.far; return f && !f.busy; }, null, { timeout: 120000 });
    const farList = await page.evaluate(() => window.PBApp.state.far.list.map((x) => [x.name, Math.round(x.d / 1000)]));
    await page.screenshot({ path: `${OUT}/${vp.name}-10-far.png` });
    await page.click('[data-far-check="0"]');
    await page.waitForFunction(() => { const n = window.PBApp.state.nearest; return n && !n.busy; }, null, { timeout: 120000 });
    await page.waitForTimeout(800);
    const farSpot = await page.evaluate(() => { const n = window.PBApp.state.nearest; return n.error ? { error: n.error } : n.spot ? { level: n.spot.level, km: Math.round(n.spot.distance / 1000), name: n.spot.name } : { none: n.note }; });
    await page.screenshot({ path: `${OUT}/${vp.name}-11-farspot.png` });

    // address search: results list → pick one
    await page.evaluate(() => window.PBApp.map.setView(10, 10, 16));
    await page.click('#btnSearch');
    await page.fill('#searchInput', 'Test Park');
    await page.press('#searchInput', 'Enter');
    await page.waitForSelector('#searchResults .sr');
    await page.screenshot({ path: `${OUT}/${vp.name}-8-search.png` });
    await page.click('#searchResults .sr[data-i="0"]');
    await page.waitForTimeout(900);
    const afterPick = await page.evaluate(() => ({ lat: window.PBApp.map.lat, lon: window.PBApp.map.lon, hidden: document.querySelector('#search').hidden }));
    const [pla, plo] = F.P(250, 275);
    const searchJump = Math.round(require('../src/engine.js').distM(afterPick.lat, afterPick.lon, pla, plo));
    // coordinates (no network) and Photon-down fallback to Nominatim
    await page.click('#btnSearch'); await page.fill('#searchInput', '47.61, -122.33'); await page.press('#searchInput', 'Enter');
    await page.waitForTimeout(700);
    const coordJump = await page.evaluate(() => [window.PBApp.map.lat.toFixed(2), window.PBApp.map.lon.toFixed(2)]);
    photonDown = true;
    await page.click('#btnSearch'); await page.fill('#searchInput', 'Diner Seattle'); await page.press('#searchInput', 'Enter');
    await page.waitForFunction(() => document.querySelector('#search').hidden, null, { timeout: 15000 });
    await page.waitForTimeout(700);
    const fallbackPin = await page.evaluate(() => window.PBApp.state.searchPin);
    const search = { searchJump, overlayClosed: afterPick.hidden, coordJump, fallbackOk: !!fallbackPin, geoCalls: Object.assign({}, geoCalls) };

    // calibration report: import two readings via the Import box, build report
    await page.click('#tabs button[data-tab="calibrate"]');
    await page.evaluate(() => { const d = document.querySelector('#p-calibrate details'); if (d) d.open = true; });
    const [r1a, r1o] = F.P(-245, -115), [r2a, r2o] = F.P(150, 200);
    await page.fill('#calImport', JSON.stringify({ readings: [
      { id: 101, lat: r1a, lon: r1o, observed: ['restaurant', 'sushi', 'appliances', 'burger', 'bus_stop'] },
      { id: 102, lat: r2a, lon: r2o, observed: ['park', 'cafe', 'sweetshop'] }] }));
    await page.click('#calImportBtn');
    // slow the extra-data server so the progress card is visible, then check the page stays responsive
    slowAround = true;
    await page.click('#calReport');
    await page.evaluate(() => { window.PBApp.state.cuisineCooldownReset = true; }); // (no-op marker)
    await page.waitForSelector('#jobCard .spinner', { timeout: 5000 });
    const seen = [];
    for (let i = 0; i < 30; i++) {
      const j = await page.evaluate(() => { const st = document.querySelector('#jobStage'); return st ? { stage: st.textContent, time: document.querySelector('#jobTime').textContent, skip: !document.querySelector('#jobSkip').hidden } : null; });
      if (!j) break;
      if (!seen.length || seen[seen.length - 1].stage.slice(0, 12) !== j.stage.slice(0, 12)) seen.push(j);
      if (i === 3) await page.screenshot({ path: `${OUT}/${vp.name}-11-report-progress.png` });
      if (j.skip && vp.name === 'desktop') { await page.click('#jobSkip').catch(() => {}); }
      await page.waitForTimeout(150);
    }
    const job1 = { stages: seen.map((x) => x.stage.replace(/\d+%|\d+\/\d+/g, '#')).filter((v, i, a) => a.indexOf(v) === i), lastTime: seen.length ? seen[seen.length - 1].time : '' };
    let maxLag = 0;
    for (let i = 0; i < 15 && !(await page.$('#calReportText')); i++) {
      const t0 = Date.now(); await page.evaluate(() => 1); maxLag = Math.max(maxLag, Date.now() - t0);
      await page.waitForTimeout(100);
    }
    await page.waitForSelector('#calReportText', { timeout: 120000 });
    slowAround = false;
    const job = Object.assign(job1, { maxLagMs: maxLag });
    const report = JSON.parse(await page.inputValue('#calReportText'));
    await page.screenshot({ path: `${OUT}/${vp.name}-10-report.png` });
    const rep = { job, seconds: report.seconds, readings: report.readings.length, r1near: report.readings.find((r) => r.lat === r1a).nearby.slice(0, 4), r1pred: report.readings.find((r) => r.lat === r1a).predicted, extra: report.extraLookups, top: report.ranking[0] };

    // settings tab renders; switch grid → re-analysis without errors
    await page.click('#tabs button[data-tab="settings"]');
    await page.selectOption('#sGrid', 's2-18');
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/${vp.name}-5-settings.png` });

    // zoomed-out state message
    await page.evaluate(() => window.PBApp.map.setView(window.PBApp.map.lat, window.PBApp.map.lon, 13));
    await page.waitForTimeout(700);
    const zoomMsg = await page.textContent('#status');

    results.push({ vp: vp.name, farList, farSpot, tileCalls, overpassCalls, spots: spots.slice(0, 4), badge, det2, calTop, nearest, sushiWait, deepResult, search, rep, zoomMsg, errors: errors.filter((e) => !/429/.test(e)) });
    await ctx.close();
  }
  await browser.close();
  console.log(JSON.stringify(results, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
