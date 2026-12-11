require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const cors = require("cors");
const { Server } = require("socket.io");
const { randomUUID } = require("crypto");
const db = require("./db");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

function parseFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseIsoTimestamp(value) {
  if (value == null || value === "") return new Date().toISOString();
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = new Date(Number(value.trim()));
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function extractPointsPayload(body) {
  if (Array.isArray(body)) return { points: body, defaultVehicleId: "", defaultDriver: null };
  if (body && typeof body === "object") {
    const rawVehicleId = body.vehicleId ?? body.vehicle_id ?? body.deviceId;
    const defaultVehicleId = typeof rawVehicleId === "string" ? rawVehicleId.trim() : "";
    const defaultDriver = typeof body.driver === "string" && body.driver.trim() ? body.driver.trim() : null;

    if (Array.isArray(body.points)) {
      return { points: body.points, defaultVehicleId, defaultDriver };
    }
    if (Array.isArray(body.locations)) {
      return { points: body.locations, defaultVehicleId, defaultDriver };
    }
    if (defaultVehicleId) {
      return { points: [body], defaultVehicleId, defaultDriver };
    }
  }
  return { points: [], defaultVehicleId: "", defaultDriver: null };
}

app.get("/api/health", async (_req, res) => {
  try {
    await db.healthCheck();
    res.json({ status: "ok", db: "connected" });
  } catch (err) {
    console.error("Health check failed:", err.message);
    res.status(503).json({ status: "error", db: "disconnected" });
  }
});

app.get("/api/vehicles", async (_req, res, next) => {
  try {
    res.json(await db.getVehicles());
  } catch (err) {
    next(err);
  }
});

app.get("/api/locations/:vehicleId", async (req, res, next) => {
  try {
    res.json(await db.getVehicleLocations(req.params.vehicleId));
  } catch (err) {
    next(err);
  }
});

// Accept a batch ({ points | locations: [...] }), raw array, or single point object.
async function handleLocationIngest(req, res, next) {
  try {
    const { points, defaultVehicleId, defaultDriver } = extractPointsPayload(req.body);
    if (!points.length) return res.status(400).json({ error: "points must be a non-empty array" });

    const validPoints = [];
    const receivedAt = new Date().toISOString();

    for (const p of points) {
      if (!p || typeof p !== "object") continue;
      const rawVehicleId = p.vehicleId ?? p.vehicle_id ?? p.deviceId ?? defaultVehicleId;
      const vehicleId = typeof rawVehicleId === "string" ? rawVehicleId.trim() : "";
      const lat = parseFiniteNumber(p.lat ?? p.latitude);
      const lng = parseFiniteNumber(p.lng ?? p.lon ?? p.longitude);
      if (!vehicleId || lat === null || lng === null || lat < -90 || lat > 90 || lng < -180 || lng > 180) continue;

      const speed = p.speed == null || p.speed === "" ? 0 : parseFiniteNumber(p.speed);
      const accuracy = p.accuracy == null || p.accuracy === "" ? null : parseFiniteNumber(p.accuracy);
      const recordedAt = parseIsoTimestamp(p.recordedAt ?? p.recorded_at ?? p.timestamp);
      if (speed === null || speed < 0 || (accuracy !== null && accuracy < 0) || !recordedAt) continue;

      const rawClientId = p.clientId ?? p.client_id;
      const clientId = typeof rawClientId === "string" && rawClientId.trim() ? rawClientId.trim() : randomUUID();
      validPoints.push({
        clientId,
        vehicleId,
        driver: typeof p.driver === "string" && p.driver.trim() ? p.driver.trim() : defaultDriver,
        lat,
        lng,
        speed,
        accuracy,
        recordedAt,
        receivedAt
      });
    }

    const events = validPoints.length ? await db.ingestLocationBatch(validPoints) : [];
    for (const event of events) {
      io.emit("location:update", event);
    }

    console.log(`[GPS] received=${points.length} accepted=${events.length} skipped=${points.length - events.length}`);

    res.json({
      received: points.length,
      accepted: events.length,
      duplicatesOrInvalid: points.length - events.length
    });
  } catch (err) {
    next(err);
  }
}

app.post("/api/locations/batch", handleLocationIngest);
app.post("/api/locations", handleLocationIngest);

app.post("/api/vehicles/:id/status", async (req, res, next) => {
  try {
    const status = req.body && typeof req.body === "object" ? req.body.status : undefined;
    if (status !== "online" && status !== "offline") {
      return res.status(400).json({ error: "status must be 'online' or 'offline'" });
    }
    const vehicle = await db.updateVehicleStatus(req.params.id, status);
    if (!vehicle) return res.status(404).json({ error: "Vehicle not found" });
    io.emit("vehicle:status", vehicle);
    res.json(vehicle);
  } catch (err) {
    next(err);
  }
});

io.on("connection", async socket => {
  try {
    socket.emit("vehicles:snapshot", await db.getVehicles());
  } catch (err) {
    console.error("Failed to send vehicles snapshot:", err.message);
  }
});

app.use((err, _req, res, _next) => {
  console.error("Unhandled server error:", err);
  res.status(500).json({ error: "Internal server error" });
});

let tick = 0;
let simTimer = null;
let simInFlight = false;

async function start() {
  await db.initDb();

  // Simulated movement is disabled by default; enable explicitly with SIMULATE_MOVEMENT=true.
  if (process.env.SIMULATE_MOVEMENT === "true") {
    simTimer = setInterval(async () => {
      if (simInFlight) return;
      simInFlight = true;
      try {
        tick++;
        const events = await db.recordSimulatedTick(tick, randomUUID);
        for (const event of events) {
          io.emit("location:update", event);
        }
      } catch (err) {
        console.error("Simulation tick failed:", err.message);
      } finally {
        simInFlight = false;
      }
    }, 3000);
  }

  server.listen(PORT, HOST, () => console.log(`Transit tracker running at http://${HOST}:${PORT}`));
}

async function shutdown() {
  if (simTimer) clearInterval(simTimer);
  server.close(async () => {
    await db.closeDb();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

start().catch(err => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
