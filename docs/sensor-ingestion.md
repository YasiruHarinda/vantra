# Sensor telemetry ingestion — onboarding guide

**Endpoint:** `POST /ingestion/sensor-telemetry`
**Ticket:** VANTRA-538 (sensor ingestion), plus low-battery alerts on top
**Audience:** an engineer touching this code for the first time

---

## 1. What it does, in one paragraph

Vehicles (or the partner integration on their behalf) send us a reading: *where the vehicle
is*, *when the reading was taken*, and *what its sensors say* — battery level and/or engine
diagnostics (temperature, RPM, fault codes). The endpoint checks that the reading makes
physical sense, stores it in the `telemetryevents` collection next to the GPS-only readings,
and — if the reading has a battery level — decides whether dispatch needs a **low-battery
alert**. It answers with the stored document.

It is the sensor sibling of `POST /ingestion/telemetry` (GPS only). Both are **device-facing
and not authenticated**.

---

## 2. Where the code lives

| File | What's in it |
|---|---|
| `src/ingestion/ingestion.controller.ts` | The route. Just hands the body to the service. |
| `src/ingestion/dto/ingest-sensor-telemetry.dto.ts` | Field-level rules (types and ranges). |
| `src/ingestion/ingestion.service.ts` → `ingestSensor()` | Rules a DTO can't express, then saves, then calls the battery check. |
| `src/ingestion/ingestion.validators.ts` | Shared coordinate / "not in the future" checks (also used by the GPS endpoint). |
| `src/ingestion/schemas/telemetry-event.schema.ts` | The stored document shape. |
| `src/alerting/battery-alert.service.ts` | Low-battery alert rules. |
| `src/main.ts` | The global `ValidationPipe({ whitelist: true, transform: true })` that runs the DTO rules. |
| Tests | `src/ingestion/sensor-telemetry.spec.ts`, `src/alerting/battery-alert.service.spec.ts` |

---

## 3. What happens to a request, step by step

```
POST /ingestion/sensor-telemetry
        │
        ▼
1. Express parses JSON ─────────────── bad JSON → 400, body > 100kb → 413
        │
        ▼
2. ValidationPipe + DTO ─────────────── wrong type / out of range → 400 (list of messages)
   (unknown fields are silently REMOVED here)
        │
        ▼
3. ingestSensor() checks ────────────── bad coordinates, future time,
   - lat/lng in range                    no sensor data, empty engineDiagnostics → 400 (single message)
   - recordedAt not > 60s in the future
   - at least one sensor value
   - null values treated as "not sent"
        │
        ▼
4. Save to telemetryevents ──────────── server adds receivedAt
        │
        ▼
5. If batteryLevel present →
   BatteryAlertService.checkReading() ── may create / resolve a low-battery alert.
                                         If this step throws, it is LOGGED and the
                                         request still succeeds (reading is already saved).
        │
        ▼
6. 201 Created + the stored document
```

---

## 4. Request

`Content-Type: application/json` is required (anything else and the body is treated as empty).

| Field | Type | Required | Rule | Why |
|---|---|---|---|---|
| `vehicleId` | string | yes | not empty | **Not** checked against the vehicle registry (see rough edges). |
| `recordedAt` | ISO 8601 date string | yes | not more than 60s in the future | Time the *device* took the reading. Offsets like `+05:30` are converted to UTC. Date-only (`"2026-12-01"`) is accepted as midnight UTC. |
| `lat` | number | yes | -90 … 90 | Same check as the GPS endpoint. |
| `lng` | number | yes | -180 … 180 | |
| `batteryLevel` | number | one of these two | 0 … 100 (percent) | Numbers only. The old `"87%"` string format is rejected so we stop adding mixed types to the collection (VANTRA-512). |
| `engineDiagnostics` | object | | must contain at least one field below | |
| `engineDiagnostics.temperatureC` | number | no | -40 … 215 | Coolant temperature, °C. The range an OBD-II sensor can report — an overheating engine is *allowed*, only impossible values are rejected. |
| `engineDiagnostics.rpm` | number | no | 0 … 10,000 | Vans redline ~6,500; above 10,000 is a sensor fault. |
| `engineDiagnostics.faultCodes` | string[] | no | max 50, each like `P0301` | OBD-II format: `P`/`C`/`B`/`U`, then `0-3`, then 3 uppercase hex chars. `[]` means "checked, no faults". |

Why GPS is required here: every stored reading has a location, and the dashboard shows each
vehicle's *latest* reading. A reading without a location would blank the vehicle on the map.

**Numbers must be JSON numbers.** `"lat": "6.9"` or `"batteryLevel": "87"` → 400. Nothing is
auto-converted.

**`null` means "not sent".** `"batteryLevel": null` is not an error, but it is not stored either.
If *every* sensor value is null you get the "must include batteryLevel and/or
engineDiagnostics" 400.

---

## 5. Response

### 201 Created

The stored document, exactly as Mongo saved it:

```json
{
  "vehicleId": "VH-00042",
  "recordedAt": "2026-12-03T07:18:12.000Z",
  "location": { "lat": 6.9271, "lng": 79.8612, "_id": "6b1117f0c705c8bc1e2ae7bc" },
  "batteryLevel": 24.5,
  "engineDiagnostics": { "temperatureC": 104, "rpm": 1850, "faultCodes": ["P0217"] },
  "_id": "6b1117f0c705c8bc1e2ae7bb",
  "receivedAt": "2026-12-03T07:19:12.753Z",
  "__v": 0
}
```

| Field | Meaning |
|---|---|
| `_id` | Mongo id of the reading. |
| `recordedAt` | Device time, normalised to UTC. |
| `receivedAt` | **Server** time when we saved it (set automatically). |
| `location._id` | An accidental sub-document id (see rough edges). Ignore it. |
| `__v` | Mongoose version key. Ignore it. |
| Missing keys | Sensor fields you didn't send (or sent as `null`) are simply absent — never stored as `null`. |

The response does **not** tell you whether an alert was raised. Check `GET /alerts/:vehicleId`.

### Errors

All errors are JSON: `{ "statusCode": 400, "message": ..., "error": "Bad Request" }`.
`message` is an **array** for DTO errors (step 2) and a **string** for service errors (step 3).

| Status | When | Real example `message` |
|---|---|---|
| 400 | Battery out of range | `["batteryLevel must not be greater than 100"]` |
| 400 | Wrong type (e.g. `"87%"`) | `["batteryLevel must not be greater than 100", "batteryLevel must not be less than 0", "batteryLevel must be a number conforming to the specified constraints"]` — one bad value produces several messages |
| 400 | Nested value wrong | `["engineDiagnostics.rpm must not be greater than 10000", "engineDiagnostics.faultCodes must only contain OBD-II codes like P0301 (...)"]` |
| 400 | No sensor data | `"Sensor reading must include batteryLevel and/or engineDiagnostics (use /ingestion/telemetry for GPS-only)"` |
| 400 | `engineDiagnostics: {}` | `"engineDiagnostics must include at least one of temperatureC, rpm, faultCodes"` |
| 400 | Coordinates out of range | `"Coordinates out of range"` |
| 400 | Time > 60s in future | `"recordedAt cannot be in the future"` |
| 400 | Malformed JSON | `"Unexpected end of JSON input"` |
| 413 | Body over 100 KB | `"request entity too large"` |
| 404 | Wrong method (e.g. GET) | `"Cannot GET /ingestion/sensor-telemetry"` |
| 500 | Database down while **saving** | Generic Nest 500. (A failure in the *alert* step does **not** cause a 500.) |

---

## 6. What happens after saving: low-battery alerts

Only runs when the reading has a `batteryLevel`. Rules live in `battery-alert.service.ts`
(constants at the top of the file):

| Battery | Result |
|---|---|
| ≥ 30% | No alert. Any **open** low-battery alerts for this vehicle are resolved (it was charged). |
| < 30% | `warning` alert |
| < 15% | `critical` alert |

How often:

- **Standard vehicles** — at most **one alert per severity per 24h**. Getting worse
  (warning → critical) always gets through. Resolved alerts still count toward the 24h.
- **Priority vehicles** (`priority: true` on the vehicle document — the cold-chain pharma
  contracts) — no daily cap; alert again every time the level drops **at least 1 more point**
  since the last open alert. A repeated identical value (duplicates, a parked van) does not
  re-alert.
- **Late readings** — if a reading with a *newer* `recordedAt` already exists for the vehicle,
  the late one is ignored for alerting (it's still stored).
- **No backfill** — alerts are only evaluated for new readings. Historical data is never
  scanned, so turning this on doesn't alert the whole fleet at once.

Alerts appear in `GET /alerts/:vehicleId` (JWT required) with `type: "low-battery"`,
`severity`, and `batteryLevel`.

---

## 7. Worked example

Van VH-00042 reports a 24.5% battery and an overheating engine with one fault code.

**Request** (bash / Git Bash — `recordedAt` should be "now-ish"; more than 60s ahead is rejected):

```bash
curl -X POST http://localhost:3000/ingestion/sensor-telemetry \
  -H "Content-Type: application/json" \
  -d '{
        "vehicleId": "VH-00042",
        "recordedAt": "2026-12-03T07:18:12Z",
        "lat": 6.9271,
        "lng": 79.8612,
        "batteryLevel": 24.5,
        "engineDiagnostics": { "temperatureC": 104, "rpm": 1850, "faultCodes": ["P0217"] }
      }'
```

PowerShell equivalent:

```powershell
$body = @{
  vehicleId = "VH-00042"; recordedAt = (Get-Date).ToUniversalTime().ToString("o")
  lat = 6.9271; lng = 79.8612; batteryLevel = 24.5
  engineDiagnostics = @{ temperatureC = 104; rpm = 1850; faultCodes = @("P0217") }
} | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri http://localhost:3000/ingestion/sensor-telemetry -ContentType "application/json" -Body $body
```

**Response: `201 Created`** — the document shown in section 5.

**What else happened:** 24.5% is below 30%, VH-00042 is a standard vehicle, and it had no
warning in the last 24h → a warning alert was created:

```bash
# get a token first: POST /auth/login with demo@vantra.internal / demo-password-123
curl -H "Authorization: Bearer <token>" http://localhost:3000/alerts/VH-00042
```

```json
[
  {
    "vehicleId": "VH-00042",
    "type": "low-battery",
    "severity": "warning",
    "batteryLevel": 24.5,
    "message": "Warning: vehicle VH-00042 battery at 24.5% (below 30%)",
    "resolvedAt": null,
    "createdAt": "2026-12-03T07:19:12.772Z"
  }
]
```

Send the same request again at 23% → 201, but **no new alert** (already warned today).
Send it at 12% → 201 and a **critical** alert. Send it at 85% → 201 and both alerts get
`resolvedAt` set.

**Same van, bad reading:** `"batteryLevel": 140` → `400` with
`["batteryLevel must not be greater than 100"]`, nothing stored, no alert.

---

## 8. Rough edges (read before you change anything)

These are real, current behaviours — verified against the running app, not guesses.

1. **No authentication.** Anyone who can reach the API can post readings for any vehicle
   (same as the GPS endpoint). Fine for local dev, not for production.
2. **`vehicleId` isn't checked against the registry.** `VH-99999` or `"banana"` is stored
   happily. Unknown vehicles are treated as *standard* for alerting.
3. **Unknown fields are silently dropped**, including inside `engineDiagnostics`. A typo like
   `"temprature": 90` is thrown away with no error. If other values are present the reading
   is saved without it; if it was the only field in `engineDiagnostics`, you get
   `"engineDiagnostics must include at least one of temperatureC, rpm, faultCodes"`, which
   doesn't mention the typo.
4. **Duplicates are stored.** If a device retries, the same reading is saved twice (both 201).
   The alerting rules tolerate this; counts and averages over events do not.
5. **Very old timestamps are accepted.** `recordedAt: "1990-01-01T00:00:00Z"` → 201. Only the
   future is checked.
6. **Slightly-future timestamps are accepted** (up to 60s), which can make `recordedAt` later
   than `receivedAt`.
7. **`lat: 0, lng: 0` is accepted.** That's a classic "no GPS fix" value from devices.
8. **`location._id`** — the schema declares `location` in a way Mongoose treats as a
   sub-document, so it gets its own `_id`. The GPS endpoint does the same; seeded data
   doesn't. Harmless but inconsistent.
9. **Old data still has string batteries.** This endpoint only writes numbers, but ~40% of
   existing events store `"87%"`. Any query over history must handle both.
10. **The hourly `DriftCorrectionJob` can rewrite `recordedAt`** of readings received in the
    last 24h when device and server time differ by >3 minutes. Your stored `recordedAt` may
    change after the fact.
11. **Priority is set in the database only** — there's no API for it yet:
    `db.vehicles.updateOne({ vehicleId: "VH-00001" }, { $set: { priority: true } })`.
12. **`POST /admin/vehicles/:vehicleId/force-recalibrate` resolves *all* open alerts**,
    including low-battery ones.
13. **Low-battery alerts only reach the alerts API** — nothing is pushed to drivers or
    dispatch screens.
14. **One extra DB query per reading** (the "is there a newer reading?" check). Fine at current
    volume; worth an index on `{ vehicleId: 1, recordedAt: -1 }` as traffic grows.

---

## 9. Running the tests

```powershell
docker compose up --build -d                 # app + mongo
docker compose exec app npx jest ingestion   # endpoint validation + service tests
docker compose exec app npx jest battery     # alert rules
```

The validation tests run payloads through the same `ValidationPipe` options as `main.ts`, so a
passing test means the real endpoint behaves the same way.
