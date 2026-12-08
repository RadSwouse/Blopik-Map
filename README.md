# Blopik Map: Pikmin Bloom Decor Finder

An unofficial web app that finds spots where the Pikmin Bloom detector should show
**only one decor type**, so the seedling it finds is guaranteed to be that decor.
Location data comes from OpenStreetMap, served as vector tiles by [OpenFreeMap](https://openfreemap.org).

**Live app:** https://radswouse.github.io/Blopik-Map/ (once GitHub Pages is on)

## How it works

- The game assigns decor by map **cell**. The detector lists the decor types of every
  cell whose centre is within **100 m** of you (Pikipedia, "Detector").
- The app loads OpenFreeMap's z14 vector tiles (OpenMapTiles schema): free, CDN-cached and
  without rate limits. The same tiles draw the base map.
- OpenMapTiles drops `cuisine=*` and `shop=appliance|pastry|craft`, so Sushi, Italian, Ramen, Curry,
  Mexican, Korean, Sweetshop, Appliances Store and Stationery Store use a small Overpass top-up,
  sent only when needed: one request at a time, and 30 s+ back-off on any "busy" answer.
- It works out each cell's decor types and tests points every few metres. Each point
  is coloured by how many *other* types would show alongside your chosen one.
- Green = only your type, so the decor is guaranteed if the map data matches the game.
- **Find nearest** (deep search): checks everything within 2 km, then lists every place of the type
  within 25 km with one Overpass query and checks them nearest-first until one has a pure spot.
  If Overpass is busy (or the type is an area like Park), it scans map squares outward up to 15 km instead.
- **🔍 Search** jumps to an address, place or `lat, lon` (Photon geocoder, Nominatim as backup; submit-only, ≤1 request/s).

The cell grid isn't published. The default is **S2 level 17**: about 6 of those cells
fit in the 100 m range, which matches the detector's 6–7 icon limit. The **Calibrate**
tab logs real detector readings and scores 60 model variants against them.

## Far search

Rare types such as Mountain, Beach, Zoo and Theme Park can be hundreds of km away. **🌍 Far search** asks OpenStreetMap's Overpass server for every place of the type in boxes that grow outward: 40, 120, 300, 700, 1,500 and 3,000 km. It stops at the first box with results and lists the nearest places with their distance, and elevation for peaks. If Overpass is busy, it falls back to Photon place-name search, which finds only named places. **Find spot** loads the area around a listed place and finds a spot where only that type shows.

Mountain decor is matched to any `natural=peak` in OpenStreetMap, including small hills. The game might need a bigger peak, so check what the detector shows before travelling far.

## Calibration findings

From real detector readings (Wheaton, IL, Nov 2026):

- First confirmed pure spot: 41.8648, -88.1512 showed only Forest, which matches the tool's prediction.
- "Noodles & Company" shows as Restaurant, not Ramen, so names containing "noodle" no longer count as Ramen.
- Woods and parks whose edge was 97–137 m away were not detected, so the calibration again compares "any overlap" with "cell centre inside".
- Station showed up alone 152 m from Wheaton's station point, where the tool predicted Roadside. The game probably uses the whole station or its platforms, so there is now an optional rule that counts train platforms as Station.
- The platform rule worked: with it, the tool predicted the solo-Station reading exactly.
- At Danada Square East, Appliances showed up with no matching map entry. The best estimate for its source is about 41.83069, -88.10336, give or take about 50 m. Verizon is the only phone or electronics shop there, so "phone shops count as Appliances" is now tested too.
- Dunkin' may count as Sweetshop. This is available as an optional rule in Settings, but it is still untested.

- `shop=chocolate` counts as **Sweetshop** (shown 4 m from a Fannie May, absent 140 m away), and so does
  **ice cream** (`amenity=ice_cream`, shown 60 m from an ice-cream shop). `shop=confectionery` added too.
- **Burger Place is not all fast food**: no Burger icon 15 m from a juice bar or 47 m from a Subway, but shown
  near a McDonald's. Now `cuisine=burger` or a known burger chain name. The old rule is a testable hypothesis.
- Small ponds 28 m away show **Waterside**, so areas count if any part of a cell overlaps them.
- **Reach is about 125 m**, not 100: a station 119 m away, a bookshop 101 m away and a pizza place 132 m away
  all showed. Default reach is now 125 m.
- **A cuisine replaces Restaurant**: next to a Mexican restaurant (50 m) and a pizza place (85 m) the game showed
  Mexican, Italian and Curry but no Restaurant. Cuisines are also guessed from obvious names ("Pizza", "Cocina",
  "Sushi", "Ramen"…) because OpenFreeMap has no cuisine tag and the Overpass top-up often fails.
- **Some decor has no OpenStreetMap source** (e.g. Makeup Store beside a Walgreens; Appliances Store in a strip
  mall): probably the game's other data sources. Always check the in-game icons on arrival.
- Under test (each improves the fit if you assume the detector keeps the *nearest* six types):
  nail/beauty salons as Hair Salon, fast food as Restaurant, jewellery shops as Clothes Store, pharmacies as Makeup.

## Files

| Path | What |
|---|---|
| `index.html` | The whole app (built file that GitHub Pages serves) |
| `src/engine.js` | Decor ↔ OSM tag table, MVT decoder, cell grids, detector, isolation + nearest-spot logic |
| `src/vector.js` | OpenFreeMap tile loading + base-map renderer |
| `src/map.js` | Small dependency-free canvas map |
| `src/app.js`, `src/page.html` | UI |
| `icons/` | Official decor category icons (from Pikipedia), 64 px WebP, inlined at build time |
| `build.py` | Inlines `src/*` and `icons/*` into `index.html` |
| `test/` | Engine unit tests and a headless-browser UI test on a synthetic map |

Edit files in `src/`, then run `python3 build.py`. Tests: `node test/engine.test.js`.

## Caveats

- The game also uses Foursquare data, which isn't freely available, and it refreshes
  its own map copy only occasionally (most recently October 2026).
- The tag mapping follows Pikipedia's *Decor Pikmin* page. To change it, edit
  `CATEGORIES` in `src/engine.js`.

Map data © OpenStreetMap contributors (ODbL). Decor icons © Nintendo / Niantic, via Pikipedia (fair use).
Not affiliated with Niantic or Nintendo.
