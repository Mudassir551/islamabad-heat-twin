# F-7 Heat Twin — offline website

An interactive 3D digital twin of Sector F-7, Islamabad, for the heatwave day of 16 June 2024.
Change the time of day, heatwave intensity, humidity, wind, pavement albedo or tree cover, and
the mean radiant temperature and UTCI heat stress are recomputed **in your browser** in ~0.3 s.

**Private by design:** nothing is uploaded or hosted. It runs entirely from these files.

## What you see

- 3D buildings with outlines, individual trees, real-time sun shadows for the selected hour
- Ground coloured by UTCI (default), heat-stress category, Tmrt, surface temperature or sunlit fraction
- **Auto-contrast** (on by default) stretches colours over the current range so small differences show;
  turn it off to compare scenarios on a fixed scale
- Camera views: Overview, Top, Street · ▶ plays the daily cycle · click the ground for point values

## How to open it

1. On GitHub, open the `heat-modelling` repo → green **Code** button → **Download ZIP**.
2. Unzip it, open the `website` folder and double-click **`index.html`**.
3. Use a recent Chrome, Edge, Firefox or Safari on a laptop/desktop (phones work but are slower).

No internet connection is needed once downloaded.

## How it works

| Part | Where | File |
|---|---|---|
| 1 m city model (GEM-15 + Open Buildings + WorldCover) | Python, `notebooks/01` | `results/f7/` |
| Sky view factor + hourly sunlit fraction, with and without trees | Python, `notebooks/03` | `data/f7_data.js` |
| Radiation budget, ground surface energy balance, Tmrt, UTCI | **Browser** | `js/physics.js`, `js/utci.js` |
| 3D view | Browser (three.js r147, bundled) | `js/app.js`, `vendor/` |

The browser physics is checked against the Python reference on load
(see *About the model* in the side panel): max difference 0.02 °C.

## Phase-1 limitations

Uniform wind (no airflow model yet); wall temperature = air + 2 °C by day; fixed night-time ground
offsets; 3 m resolution; tree canopy from 10 m land cover; not yet validated against measurements.

## Licences

three.js (MIT, `vendor/three-LICENSE.txt`); UTCI polynomial generated from thermofeel (ECMWF, Apache-2.0);
data: GEM-15 (Google, CC BY 4.0), Google Open Buildings v3, ESA WorldCover 2021 (CC BY 4.0), ERA5 and ERA5-Land (Copernicus/ECMWF).

## Version 2 (December 2026)

- Trees: 15,394 individual crowns from the Meta/WRI 1 m canopy height map.
- Buildings: 8,428 footprints with storey-based heights (90th percentile of GEM-15), façades with a window row per storey.
- **Physics engine switch:** *Live twin* (instant what-ifs) or *SOLWEIG-GPU* (stored reference run, 2 m, 06:00–20:00).
- Map modes: *Live twin − SOLWEIG-GPU* difference and *Natural colours*.
- About → checks: the live twin agrees with SOLWEIG-GPU to 1.1–1.9 °C RMSE in UTCI per 3 m cell.
- Data file is now ~24 MB; first load takes a few seconds longer.

## Version 3: map app (December 2026)

`index.html` is now a map application (MapLibre GL + deck.gl, both vendored in `vendor/`):

- Basemaps: **Satellite** (Esri World Imagery), **Streets** (OpenStreetMap via OpenFreeMap), **Dark** (CARTO).
  These load from the providers while you view the page, so the map needs an internet connection; everything else is local.
- Heat layer draped on the map with an opacity slider; "Fit colours to this hour" uses equal-area colour classes,
  so shade, parks and hot streets stay distinguishable even when the whole sector is in extreme heat stress.
- Hover anywhere for UTCI, Tmrt, ground temperature, sun, sky view factor, canopy and the SOLWEIG-GPU value.
- Bottom timeline: air temperature, live-twin UTCI and SOLWEIG-GPU UTCI through the day, with your scenario.
- 3D buildings and Meta trees lit by the real sun position for each hour.

The previous three.js view is kept as `classic.html`.

### Buildings coloured by heat stress

Building colour (toolbar, "Building colour") ranks every building by the mean of the shown variable
(UTCI by default) in the outdoor cells within about 6 m of its footprint, and colours it by decile:
blue is the coolest 10 % of surroundings, red the hottest 10 %. Hover a building for storeys, the mean
UTCI around it and its rank. Choose "Plain" for neutral buildings.

### Wind from ERA5-Land and street sheltering

- Hourly 10 m wind (u, v) comes from **ERA5-Land** (Copernicus CDS, `reanalysis-era5-land`), taken at
  33.72 N, 73.05 E. At 15:00 local time on 16 June 2024 it is 3.1 m/s from the west (ERA5 gave 3.6 m/s).
- ERA5-Land is a roughly 9 km grid value, so it cannot see streets. Street-level wind is the ERA5-Land
  speed times a shelter factor `f` from the upwind shelter index Sx (Winstral et al. 2002):
  the largest upwind angle to any building or tree top within 100 m, seen from 2 m above the ground.
  Trees count at half height because they are porous.
  `f = max(0.25, 1 / (1 + 2.5 tan Sx))`, times 0.8 under tree canopy.
- Sx is precomputed for 8 wind directions on the 3 m grid and interpolated to the hourly ERA5-Land direction.
  At 15:00 the mean factor is 0.56 (10th–90th percentile 0.20–0.96).
- The local wind (at least 0.5 m/s) drives both surface convection and UTCI in every cell.
  Choose "Street-level wind" in the toolbar to see it, and hover for "Wind here, % of open".
- This is a sheltering index, not a flow model: it does not produce channelling, corner jets or wakes.
  A CFD wind library is the planned next step.
- Effect: mean outdoor UTCI at 15:00 rises from 45.6 °C (uniform ERA5 wind) to 46.0 °C, with larger
  rises in sheltered courtyards and narrow lanes. The browser engine matches the Python reference to 0.01 °C.

## Version 4: live Islamabad (December 2026)

Choose **Weather → Live Islamabad** in the panel. The twin then runs on today's weather instead of the stored heatwave day.

### Start it (recommended)

```bash
cd website
python3 serve.py
```

Open port 8000. `serve.py` uses only the Python standard library. It serves the app and fetches the airport reports
(their website does not let a web page read them directly). It caches the forecast, and every 10 minutes it logs all
sensor and airport readings to `website/live/log/YYYY-MM-DD.jsonl`, building an observation record for validation.
`python3 -m http.server 8000` still works, but without airport reports or the log.

### Data sources (all open, no keys)

| Source | What | Used for |
|---|---|---|
| Open-Meteo forecast | hourly air temperature, dew point, 10 m wind, global/direct/diffuse solar radiation, cloud cover; yesterday + 48 h | the weather series |
| Sensor.Community | citizen sensors (BME280/BMP280 + PM) within 35 km of Zero Point, every ~2.5 min | air temperature, humidity, PM2.5 |
| METAR via aviationweather.gov | Islamabad International (OPIS), Nur Khan (OPRN) half-hourly | official temperature, dew point, wind |

### Method

- **Quality control** of every sensor: plausible range (−15 to 55 °C), readings older than 30 min (airports 90 min),
  indoor sensors, humidity stuck at 100 % (wet sensor or fog), and more than 5 °C from the network median.
  Sensors that pass are used (green), the rest are shown but not used (amber = flagged, grey = faulty).
- **Nudging:** the forecast for the current hour is corrected towards the observations: air temperature, dew point
  (from sensors with valid humidity), and wind (from the airports). The observations are weighted by inverse distance
  to F-7, and the correction fades with a 4-hour e-folding time into the past and future hours.
- **Sky longwave radiation** is not in the forecast. It is computed as Brutsaert (1975) clear-sky emissivity
  × (0.964 + 0.077 × cloud cover), fitted to ERA5 at Islamabad (600 hours across 2023): bias +1 W/m², RMSE 16 W/m².
- **Shadows for any date and hour** are cast in the browser (Web Worker) from the 3 m roof and tree-top heights:
  4 rays per cell, with trees transmitting 3 %. Compared with the stored 1 m shadows on 16 June, the mean absolute
  difference in sunlit fraction is 0.04–0.05. UTCI RMSE from this source is 0.5–1.1 °C.
  Shadows are cached by sun position, so the three days reuse each other's.
- **Sensor dots** show the measured air temperature. Hover a dot for humidity, PM2.5, wind, quality flags and the
  estimated UTCI in sun and in shade at that point (open street, sky view factor 0.6).
- The **Islamabad** view button shows the whole sensor network. It is the starting point for scaling the twin to
  other sectors: each new sector adds its own 3D model, and all sectors share the same live weather and sensors.

### Honest limits

- Only about 5 citizen sensors and 1–2 airports report in Islamabad / Rawalpindi today. Citizen sensors are low-cost
  and can read warm in sunshine. The airport is 28 km from F-7.
- No public network measures solar radiation in Islamabad, so radiation comes from the forecast model.
- Open-Meteo's free tier allows 10,000 requests a day per IP address. Through a shared cloud IP it can refuse
  requests; the page then fetches the forecast from your own browser, and `serve.py` serves the last good copy
  (up to 12 hours old).
- More networks (WAQI/aqicn, OpenAQ, PurpleAir, Netatmo, PMD stations) need keys or agreements and can be added to
  `js/live.js` in the same way.
