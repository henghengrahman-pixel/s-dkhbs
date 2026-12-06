// Measures loopback capture-proxy transport using JPEG fixtures, without Android.
"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { setTimeout: wait } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");

Object.assign(process.env, {
  NODE_ENV: "test",
  ADMIN_ID: "bench",
  ADMIN_PASSWORD: "benchmark-test-only",
  SESSION_SECRET: "benchmark-only-00000000000000000000",
  ENROLLMENT_KEY: "benchmark-only-11111111111111111111",
});
delete process.env.DATABASE_URL;

const { server } = require("../server/server");
const jpg = readFileSync(process.argv[2]);

async function benchmark() {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, object, headers = {}) =>
    fetch(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(object),
    });
  const auth = await post(
    "/api/login",
    { id: process.env.ADMIN_ID, password: process.env.ADMIN_PASSWORD },
    { "X-TOGE-Request": "1" },
  );
  const cookie = auth.headers.get("set-cookie").split(";")[0];
  async function runDevice(index) {
    const enrollment = await post("/api/session", {
      key: process.env.ENROLLMENT_KEY,
      protocol: 4,
      name: "Benchmark " + index,
    });
    const session = await enrollment.json(),
      prefix = "/api/session/" + session.id;
    const abort = new AbortController();
    const stream = await fetch(base + prefix + "/stream", {
      headers: { cookie, Authorization: "Bearer " + session.operator },
      signal: abort.signal,
    });
    const reader = stream.body.getReader(),
      sent = new Map(),
      latency = [];
    let received = 0;
    const consume = (async () => {
      let pending = Buffer.alloc(0);
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          pending = Buffer.concat([pending, value]);
          while (pending.length >= 20) {
            const size = pending.readUInt32BE(0);
            if (pending.length < size + 20) break;
            if (size) {
              const sequence = pending.readUInt32BE(4);
              received++;
              if (sent.has(sequence))
                latency.push(performance.now() - sent.get(sequence));
            }
            pending = pending.subarray(size + 20);
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) throw error;
      }
    })();
    const transportHeaders = {
      Authorization: "Bearer " + session.device,
      "Content-Type": "image/jpeg",
      "X-TOGE-Orientation": "0",
    };
    const begin = performance.now();
    try {
      for (let i = 1; i <= 150; i++) {
        const remaining = i * 40 - (performance.now() - begin);
        if (remaining > 0) await wait(remaining);
        sent.set(i, performance.now());
        const response = await fetch(base + prefix + "/frame", {
          method: "POST",
          headers: transportHeaders,
          body: jpg,
        });
        assert.equal(response.status, 200);
        await response.json();
      }
      await wait(100);
      latency.sort((a, b) => a - b);
      return {
        device: index,
        fixtureBytes: jpg.length,
        sent: 150,
        received,
        fps: Number(
          (received / ((performance.now() - begin - 100) / 1000)).toFixed(2),
        ),
        p50Ms: Number(latency[Math.floor(latency.length * 0.5)].toFixed(2)),
        p95Ms: Number(latency[Math.floor(latency.length * 0.95)].toFixed(2)),
      };
    } finally {
      abort.abort();
      await consume;
    }
  }
  try {
    const devices = await Promise.all([runDevice(1), runDevice(2)]);
    console.log(JSON.stringify(devices, null, 2));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
benchmark().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
