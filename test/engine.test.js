'use strict';
const assert = require('assert');
const E = require('../src/engine.js');
const F = require('./fixture.js');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ', name); } catch (e) { console.log('  FAIL', name, '\n', e.stack); process.exitCode = 1; }
}

console.log('S2 / grids');
test('S2 face/uv round trip', () => {
  for (const [la, lo] of [[47.6, -122.3], [-33.9, 151.2], [35.68, 139.76], [0.1, 0.1], [89, 10], [-60, -170]]) {
    const [f, u, v] = E.latLngToFaceUV(la, lo);
    const [la2, lo2] = E.faceUVToLatLng(f, u, v);
    assert(Math.abs(la - la2) < 1e-9 && Math.abs(lo - lo2) < 1e-9, `${la},${lo} -> ${la2},${lo2}`);
  }
});
test('NYC is on S2 face 4 (tokens start 89c…)', () => {
  assert.strictEqual(E.latLngToFaceUV(40.7128, -74.006)[0], 4);
});
test('st/uv inverse', () => {
  for (const s of [0, 0.1, 0.4999, 0.5, 0.73, 1]) assert(Math.abs(E.uvToST(E.stToUV(s)) - s) < 1e-12);
});
for (const gid of Object.keys(E.GRID_LABELS)) {
  test(`${gid}: cell centre maps back to its own key; sensible size`, () => {
    const g = E.getGrid(gid);
    const k = g.keyOf(F.LAT0, F.LON0);
    const c = g.cell(k);
    assert.strictEqual(g.keyOf(c.lat, c.lon), k);
    const w = E.distM(c.corners[0][0], c.corners[0][1], c.corners[1][0], c.corners[1][1]);
    const h = E.distM(c.corners[1][0], c.corners[1][1], c.corners[2][0], c.corners[2][1]);
    assert(w > g.edge * 0.4 && w < g.edge * 2.2, `width ${w} vs edge ${g.edge}`);
    assert(h > g.edge * 0.4 && h < g.edge * 2.2, `height ${h}`);
    // the original point lies inside the cell polygon
    const segs = []; for (let i = 0; i < 4; i++) { const a = c.corners[i], b = c.corners[(i + 1) % 4]; segs.push(a[0], a[1], b[0], b[1]); }
    assert(E.rayInside(segs, F.LAT0, F.LON0));
  });
}
test('S2 L17 cell count within 100 m ≈ 5–8 (matches detector showing ≤6–7 types)', () => {
  const g = E.getGrid('s2-17');
  const b = E.expandBBox({ s: F.LAT0, n: F.LAT0, w: F.LON0, e: F.LON0 }, 200);
  let tot = 0, n = 0;
  for (let t = 0; t < 30; t++) {
    const la = F.LAT0 + (Math.random() - 0.5) * 0.002, lo = F.LON0 + (Math.random() - 0.5) * 0.002;
    let c = 0;
    for (const k of E.cellsInBBox(g, b)) { const cc = g.cell(k); if (E.distM(la, lo, cc.lat, cc.lon) <= 100) c++; }
    tot += c; n++;
  }
  const avg = tot / n;
  console.log('        avg L17 cells in range:', avg.toFixed(2), '(edge', g.edge.toFixed(0) + ' m)');
  assert(avg > 3 && avg < 10);
});
test('cellsInBBox covers every point in the box', () => {
  const g = E.getGrid('s2-18');
  const b = { s: 47.60, n: 47.605, w: -122.34, e: -122.333 };
  const keys = E.cellsInBBox(g, b);
  for (let t = 0; t < 200000; t++) {
    const la = b.s + Math.random() * (b.n - b.s), lo = b.w + Math.random() * (b.e - b.w);
    assert(keys.has(g.keyOf(la, lo)));
  }
  for (const gid of Object.keys(E.GRID_LABELS)) { // edges of the box too, every grid
    const gg = E.getGrid(gid), kk = E.cellsInBBox(gg, b);
    for (let t = 0; t <= 4000; t++) {
      const f = t / 4000;
      for (const [la, lo] of [[b.s, b.w + f * (b.e - b.w)], [b.n, b.w + f * (b.e - b.w)], [b.s + f * (b.n - b.s), b.w], [b.s + f * (b.n - b.s), b.e]]) {
        assert(kk.has(gg.keyOf(la, lo)), gid + ' edge point missed');
      }
    }
  }
});

console.log('Tags');
const O = E.DEFAULT_OPTS;
test('sushi restaurant → restaurant + sushi (both mode)', () => {
  assert.deepStrictEqual(E.catsFor({ amenity: 'restaurant', cuisine: 'sushi;japanese' }, 'node', 'point', Object.assign({}, O, { cuisineMode: 'both' }), 47, -122).sort(), ['restaurant', 'sushi']);
});
test('specific mode drops generic restaurant', () => {
  assert.deepStrictEqual(E.catsFor({ amenity: 'restaurant', cuisine: 'Sushi' }, 'node', 'point', Object.assign({}, O, { cuisineMode: 'specific' }), 47, -122), ['sushi']);
});
test('park as a way is not a point category; as a node it is', () => {
  assert.deepStrictEqual(E.catsFor({ leisure: 'park' }, 'way', 'point', O, 47, -122), []);
  assert.deepStrictEqual(E.catsFor({ leisure: 'park' }, 'node', 'point', O, 47, -122), ['park']);
  assert.deepStrictEqual(E.catsFor({ leisure: 'park' }, 'way', 'area', O, 47, -122), ['park']);
});
test('place_of_worship only in Japan', () => {
  assert.deepStrictEqual(E.catsFor({ amenity: 'place_of_worship' }, 'node', 'point', O, 47.6, -122.3), []);
  assert.deepStrictEqual(E.catsFor({ amenity: 'place_of_worship' }, 'node', 'point', O, 35.0, 135.77), ['shrine']);
  assert(!E.inJapan(37.56, 126.97) && !E.inJapan(35.1, 129.04) && !E.inJapan(43.1, 131.9), 'Seoul/Busan/Vladivostok excluded');
  assert(E.inJapan(43.06, 141.35) && E.inJapan(26.2, 127.68) && E.inJapan(33.59, 130.4), 'Sapporo/Naha/Fukuoka included');
});
test('chocolate shop → Sweetshop (calibration Nov 2026)', () => {
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'shop', subclass: 'chocolate' }), 'node', 'point', O, 41.83, -88.1), ['sweetshop']);
});
test('hypotheses only apply when switched on', () => {
  const beauty = E.poiTags({ class: 'shop', subclass: 'beauty' });
  assert(beauty && beauty.shop === 'beauty', 'beauty kept for testing');
  assert.deepStrictEqual(E.catsFor(beauty, 'node', 'point', O, 41.83, -88.1), []);
  assert.deepStrictEqual(E.catsFor(beauty, 'node', 'point', Object.assign({}, O, { hypotheses: ['beauty_hair'] }), 41.83, -88.1), ['hair_salon']);
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food' }, 'node', 'point', Object.assign({}, O, { hypotheses: ['fastfood_restaurant'] }), 41.83, -88.1), ['restaurant']);
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food' }, 'node', 'point', Object.assign({}, O, { hypotheses: ['fastfood_burger'] }), 41.83, -88.1), ['burger']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'shop', subclass: 'jewelry' }), 'node', 'point', Object.assign({}, O, { hypotheses: ['jewelry_clothes'] }), 41.83, -88.1), ['clothes']);
  assert.strictEqual(E.modelVariants(O).length, 2 * 2 * 2 * 128);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'shop', subclass: 'mobile_phone' }), 'node', 'point', Object.assign({}, O, { hypotheses: ['phone_appliances'] }), 41.83, -88.1), ['appliances']);
  assert(!E.modelVariants(O).some((v) => v.hypotheses.includes('fastfood_burger')), 'disproved rule not tested');
  assert(E.HYPOTHESES && E.HYPOTHESES.beauty_hair, 'HYPOTHESES exported for the UI');
});
test('Burger Place: burger cuisine or burger chain, not all fast food', () => {
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food', name: "McDonald's" }, 'node', 'point', O, 41.83, -88.1), ['burger']);
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food', name: 'Subway' }, 'node', 'point', O, 41.83, -88.1), []);
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food', name: 'Juice Bar', cuisine: 'burger' }, 'node', 'point', O, 41.83, -88.1), ['burger']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'ice_cream', subclass: 'ice_cream' }), 'node', 'point', O, 41.83, -88.1), ['sweetshop']);
});
test('default: a cuisine replaces Restaurant; cuisine guessed from obvious names', () => {
  const c = (t) => E.catsFor(t, 'node', 'point', O, 41.86, -88.11);
  assert.deepStrictEqual(c({ amenity: 'restaurant', name: 'El Zarape' }), ['mexican']);
  assert.deepStrictEqual(c({ amenity: 'restaurant', name: "Gino's East" }), ['italian']);
  assert.deepStrictEqual(c({ amenity: 'restaurant', name: 'Luong Loi' }), ['restaurant']);
  assert.deepStrictEqual(c({ amenity: 'restaurant', name: 'Noodles & Company' }), ['restaurant'], 'Noodles & Company is not ramen');
  assert.deepStrictEqual(c({ amenity: 'fast_food', name: "Dunkin'" }), [], 'donut rule only when switched on');
  assert.deepStrictEqual(E.catsFor({ amenity: 'fast_food', name: "Dunkin'" }, 'node', 'point', Object.assign({}, O, { hypotheses: ['donut_sweetshop'] }), 41.86, -88.11), ['sweetshop']);
  assert.deepStrictEqual(c({ amenity: 'restaurant', name: 'Pizza Hut', cuisine: 'burger' }), ['burger'], 'a real cuisine tag beats the name');
  assert.deepStrictEqual(c({ shop: 'books', name: 'Pizza Books' }), ['library'], 'names only matter for eateries');
  assert.strictEqual(O.radius, 125);
});
test('report distance to an area is to its outline, not its bounding box', () => {
  // an L-shaped area whose bounding box corner is near the point but the shape is far
  const L = [[0, 0], [0, 0.01], [0.001, 0.01], [0.001, 0.001], [0.01, 0.001], [0.01, 0], [0, 0]];
  const segs = []; for (let i = 1; i < L.length; i++) segs.push(L[i - 1][0], L[i - 1][1], L[i][0], L[i][1]);
  const d = E.distToSegsM(segs, 0.009, 0.009); // inside the bbox, far from the L
  assert(d > 800 && d < 900, 'distance ' + d);
});
test('bridge modes', () => {
  const t = { bridge: 'yes', highway: 'footway' };
  assert.deepStrictEqual(E.catsFor(t, 'way', 'line', O, 47, -122), []);
  assert.deepStrictEqual(E.catsFor(t, 'way', 'line', Object.assign({}, O, { bridgeMode: 'all' }), 47, -122), ['bridge']);
});

console.log('Vector tiles');
const tileKey = E.tileKeyFor(F.LAT0, F.LON0);
test('tile maths round trip', () => {
  const [x, y] = tileKey.split('/').map(Number);
  const t = E.tileInfo(tileKey);
  assert(E.bboxContains(t.bbox, F.LAT0, F.LON0));
  assert.strictEqual(E.lonToTileX(E.tileXToLon(x, 14) + 1e-9, 14), x);
  assert.strictEqual(E.latToTileY(E.tileYToLat(y, 14) - 1e-9, 14), y);
});
test('MVT decode (plain + all geometry types)', () => {
  const [x, y] = tileKey.split('/').map(Number);
  const L = E.decodeMVT(new Uint8Array(F.encodeTile(14, x, y)));
  assert(L.poi && L.poi.features.length >= 5, 'poi features');
  assert.strictEqual(L.poi.extent, 4096);
  const cafe = L.poi.features.find((f) => f.tags.subclass === 'cafe');
  assert(cafe && cafe.type === 1 && cafe.tags.name === 'Bean There');
  const park = L.landcover.features.find((f) => f.tags.subclass === 'park');
  const ring = park.parts[0];
  assert.deepStrictEqual(ring[0], ring[ring.length - 1], 'ring closed');
  assert(L.transportation.features.some((f) => f.type === 2 && f.tags.brunnel === 'bridge'));
});
test('OpenMapTiles → OSM tags', () => {
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'restaurant', subclass: 'restaurant' }), 'node', 'point', O, 47, -122), ['restaurant']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'shop', subclass: 'convenience' }), 'node', 'point', O, 47, -122), ['corner_store']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'railway', subclass: 'subway' }), 'node', 'point', O, 47, -122), ['station']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'bus', subclass: 'bus_stop' }), 'node', 'point', O, 47, -122), ['bus_stop']);
  assert.deepStrictEqual(E.catsFor(E.poiTags({ class: 'place_of_worship', subclass: 'shinto' }), 'node', 'point', O, 35, 135.77), ['shrine']);
  assert.strictEqual(E.poiTags({ class: 'shop', subclass: 'florist' }), null);
});

const store = new E.FeatureStore();
function loadAround(lat, lon, radiusM) {
  const b = E.expandBBox({ s: lat, n: lat, w: lon, e: lon }, radiusM);
  for (const k of E.tilesForBBox(b)) {
    if (store.has(k)) continue;
    const [x, y] = k.split('/').map(Number);
    store.addTile(E.vtileToRecord(E.decodeMVT(new Uint8Array(F.encodeTile(14, x, y))), x, y));
  }
}
test('vtileToRecord', () => {
  loadAround(F.LAT0, F.LON0, 900);
  const t = store.tiles.get(tileKey);
  assert(t.points.some((p) => p.tags.railway === 'station'), 'station');
  assert(!t.points.some((p) => p.tags.amenity === 'place_of_worship' && E.catsFor(p.tags, 'node', 'point', O, p.lat, p.lon).length), 'church not a decor in US');
  assert(t.areas.some((a) => a.tags.leisure === 'park'), 'park area');
  // points are never duplicated across tile buffers
  const all = [...store.tiles.values()].flatMap((x) => x.points).filter((p) => p.tags.highway === 'bus_stop');
  assert.strictEqual(all.length, 7, 'bus stops: ' + all.length);
});
test('cuisine top-up query + parse', () => {
  const q = E.cuisineQuery(tileKey);
  assert(q.includes('[timeout:25]') && q.includes('nwr["cuisine"~'));
  let n = 0;
  for (const k of store.tiles.keys()) { const pts = E.parseCuisine(F.respond(E.cuisineQuery(k)), k); n += pts.length; assert(pts.every((p) => p.topup)); store.setCuisine(k, pts); }
  assert(n >= 3, 'cuisine + missing-shop places found: ' + n);
  const all = [...store.tiles.values()].flatMap((t) => t.topup || []);
  assert(all.some((p) => p.tags.shop === 'pastry'), 'pastry top-up');
  assert(!all.some((p) => p.tags.shop === 'electronics'), 'electronics is not a top-up (already in OpenMapTiles)');
  assert.deepStrictEqual(E.catsFor(E.topupTags({ shop: 'appliance' }), 'node', 'point', O, 47, -122), ['appliances']);
});

test('railway platforms count as Station only with the platform rule', () => {
  loadAround(F.LAT0, F.LON0, 1800);
  const recs = [...store.tiles.values()];
  const plats = recs.flatMap((t) => t.lines).filter((l) => l.tags._platform);
  assert(plats.length >= 1 && plats.every((l) => l.tags.name === 'Central platform 1'), 'only the rail platform is kept: ' + plats.map((l) => l.tags.name));
  const [la, lo] = F.P(-760, 420); // ~290 m from the station point, ~15 m from the platform
  const on = Object.assign({}, O, { hypotheses: ['platform_station'] });
  const b = E.expandBBox({ s: la, n: la, w: lo, e: lo }, 400);
  assert(!E.detect(E.buildCellIndex(store, b, O), la, lo).shown.includes('station'), 'no station without the rule');
  assert(E.detect(E.buildCellIndex(store, b, on), la, lo).shown.includes('station'), 'platform gives Station');
  assert(E.nearbyPlaces(store, la, lo, 200, on).some((x) => x.osm === 'transportation:platform' && x.decor.includes('station')), 'report lists the platform');
});
test('far search: box query for any shape, nearest-first distinct list, Photon parse', () => {
  const q = E.farQuery('beach', 41.86, -88.1, 300000);
  assert(q.includes('nwr["natural"="beach"](') && q.includes('out tags center qt') && q.includes('[timeout:120]'), q);
  assert(E.farQuery('mountain', 89, 179, 3000000).includes('85.0000,180.0000'), 'box clamped');
  assert.strictEqual(E.farQuery('bridge', 41, -88, 1000), null);
  const l = E.parseFar({ elements: [
    { type: 'node', id: 1, lat: 40.2547, lon: -105.6157, tags: { natural: 'peak', name: 'Longs Peak', ele: '4346' } },
    { type: 'node', id: 2, lat: 40.2550, lon: -105.6160, tags: { natural: 'peak' } },
    { type: 'node', id: 3, lat: 43.0, lon: -88.0, tags: { natural: 'peak', name: 'Near Hill' } },
    { type: 'way', id: 4, center: { lat: 42.0, lon: -87.6 }, tags: { natural: 'beach', name: 'Not a peak' } }] }, 'mountain', 41.86, -88.1);
  assert.deepStrictEqual(l.map((x) => x.name), ['Near Hill', 'Longs Peak'], 'nearest first, clusters merged, other types dropped');
  assert.strictEqual(l[1].ele, 4346);
  const u = E.farPhotonUrls('mountain', 41.86, -88.1);
  assert(u.length >= 2 && u[0].includes('osm_tag=natural%3Apeak'));
  const ph = E.parsePhotonFar({ features: [{ geometry: { coordinates: [-87.6, 42.0] }, properties: { name: 'Zoo X', osm_key: 'tourism', osm_value: 'zoo' } },
    { geometry: { coordinates: [-87.7, 42.1] }, properties: { name: 'Shop', osm_key: 'shop', osm_value: 'gift' } }] }, 'zoo', 41.86, -88.1);
  assert.deepStrictEqual(ph.map((x) => x.name), ['Zoo X']);
});
console.log('Cells, detector, isolation');
test('lake detected near shore, not further north; deep inside lake in another tile', () => {
  const cats = () => ['x'];
  assert(store.areasAt(...F.P(0, -450), cats).some((a) => a.tags.water === 'lake'), 'inside lake');
  assert(!store.areasAt(...F.P(0, -300), cats).some((a) => a.tags.water === 'lake'), 'outside lake');
  const [la3, lo3] = F.P(400, -2600);
  loadAround(la3, lo3, 300);
  assert(store.areasAt(la3, lo3, cats).some((a) => a.tags.water === 'lake'), 'deep inside lake (other tile)');
});
test('tile fully inside a huge forest is all forest', () => {
  const [la, lo] = F.P(0, 30000);
  loadAround(la, lo, 50);
  assert(store.areasAt(la, lo, () => ['x']).some((a) => a.tags.landuse === 'forest'));
});

const view = E.expandBBox({ s: F.LAT0, n: F.LAT0, w: F.LON0, e: F.LON0 }, 700);
let idx;
test('build cell index (S2 L17)', () => {
  const t0 = Date.now();
  idx = E.buildCellIndex(store, E.expandBBox(view, 100), { grid: 's2-17' });
  const ms = Date.now() - t0;
  const counts = {};
  for (const c of idx.cells.values()) for (const id of c.cats) counts[id] = (counts[id] || 0) + 1;
  console.log('        typed cells:', idx.cells.size, 'in', ms, 'ms', JSON.stringify(counts));
  assert(counts.park >= 6 && counts.waterside >= 10 && counts.cafe === 1 && counts.bus_stop >= 5);
  assert(counts.sushi === 1, 'cuisine top-up merged');
  assert(counts.sweetshop === 1, 'pastry shop (missing from OpenMapTiles) merged via top-up');
  assert(counts.appliances >= 1, 'electronics shop from vector tiles');
  assert(counts.bridge >= 1 && [...idx.cells.values()].every((c) => !c.cats.includes('bridge') || c.src.every((x) => x.cat !== 'bridge' || x.name === 'Big Bridge')), 'only the named bridge');
});
test('detector inside the park', () => {
  const [la, lo] = F.P(250, 380);
  const d = E.detect(idx, la, lo);
  assert(d.shown.includes('park'), d.shown);
});
test('detector at a spot with nothing → roadside', () => {
  const [la, lo] = F.P(-600, 250);
  const d = E.detect(idx, la, lo);
  assert(d.roadside, JSON.stringify(d.shown));
});
let ig;
test('isolation grid + pure Park spots exist and are really pure', () => {
  const t0 = Date.now();
  ig = E.isolationGrid(idx, view, 'park', 60000);
  const spots = E.rankSpots(idx, ig, 8);
  console.log('        raster', ig.cols + 'x' + ig.rows, 'step', ig.step.toFixed(1) + ' m', Date.now() - t0, 'ms;', spots.length, 'spots');
  for (const s of spots.slice(0, 4)) console.log('        spot level', s.level, 'safe', s.safe.toFixed(0) + ' m', 'area', s.area.toFixed(0), 'det', s.detector.join(','));
  assert(spots.length && spots[0].level === 0, 'top spot is pure');
  for (const s of spots.filter((x) => x.level === 0)) {
    const d = E.detect(idx, s.lat, s.lon);
    assert.deepStrictEqual(d.shown, ['park'], 'pure spot verified by detector');
  }
});
test('Waterside: pond inside park never pure, lake shore is', () => {
  const ig2 = E.isolationGrid(idx, view, 'waterside', 60000);
  const spots = E.rankSpots(idx, ig2, 10).filter((s) => s.level === 0);
  assert(spots.length, 'has pure waterside spots');
  for (const s of spots) {
    const [pl, pn] = F.P(320, 315); // pond
    assert(E.distM(s.lat, s.lon, pl, pn) > 100, 'pure spot is not by the pond');
  }
});
test('specific cuisine mode drops Restaurant from the sushi place only', () => {
  const idx2 = E.buildCellIndex(store, E.expandBBox(view, 100), { grid: 's2-17', cuisineMode: 'specific' });
  const sushiCell = [...idx2.cells.values()].find((c) => c.cats.includes('sushi'));
  assert(sushiCell && !sushiCell.cats.includes('restaurant'), JSON.stringify(sushiCell && sushiCell.cats));
  assert([...idx2.cells.values()].some((c) => c.cats.includes('restaurant')), 'Diner still a Restaurant');
});
test('nearestSpot finds the closest pure Park point with a safety margin', () => {
  const ig3 = E.isolationGrid(idx, view, 'park', 60000);
  const from = F.P(-500, -300);
  const s = E.nearestSpot(ig3, from[0], from[1], 0, 10);
  assert(s && s.safe >= 10 - ig3.step, JSON.stringify(s));
  assert.deepStrictEqual(E.detect(idx, s.lat, s.lon).shown, ['park']);
  // every pure sample with that margin is at least as far away
  const far = E.nearestSpot(ig3, from[0], from[1], 0, 40);
  assert(far.distance >= s.distance);
  console.log('        nearest pure park', Math.round(s.distance) + ' m', 'safe', Math.round(s.safe) + ' m');
});
test('deep-search candidates: one query, nearest first, top-up only for missing tags', () => {
  const q = E.candidateQuery('appliances', F.LAT0, F.LON0, 20000);
  assert(q.includes('around:20000') && q.includes('"shop"="appliance"') && q.includes('"shop"="electronics"'));
  const c = E.parseCandidates(F.respond(q), 'appliances', F.LAT0, F.LON0);
  assert.deepStrictEqual(c.map((x) => x.name), ['Phone Fix', 'Fridge World', 'Gadget Hut']);
  assert(c[1].topupPoint && !c[0].topupPoint, 'only shop=appliance needs injecting');
  assert.strictEqual(E.candidateQuery('park', 0, 0, 1000), null, 'area types use the tile scan');
  const [x, y] = E.tileKeyFor(...F.P(2600, -200)).split('/').map(Number);
  const tc = E.tileCandidates(E.vtileToRecord(E.decodeMVT(new Uint8Array(F.encodeTile(14, x, y))), x, y), 'appliances');
  assert(tc.some((p) => p.name === 'Gadget Hut'));
});
test('nearbyPlaces lists decor and non-decor places with distances', () => {
  const near = E.nearbyPlaces(store, ...F.P(-245, -115), 320);
  const names = near.map((x) => x.name);
  assert(names.includes('Phone Fix') && names.includes('Sushi Go') && names.includes('Burger Hut'), names.join(','));
  const sushiOverpass = near.find((x) => x.osm.startsWith('overpass') && x.name === 'Sushi Go');
  assert(sushiOverpass && sushiOverpass.decor.includes('sushi'), JSON.stringify(sushiOverpass));
  const lake = near.find((x) => /water:lake/.test(x.osm));
  assert(lake && lake.decor.includes('waterside'));
  for (let i = 1; i < near.length; i++) assert(near[i - 1].d <= near[i].d, 'sorted');
});
test('store.prune keeps protected tiles', () => {
  const st = new E.FeatureStore();
  for (let i = 0; i < 10; i++) st.addTile({ key: i + '/0', points: [], areas: [], lines: [] });
  st.prune(4, new Set(['0/0']));
  assert.strictEqual(st.tiles.size, 4); assert(st.has('0/0') && st.has('9/0') && !st.has('1/0'));
});
test('nearest-first cap at maxShown', () => {
  const o = Object.assign({}, idx.opts, { maxShown: 1 });
  const d = E.detect(Object.assign({}, idx, { opts: o }), ...F.P(-200, 70));
  assert.strictEqual(d.shown.length, 1);
  assert(d.hidden.length >= 1);
});

console.log('Calibration');
test('evaluate models ranks the true model first', () => {
  // fake readings generated with an "unknown" true model: L18, overlap
  const truth = Object.assign({}, E.DEFAULT_OPTS, { grid: 's2-18', areaRule: 'overlap' });
  const pts = [[0, -330], [110, 140], [-230, -100], [380, 120], [-180, 30], [600, -60], [20, 230], [330, 420]];
  const readings = pts.map(([x, y], i) => { const [lat, lon] = F.P(x, y); return { id: i, lat, lon, observed: E.predictAt(store, lat, lon, truth) }; });
  const t0 = Date.now();
  const res = E.evaluateModels(store, readings, E.modelVariants(E.DEFAULT_OPTS));
  console.log('        ', res.length, 'models in', Date.now() - t0, 'ms; best:', res[0].label, res[0].score.toFixed(2));
  assert.strictEqual(res[0].score, 1);
  const best = res.filter((r) => r.score === 1).map((r) => r.opts.grid + '/' + r.opts.areaRule);
  assert(best.includes('s2-18/overlap'));
});

(async () => {
  const readings = [[0, -330], [110, 140], [-230, -100]].map(([x, y], i) => { const [lat, lon] = F.P(x, y); return { id: i, lat, lon, observed: ['park'] }; });
  const vs = E.modelVariants(E.DEFAULT_OPTS).slice(0, 48);
  const sync = E.evaluateModels(store, readings, vs);
  let calls = 0;
  const asy = await E.evaluateModelsAsync(store, readings, vs, () => calls++);
  test('async scoring matches sync scoring', () => {
    assert.deepStrictEqual(asy.map((r) => [r.label, r.score]), sync.map((r) => [r.label, r.score]));
    assert(calls > 3, 'progress reported');
  });
  const cancelled = await E.evaluateModelsAsync(store, readings, vs, null, () => true);
  test('async scoring can be cancelled', () => assert.strictEqual(cancelled, null));
  console.log(`\n${passed} passed`);
})();
