# Transit & Fleet Dispatch Tracker — Starter Demo

## Requirements
- Node.js 18 or newer
- PostgreSQL 14+ (or compatible container, e.g. `podman`/`docker`)
- Internet connection for Leaflet and OpenStreetMap tiles (the map background is not bundled offline)

## Run
1. Configure `.env` (see `.env.example`):
   ```bash
   cp .env.example .env
   ```
   Example local PostgreSQL container with Podman:
   ```bash
   podman run -d --name transit-postgres \
     -e POSTGRES_USER=transit -e POSTGRES_PASSWORD=transit -e POSTGRES_DB=transit_fleet \
     -p 5432:5432 -v transit_pgdata:/var/lib/postgresql/data docker.io/library/postgres:16-alpine
   ```
2. Install dependencies and start the server (schema in `db/schema.sql` is applied automatically on startup):
   ```bash
   npm install
   npm start
   ```
Open http://localhost:3000

## What this starter demonstrates
- Express serves the frontend from `public/` (same origin; no separate frontend server).
- Leaflet map with vehicle markers.
- Express REST endpoints:
  - `GET /api/health`
  - `GET /api/vehicles`
  - `GET /api/locations/:vehicleId`
  - `POST /api/locations/batch`
- Socket.IO pushes live vehicle updates to the dashboard.
- Server-side simulated movement for a quick demonstration.

## Send a test GPS batch
```bash
curl -X POST http://localhost:3000/api/locations/batch \
  -H "Content-Type: application/json" \
  -d '{"points":[{"clientId":"phone-1-point-1","vehicleId":"BUS-101","lat":26.9125,"lng":75.7875,"speed":22,"recordedAt":"2026-12-12T10:00:00Z"}]}'
```

## Important project limitations
This is a demonstration starter, not the complete synopsis implementation:
- Vehicle state and location history are persisted in PostgreSQL (`db/schema.sql`), seeded with a single vehicle (`BUS-101`) at a constant location (`26.76921997137583, 75.83970775810714`) unless new GPS batches are posted or `SIMULATE_MOVEMENT=true` is enabled for simulated vehicles.
- The Android driver app, Room offline queue, WorkManager synchronization, authentication, and production deployment are not included yet.
- OpenStreetMap tiles require internet unless you add an offline tile solution.
- Do not claim the offline-first Android feature is complete until it is implemented and tested.

## Next implementation steps
1. Build the Kotlin Android client with foreground location tracking.
2. Persist points in Room before attempting network upload.
3. Use WorkManager to batch-upload uncommitted points when connected.
4. Add authentication and authorization.
5. Test duplicate uploads and network-loss recovery.
