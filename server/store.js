"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { Pool } = require("pg");

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 3500,
      statement_timeout: 3000,
      query_timeout: 4000,
    })
  : null;
pool?.on("error", () => console.error("PostgreSQL idle connection failed"));

async function initialize() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(800804)");
    await client.query(
      await fs.readFile(path.join(__dirname, "migrations/001.sql"), "utf8"),
    );
    await client.query(
      "UPDATE toge_connections SET closed_at=now(),close_reason='server_restart' WHERE closed_at IS NULL",
    );
    await client.query(
      await fs.readFile(path.join(__dirname, "migrations/002.sql"), "utf8"),
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function audit(event, deviceId = null) {
  if (pool)
    await pool.query(
      "INSERT INTO toge_audit (event,device_id) VALUES ($1,$2)",
      [event, deviceId],
    );
}

async function register(device, control) {
  if (!pool) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const saved = await client.query(
      `INSERT INTO toge_devices
      (id,name,manufacturer,model,android_version,apk_version) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (id) DO UPDATE SET last_seen=now(),manufacturer=EXCLUDED.manufacturer,
       model=EXCLUDED.model,android_version=EXCLUDED.android_version,apk_version=EXCLUDED.apk_version
      RETURNING name`,
      [
        device.id,
        device.name,
        device.manufacturer,
        device.model,
        device.androidVersion,
        device.apkVersion,
      ],
    );
    const result = await client.query(
      `INSERT INTO toge_connections
      (device_id,control_permitted) VALUES ($1,$2) RETURNING id`,
      [device.id, control],
    );
    await client.query(
      "INSERT INTO toge_audit (event,device_id) VALUES ($1,$2)",
      ["device_enrolled", device.id],
    );
    await client.query("COMMIT");
    return { id: result.rows[0].id, name: saved.rows[0].name };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function disconnect(id, reason) {
  if (pool && id)
    await pool.query(
      `UPDATE toge_connections SET closed_at=now(),close_reason=$2
    WHERE id=$1 AND closed_at IS NULL`,
      [id, reason],
    );
}

async function list() {
  if (!pool) return { devices: [], connections: [], audit: [] };
  const [devices, connections, events] = await Promise.all([
    pool.query("SELECT * FROM toge_devices ORDER BY last_seen DESC LIMIT 100"),
    pool.query(`SELECT toge_connections.*,name FROM toge_connections JOIN toge_devices
      ON device_id=toge_devices.id ORDER BY opened_at DESC LIMIT 50`),
    pool.query(`SELECT occurred_at,event,name FROM toge_audit LEFT JOIN toge_devices
      ON device_id=toge_devices.id ORDER BY occurred_at DESC LIMIT 50`),
  ]);
  return {
    devices: devices.rows,
    connections: connections.rows,
    audit: events.rows,
  };
}

async function rename(id, name) {
  if (pool)
    await pool.query("UPDATE toge_devices SET name=$2 WHERE id=$1", [id, name]);
}

async function saveLogin(hash, expiresAt, previousHash) {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM toge_admin_sessions WHERE expires_at<=now() OR signature_hash=$1",
      [previousHash],
    );
    await client.query(
      "INSERT INTO toge_admin_sessions (signature_hash,expires_at) VALUES ($1,$2)",
      [hash, new Date(expiresAt)],
    );
    await client.query("INSERT INTO toge_audit (event) VALUES ('admin_login')");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function loadLogins() {
  if (!pool) return [];
  const rows = await pool.query(
    "SELECT signature_hash,expires_at FROM toge_admin_sessions WHERE expires_at>now() ORDER BY expires_at DESC LIMIT 1000",
  );
  return rows.rows.map((row) => [row.signature_hash, row.expires_at.getTime()]);
}

async function revokeLogin(hash) {
  if (!pool) return;
  await pool.query("DELETE FROM toge_admin_sessions WHERE signature_hash=$1", [
    hash,
  ]);
  await audit("admin_logout");
}

module.exports = {
  pool,
  initialize,
  saveLogin,
  loadLogins,
  revokeLogin,
  audit,
  register,
  disconnect,
  list,
  rename,
};
