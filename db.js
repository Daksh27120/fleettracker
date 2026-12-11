const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const DEFAULT_DATABASE_URL = "postgres://transit:transit@localhost:5432/transit_fleet";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || DEFAULT_DATABASE_URL,
  ssl: process.env.PGSSLMODE === "require" ? { rejectUnauthorized: false } : undefined
});

function mapVehicleRow(row) {
  return {
    id: row.id,
    driver: row.driver,
    status: row.status,
    lat: row.lat,
    lng: row.lng,
    speed: row.speed,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

function mapLocationRow(row) {
  return {
    clientId: row.client_id,
    vehicleId: row.vehicle_id,
    lat: row.lat,
    lng: row.lng,
    speed: row.speed,
    accuracy: row.accuracy,
    recordedAt: new Date(row.recorded_at).toISOString(),
    receivedAt: new Date(row.received_at).toISOString()
  };
}

const INITIAL_VEHICLES = [
  { id: "BUS-101", driver: "Driver 1", status: "online", lat: 26.769201853397057, lng: 75.83967731890976, speed: 0, isSimulated: false }
];

/**
 * Applies the PostgreSQL schema and seeds the default single fleet vehicle if empty.
 */
async function initDb() {
  const schemaSql = fs.readFileSync(path.join(__dirname, "db", "schema.sql"), "utf8");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(schemaSql);

    const { rows } = await client.query("SELECT COUNT(*)::int AS count FROM vehicles");
    if (rows[0].count === 0) {
      for (const v of INITIAL_VEHICLES) {
        await client.query(
          `INSERT INTO vehicles (id, driver, status, lat, lng, speed, is_simulated, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
          [v.id, v.driver, v.status, v.lat, v.lng, v.speed, v.isSimulated]
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function healthCheck() {
  await pool.query("SELECT 1");
}

async function getVehicles() {
  const { rows } = await pool.query("SELECT * FROM vehicles ORDER BY id ASC");
  return rows.map(mapVehicleRow);
}

async function getVehicleLocations(vehicleId) {
  const { rows } = await pool.query(
    `SELECT client_id, vehicle_id, lat, lng, speed, accuracy, recorded_at, received_at
     FROM locations
     WHERE vehicle_id = $1
     ORDER BY recorded_at ASC, id ASC`,
    [vehicleId]
  );
  return rows.map(mapLocationRow);
}

/**
 * Persists a validated batch of GPS points idempotently inside a single transaction.
 * Only advances a vehicle's current coordinates when recordedAt is at least as recent as updated_at.
 */
async function ingestLocationBatch(validPoints) {
  const client = await pool.connect();
  const events = [];
  try {
    await client.query("BEGIN");

    for (const p of validPoints) {
      await client.query(
        `INSERT INTO vehicles (id, driver, status, lat, lng, speed, is_simulated, updated_at)
         VALUES ($1, $2, 'online', $3, $4, $5, FALSE, $6)
         ON CONFLICT (id) DO NOTHING`,
        [p.vehicleId, p.driver || "New driver", p.lat, p.lng, p.speed, p.recordedAt]
      );

      const inserted = await client.query(
        `INSERT INTO locations (client_id, vehicle_id, lat, lng, speed, accuracy, recorded_at, received_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (client_id) DO NOTHING
         RETURNING client_id, vehicle_id, lat, lng, speed, accuracy, recorded_at, received_at`,
        [p.clientId, p.vehicleId, p.lat, p.lng, p.speed, p.accuracy, p.recordedAt, p.receivedAt]
      );

      if (inserted.rowCount === 0) continue;

      const updatedVehicle = await client.query(
        `UPDATE vehicles
         SET status = 'online',
             driver = COALESCE($6, driver),
             lat = CASE WHEN updated_at IS NULL OR $4 >= updated_at THEN $1 ELSE lat END,
             lng = CASE WHEN updated_at IS NULL OR $4 >= updated_at THEN $2 ELSE lng END,
             speed = CASE WHEN updated_at IS NULL OR $4 >= updated_at THEN $3 ELSE speed END,
             updated_at = CASE WHEN updated_at IS NULL OR $4 >= updated_at THEN $4 ELSE updated_at END
         WHERE id = $5
         RETURNING *`,
        [p.lat, p.lng, p.speed, p.recordedAt, p.vehicleId, p.driver]
      );

      events.push({
        vehicle: mapVehicleRow(updatedVehicle.rows[0]),
        point: mapLocationRow(inserted.rows[0])
      });
    }

    await client.query("COMMIT");
    return events;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function updateVehicleStatus(id, status) {
  const { rows } = await pool.query(
    `UPDATE vehicles SET status = $2 WHERE id = $1 RETURNING *`,
    [id, status]
  );
  return rows.length ? mapVehicleRow(rows[0]) : null;
}

/**
 * Advances online simulated demo vehicles one step and persists their points.
 */
async function recordSimulatedTick(tick, generatePointId) {
  const client = await pool.connect();
  const events = [];
  try {
    await client.query("BEGIN");
    const { rows: simVehicles } = await client.query(
      `SELECT * FROM vehicles WHERE is_simulated = TRUE AND status = 'online' ORDER BY id ASC FOR UPDATE`
    );

    for (let i = 0; i < simVehicles.length; i++) {
      const v = simVehicles[i];
      const baseLat = Number.isFinite(v.lat) ? v.lat : 26.9124;
      const baseLng = Number.isFinite(v.lng) ? v.lng : 75.7873;
      const nextLat = baseLat + Math.sin(tick / 5 + i) * 0.00035;
      const nextLng = baseLng + Math.cos(tick / 6 + i) * 0.00035;
      const nextSpeed = Math.max(10, Math.round(25 + Math.sin(tick / 3 + i) * 12));
      const now = new Date().toISOString();

      const updatedVehicle = await client.query(
        `UPDATE vehicles
         SET lat = $2, lng = $3, speed = $4, updated_at = $5
         WHERE id = $1
         RETURNING *`,
        [v.id, nextLat, nextLng, nextSpeed, now]
      );

      const insertedPoint = await client.query(
        `INSERT INTO locations (client_id, vehicle_id, lat, lng, speed, accuracy, recorded_at, received_at)
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $6)
         RETURNING client_id, vehicle_id, lat, lng, speed, accuracy, recorded_at, received_at`,
        [generatePointId(), v.id, nextLat, nextLng, nextSpeed, now]
      );

      events.push({
        vehicle: mapVehicleRow(updatedVehicle.rows[0]),
        point: mapLocationRow(insertedPoint.rows[0])
      });
    }

    await client.query("COMMIT");
    return events;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function closeDb() {
  await pool.end();
}

module.exports = {
  initDb,
  healthCheck,
  getVehicles,
  getVehicleLocations,
  ingestLocationBatch,
  updateVehicleStatus,
  recordSimulatedTick,
  closeDb
};
