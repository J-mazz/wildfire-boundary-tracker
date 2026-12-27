# Live engine

The tracker synthesizes each fire view on demand. NIFC supplies the initial scope; NASA
FIRMS supplies the recurring VIIRS observations that grow it.

## Data flow

1. NIFC/IRWIN supplies the incident name, discovery time, and origin point.
2. A buffer around that point seeds the FIRMS request. Its radius is at least 12 km and
  grows with the incident acreage reported by NIFC. When a current WFIGS perimeter exists,
  the box also covers the perimeter's extent plus 5 km, so long or wind-driven fires are
  not clipped by a circle of equal area.
3. Detection-driven secondary fetch: after the history lanes are ingested, the adapter
  reads the extent of heat from the last 36 hours straight from WASM memory (before
  finalize). If it reaches the edge of the search box, which is where overnight growth
  shows before WFIGS acreage catches up, the box is widened by half its span toward those
  sides and the last two days are fetched again over the wider box. The engine's
  sort-and-dedupe removes the overlap.
4. TypeScript middleware fetches VIIRS data in parallel four-day batch lanes, then
  serially streams each valid response
  bytes directly into a fresh C++26 WebAssembly instance.
5. C++ parses CSV using raw `const char*` cursors and pointer arithmetic, sorts and
  deduplicates fixed 64-byte records in place, grows the footprint with a bounded padding
  rule, and answers timeline coverage/range queries over the finalized order.
6. TypeScript reads the fixed record and 16-byte query-result ABIs with `DataView`, then
  serializes catalog and per-frame GeoJSON. It does not parse FIRMS CSV or scan records to
  select timeline windows.

The WASM module is import-free, has a fixed 20 MiB memory, and is instantiated per engine
operation so mutable linear memory never crosses requests.

## Endpoints (Pages Functions)

- `GET /api/incidents`
  Current wildfire incidents from the NIFC WFIGS FeatureServer (public, no key).
  Trimmed to name, IrwinID, discovery date, size, containment, state, and location.
  Edge-cached 10 minutes. `src/ts/landing/incidents.ts` validates this untrusted JSON before
  `render.ts` creates any links or visible metadata.

- `GET /api/catalog?fire=irwin:<IrwinID>`
  Synthesizes the live snapshot catalog from NIFC and FIRMS. Edge-cached 5 minutes per
  fire, matching its polling interval.

- `GET /api/firms?fire=irwin:<id>&frame=<iso>&days=<n>`
  VIIRS GeoJSON for a validated frame persistence window with FRP, brightness,
  confidence, and day/night properties. Returns 404 for empty frames.
  Edge-cached 30 minutes.

  The response is a **rolling window**, not a single pass: it carries the frame's own
  detections plus every earlier detection within `PERSISTENCE_HOURS` (168h), each tagged
  with its own `ageHours`. VIIRS only overflies a point a few times a day, so exact-frame
  matching would leave most frames, including the live one the map opens on, empty. The
  renderer fades each detection by its `ageHours` (see the age ramps in `MapController`).

- `GET /api/perimeter?fire=irwin:<id>`
  Current public, approved incident polygon from NIFC WFIGS. The live catalog advertises
  it only on the newest snapshot because it is an operational perimeter, not historical
  progression or model segmentation. Edge-cached 5 minutes.

- `GET /api/situation?fire=irwin:<id>`
  One-glance status for planners: reported size and containment, perimeter age and mapped
  acres, newest pass age, detections in the last 6/12/24 hours, heat outside the perimeter
  (375 m cells more than 0.5 km past the outer edge in the last 24 hours, with count,
  furthest distance, direction, and how many were seen after the perimeter was mapped), new
  heat cells per UTC day, active NWS alerts at the origin (api.weather.gov, no key), and
  plain-language caveats. Prewarmed by every catalog build. Edge-cached 5 minutes.

- `GET /api/export?fire=irwin:<id>&format=kml|kmz|geojson&hours=1-168&layer=all|outside`
  Field download. `layer=all` returns the incident point, the WFIGS perimeter, smooth heat
  areas for the last 24 hours banded by FRP, and every VIIRS detection in the window tagged
  with age class and an outside-the-line flag. KML draws detections as 375 m pixel squares
  in age-classed folders; KMZ is the same document deflated into a one-entry ZIP
  (`engine/kmz.ts`, platform CompressionStream). `layer=outside` returns only the outside-the-line cells; the live
  catalog snapshot advertises it as a `heat-outside-perimeter` overlay. Edge-cached 5
  minutes.

All Functions are strict TypeScript. `functions/api/_http.ts` owns timeouts, sanitized
errors, structured logs, and deferred-operation reporting. Focused modules under
`functions/api/engine/` own domain types, NIFC validation and clients, FIRMS batching,
the request-local WASM adapter, pure frame calculations, cache keys, response
serialization, and catalog construction. `functions/api/_engine.ts` remains a
compatibility re-export facade. The compute module is `src/cpp/firms_engine.cpp` and
builds to `functions/wasm/firms_engine.wasm`.

`src/cpp/firms_engine.cpp` is a thin, non-module C ABI adapter. The implementation graph under
`src/cpp/modules/` separates `wildfire.firms.model`, `.numbers`, `.time`, `.csv`, `.schema`,
`.ingest`, `.order`, `.footprint`, `.timeline`, and the `.engine` facade. Model owns the fixed
64-byte ABI record and an explicit `EngineState`; timeline uses a monotonic sweep for ordered
catalog frames and binary searches for single-frame ranges. The adapter injects
`wildfire.memory::BoundedArena` storage for the 8 MiB input region, 131,072-record arena, and
a 3,072-byte/128-frame query scratch area. Allocation failure is deterministic, there is no
heap fallback or global `new`/`delete` override, and each fresh Wasm instance retains the same
request-local singleton semantics.

## Subrequest budget

Cloudflare counts every `fetch()` and every Cache API `match`/`put`/`delete` against one
per-invocation quota: 50 on the Workers Free plan, 10,000 by default on paid plans. Each
handler takes slots from a `SubrequestBudget` (default 45; set the optional
`SUBREQUEST_BUDGET` variable to raise it on a paid plan). Priority order:

1. The handler's own cache lookup and its final cache writes.
2. NIFC incident and perimeter, then NWS alerts.
3. FIRMS history lanes, newest batch first, three slots each (match, fetch, put); a cache
   hit refunds two. Lanes that do not fit are skipped oldest first and the reason says so.
4. The secondary fetch, then frame-cache prewarming newest first with whatever is left.

Every request logs a `subrequest_budget` line with the limit, the slots spent, and any
shed operations, so the default can be tuned from real traffic.

## FIRMS quota protection

- FIRMS requests use four-day batches across SNPP, NOAA-20, and NOAA-21.
- Batch fetches run concurrently; ingestion remains serial because one request-local
  WASM instance owns the input buffer.
- Bounds are quantized to 0.05 degrees so users viewing the same fire share cache keys.
- Closed historical batches cache for 6 hours; the batch containing today caches for
  20 minutes.
- A batch is cached only after the WASM parser accepts it. Invalid HTTP 200 error bodies
  are skipped, and invalid legacy cache entries are evicted without sinking other lanes.
- CSV is streamed into an 8 MiB WASM input buffer. Oversized responses fail explicitly.
- The record arena holds 131,072 detections and the footprint has a 4 degree span cap.
- Invalid Gregorian dates and out-of-range WGS84 coordinates are rejected in WASM.

## Credentials

`FIRMS_MAP_KEY` is a Pages secret used only by TypeScript middleware. It is never sent to
the browser or stored in WASM. NIFC requires no key.

## Native inference

SAM-2 is not executed inside a Pages request. Converted ncnn model shards run through
the C++26 `ncnn-vulkan-batch` executable on Vulkan-capable native publishers. Multiple
input tensors are dispatched through concurrent ncnn extractors, and immutable output
assets are published before a catalog swap. Cloudflare continues serving the last valid
assets while a publisher is unavailable.

The native entrypoint delegates to named tensor, options, scheduler, and runtime modules.
The scheduler owns a bounded allocator-injected FIFO and input-ordered reports. One detected
logical-CPU budget is split across active extractors, preventing the previous
`workers * hardware_concurrency()` oversubscription. The runtime owns Vulkan, the ncnn
network, and thread-safe blob/workspace pools in explicit destruction order; there is no CPU
or Python fallback when Vulkan initialization or device selection fails.
