delete process.env.DATABASE_URL;
process.env.ADMIN_ID = "test-admin";
process.env.ADMIN_PASSWORD = "test-password-123";
process.env.SESSION_SECRET = "test-secret-012345678901234567890123456789";
process.env.ENROLLMENT_KEY = "test-only-012345678901234567890123456789";
const { test } = require("node:test"),
  assert = require("node:assert/strict");
const { server } = require("../server/server");
test("session authorization, frames, command validation, revocation", async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const login = (password) =>
      fetch(base + "/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-TOGE-Request": "1" },
        body: JSON.stringify({ id: process.env.ADMIN_ID, password }),
      });
    assert.equal((await login("wrong")).status, 401);
    assert.match(await (await fetch(base)).text(), /Admin ID/);
    const l = await login(process.env.ADMIN_PASSWORD);
    assert.equal(l.status, 200);
    const cookie = l.headers.get("set-cookie").split(";")[0];
    assert.match(
      l.headers.get("set-cookie"),
      /HttpOnly; Secure; SameSite=Strict/,
    );
    assert.match(
      await (await fetch(base, { headers: { cookie } })).text(),
      /Perangkat Android/,
    );
    assert.equal(
      (await fetch(base + "/device", { redirect: "manual" })).status,
      302,
    );
    assert.match(
      await (await fetch(base + "/device", { headers: { cookie } })).text(),
      /device.js/,
    );
    const create = async (control) =>
      await (
        await fetch(base + "/api/session", {
          method: "POST",
          body: JSON.stringify({
            name: "Test",
            control,
            key: process.env.ENROLLMENT_KEY,
          }),
        })
      ).json();
    for (const control of [false, true]) {
      const denied = await fetch(base + "/api/session", {
        method: "POST",
        body: JSON.stringify({ control, key: "wrong" }),
      });
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, "ENROLLMENT_DENIED");
    }
    const health = await fetch(base + "/health");
    assert.equal((await health.json()).version, "4.2.0");
    const s = await create(true);
    const api = (part, token, method = "GET", body) =>
      fetch(base + "/api/session/" + s.id + "/" + part, {
        method,
        headers: { Authorization: "Bearer " + token, cookie },
        body,
      });
    assert.equal((await api("status", "bad")).status, 401);
    assert.equal(
      (
        await fetch(base + "/api/session/" + s.id + "/status", {
          headers: { Authorization: "Bearer " + s.operator },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await api(
          "frame",
          s.operator,
          "POST",
          Buffer.from([255, 216, 255, 217]),
        )
      ).status,
      405,
    );
    assert.equal(
      (await api("frame", s.device, "POST", Buffer.from([255, 216, 255, 217])))
        .status,
      200,
    );
    assert.equal(
      (await (await api("status", s.operator)).json()).frameCount,
      1,
    );
    assert.deepEqual(
      Buffer.from(await (await api("frame", s.operator)).arrayBuffer()),
      Buffer.from([255, 216, 255, 217]),
    );
    assert.equal(
      (
        await api(
          "commands",
          s.operator,
          "POST",
          JSON.stringify({ type: "tap", x: 2, y: 0 }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await api(
          "commands",
          s.operator,
          "POST",
          JSON.stringify({ type: "tap", x: 0.5, y: 0.5 }),
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await api(
          "readiness",
          s.device,
          "POST",
          JSON.stringify({ inputReady: true, darkFrame: true }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await api(
          "commands",
          s.operator,
          "POST",
          JSON.stringify({ type: "tap", x: 0.5, y: 0.5 }),
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await api(
          "readiness",
          s.device,
          "POST",
          JSON.stringify({ inputReady: true, darkFrame: false }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await api(
          "commands",
          s.operator,
          "POST",
          JSON.stringify({ type: "tap", x: 0.5, y: 0.5 }),
        )
      ).status,
      202,
    );
    assert.equal((await api("commands", s.device)).status, 200);
    assert.equal(
      (await (await api("commands", s.device)).json()).commands.length,
      0,
    );
    assert.equal((await api("stop", s.operator, "POST")).status, 405);
    assert.equal((await api("stop", s.device, "POST")).status, 200);
    assert.equal((await api("status", s.operator)).status, 401);
    const v = await create(false);
    assert.equal(
      (
        await fetch(base + "/api/session/" + v.id + "/commands", {
          method: "POST",
          headers: { Authorization: "Bearer " + v.operator, cookie },
          body: JSON.stringify({ type: "home" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + "/api/logout", {
          method: "POST",
          headers: { cookie, "X-TOGE-Request": "1" },
        })
      ).status,
      200,
    );
    assert.equal((await api("status", s.operator)).status, 401);
    assert.equal(
      (
        await fetch(base + "/api/session/" + v.id + "/status", {
          headers: { cookie, Authorization: "Bearer " + v.operator },
        })
      ).status,
      401,
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});
