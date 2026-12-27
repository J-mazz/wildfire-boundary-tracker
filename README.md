# Wildfire Boundary Tracker

Live map of current US wildfires. Pick a fire and the tracker derives its initial scope
from NIFC, then follows three-hour VIIRS observations from NASA FIRMS. No account or GIS
setup is required.

## Runtime

- **TypeScript browser clients**: a small validated NIFC incident picker plus the MapLibre
  map, timeline, UI, and catalog client. Both are bundled from `src/ts/`; no handwritten
  browser JavaScript is deployed.
- **TypeScript middleware**: Cloudflare Pages Functions handle upstream fetches, cache
	control, validation, and catalog/GeoJSON serialization.
- **C++26 WebAssembly**: the edge engine streams FIRMS CSV bytes into fixed linear
	memory, parses with raw C-string cursors and pointer arithmetic, deduplicates records,
	and computes the growing footprint. The browser WASM module also retains DEM geosplat
	decoding and rendering support.
- **C++26 ncnn/Vulkan**: native, concurrent inference for converted SAM-2 model shards.
	Named tensor, options, scheduler, and runtime modules keep the executable entrypoint thin.
	This is an asynchronous publisher, never a request-time Python backend.
- **Shared C++26 foundation**: `wildfire.core` provides checked bounded/endian helpers and
	`wildfire.memory` provides bounded arenas, a slab pool, PMR integration, telemetry, and
	target memory layouts. FIRMS and native scheduling use injected bounded storage with no
	hidden heap fallback.

Every rendered layer comes from real observations. Nothing is fabricated.

## Using it

1. Open the current-fire landing page and search by incident name or state.
2. Pick an incident. Its shareable URL contains only the NIFC IRWIN identifier.
3. Scrub the three-hour timeline, press Play, or select Live.
4. Open the ⋮ panel for the situation summary and the field downloads.

## For crews and planners

- **Heat outside the line:** VIIRS heat from the last 24 hours that sits more than 0.5 km
  outside the current WFIGS perimeter is ringed in magenta, with its count, distance and
  direction in the panel. Cells seen after the perimeter was mapped are counted separately.
- **Heat areas by intensity:** each frame's active heat (last 24 hours) is drawn as smooth
  filled areas banded by fire radiative power, with burned-out interiors left open. These
  come from 375 m satellite pixels, not from imagery segmentation.
- **Fire weather:** active NWS alerts at the origin. A Red Flag Warning or Fire Weather
  Watch shows as a banner over the map.
- **Growth and freshness:** new 375 m heat cells per day, the age of the newest satellite
  pass, and the age of the perimeter.
- **Downloads:** KMZ and KML (ATAK and WinTAK, Avenza Maps, Google Earth, ArcGIS) and GeoJSON
  with the perimeter, heat areas, and age-colored heat pixels, for offline use on the line.
- **Measure:** the ↔ button measures from any tapped point to the perimeter edge, the
  nearest recent heat, and the nearest heat outside the line (distance and true bearing).
  It uses data already on the map and reads no device location.
- **Offline:** once a fire has been opened, its map page, frames, perimeter, and situation
  summary stay readable without a signal, labeled as an offline copy. Base imagery is not
  stored, so the map background may be blank offline.

This is not an official incident product. Confirm with the incident's GIS and intel staff.

## Documentation

- [Engine](docs/engine.md): edge WASM ABI, middleware, caching, and footprint growth
- [Development](docs/development.md): builds, local tools, ncnn/Vulkan, and geosplat
- [Data contract](docs/data-contract.md): catalog and optional layer capabilities
- [Deployment](docs/deployment.md): Cloudflare Pages, Functions, and secrets
- [Geosplat runtime](docs/geosplat-runtime.md): browser decoder and offline publisher

The curated East Evans Creek visualization remains in
[fire-progression-NRTDV](https://github.com/J-mazz/fire-progression-NRTDV).
