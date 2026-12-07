"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

process.env.ADMIN_ID = "test-admin";
process.env.ADMIN_PASSWORD = "test-password-123";
process.env.SESSION_SECRET = "test-secret-012345678901234567890123456789";
process.env.ENROLLMENT_KEY = "test-only-012345678901234567890123456789";
const { server } = require("../server/server");
const store = require("../server/store");

test("inventory, V4 frame delivery, reconnect, commands, and revocation", async () => {
  if (store.pool) await store.initialize();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const json = (body, headers = {}) => ({
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const login = {
    id: process.env.ADMIN_ID,
    password: process.env.ADMIN_PASSWORD,
  };
  const credentials = { "X-TOGE-Request": "1" };
  const image = Buffer.from([255, 216, 8, 255, 217]);
  let reader;
  try {
    assert.equal((await fetch(base + "/api/inventory")).status, 401);
    assert.equal((await fetch(base + "/ready")).status, 200);
    assert.equal(
      (
        await fetch(
          base + "/api/login",
          json(login, { ...credentials, Origin: "https://foreign.invalid" }),
        )
      ).status,
      403,
    );
    const auth = await fetch(base + "/api/login", json(login, credentials));
    assert.equal(auth.status, 200);
    const cookie = auth.headers.get("set-cookie").split(";")[0];
    const installationId = randomUUID(),
      name = "Test " + installationId;
    const enroll = await fetch(
      base + "/api/session",
      json({
        key: process.env.ENROLLMENT_KEY,
        protocol: 4,
        rtc: true,
        rtcControl: true,
        control: true,
        installationId,
        name,
      }),
    );
    assert.equal(enroll.status, 201);
    const d = await enroll.json(),
      session = "/api/session/" + d.id + "/";
    const operator = { cookie, Authorization: "Bearer " + d.operator };
    const device = { Authorization: "Bearer " + d.device };
    const rtcUrl = base + session + "rtc";
    const offerId = randomUUID();
    const description = "v=0\r\ns=toge-test\r\n";
    assert.equal(
      (
        await fetch(rtcUrl, {
          headers: { Authorization: "Bearer " + d.operator },
        })
      ).status,
      401,
    );
    assert.equal(
      (await fetch(rtcUrl, json({ id: offerId, sdp: description }, device)))
        .status,
      409,
    );
    assert.equal(
      (await fetch(rtcUrl, json({ id: offerId, sdp: "invalid" }, operator)))
        .status,
      400,
    );
    assert.equal(
      (await fetch(rtcUrl, json({ id: offerId, sdp: description }, operator)))
        .status,
      200,
    );
    const offer = await (await fetch(rtcUrl, { headers: device })).json();
    assert.deepEqual(offer.signal, { id: offerId, sdp: description });
    const otherLogin = await fetch(
      base + "/api/login",
      json(login, credentials),
    );
    const otherCookie = otherLogin.headers.get("set-cookie").split(";")[0];
    assert.equal(
      (await fetch(rtcUrl, { headers: { ...operator, cookie: otherCookie } }))
        .status,
      409,
    );
    assert.equal(
      (await fetch(rtcUrl, json({ id: offerId, sdp: description }, device)))
        .status,
      200,
    );
    const answer = await (await fetch(rtcUrl, { headers: operator })).json();
    assert.deepEqual(answer.signal, { id: offerId, sdp: description });
    assert.equal(d.rtcControl, true);
    const rtcMetrics = {
      id: offerId,
      epoch: 1,
      peerEpoch: 1,
      orientation: 0,
      width: 480,
      height: 960,
      ageMs: 10,
      inputReady: true,
      dark: false,
      sequence: 10,
      submitted: 10,
      encoded: 9,
      bytes: 1200,
      jpeg: 0,
      ice: "completed",
    };
    const endpoint = (action) => base + session + action;
    const postMetrics = (metrics, headers = device) =>
      fetch(endpoint("rtc-metrics"), json(metrics, headers));
    const rtcTap = () => ({
      id: randomUUID(),
      rtcId: offerId,
      epoch: 1,
      orientation: 0,
      type: "tap",
      x: 0.2,
      y: 0.7,
    });
    const postTap = (command, headers = operator) =>
      fetch(endpoint("commands"), json(command, headers));
    const receive = async () =>
      (await (await fetch(endpoint("commands"), { headers: device })).json())
        .commands;
    const feedback = () =>
      fetch(rtcUrl + "?view=" + offerId, { headers: operator });
    assert.equal((await postMetrics(rtcMetrics, operator)).status, 405);
    assert.equal((await postMetrics(rtcMetrics)).status, 200);
    assert.equal((await postTap(rtcTap())).status, 409);
    assert.equal((await feedback()).status, 200);
    assert.equal(
      (await (await fetch(rtcUrl, { headers: device })).json()).viewerRendering,
      true,
    );
    assert.equal(
      (await postTap(rtcTap(), { ...operator, cookie: otherCookie })).status,
      409,
    );
    const taps = Array.from({ length: 20 }, rtcTap);
    for (const command of taps)
      assert.equal((await postTap(command)).status, 202);
    assert.equal((await postTap(taps[0])).status, 409);
    for (const command of taps) {
      assert.deepEqual(await receive(), [command]);
      assert.equal(
        (
          await fetch(
            endpoint("result"),
            json(
              {
                id: command.id,
                ok: true,
                executionMs: 42,
              },
              device,
            ),
          )
        ).status,
        200,
      );
      const result = await (
        await fetch(endpoint("result?id=" + command.id), {
          headers: operator,
        })
      ).json();
      assert.deepEqual(result, { state: "executed", executionMs: 42 });
    }
    assert.deepEqual(await receive(), []);
    assert.equal(
      (await postMetrics({ ...rtcMetrics, ageMs: 1200 })).status,
      200,
    );
    assert.equal((await postTap(rtcTap())).status, 409);
    assert.equal(
      (await postMetrics({ ...rtcMetrics, dark: true })).status,
      200,
    );
    assert.equal((await postTap(rtcTap())).status, 409);
    assert.equal((await postMetrics({ ...rtcMetrics, epoch: 2 })).status, 200);
    assert.equal((await postTap(rtcTap())).status, 409);

    const upload = (orientation, dark = false, sequence) =>
      fetch(base + session + "frame", {
        method: "POST",
        headers: {
          ...device,
          "Content-Type": "image/jpeg",
          "X-TOGE-Ready": "1",
          "X-TOGE-Dark": dark ? "1" : "0",
          "X-TOGE-Orientation": String(orientation),
          ...(sequence === undefined
            ? {}
            : { "X-TOGE-Capture-Seq": String(sequence) }),
        },
        body: image,
      });
    assert.equal((await upload(5)).status, 400);
    assert.equal((await upload(0)).status, 200);
    const subscribe = () =>
      fetch(base + session + "stream", { headers: operator });
    const readFirst = async (response) => {
      assert.equal(response.status, 200);
      reader = response.body.getReader();
      let collected = Buffer.alloc(0);
      while (collected.length < 25) {
        const part = await reader.read();
        assert.equal(part.done, false);
        collected = Buffer.concat([collected, part.value]);
      }
      assert.equal(collected.readUInt32BE(0), image.length);
      assert.deepEqual(collected.subarray(20, 25), image);
      return collected.readUInt32BE(4);
    };
    assert.equal(await readFirst(await subscribe()), 1);
    assert.equal((await subscribe()).status, 409);
    await reader.cancel();
    reader = null;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await readFirst(await subscribe()), 1);
    const command = {
      id: randomUUID(),
      type: "tap",
      x: 0.5,
      y: 0.5,
      frame: 1,
      orientation: 0,
    };
    const submit = (value) =>
      fetch(base + session + "commands", json(value, operator));
    assert.equal((await submit(command)).status, 202);
    assert.equal((await submit(command)).status, 409);
    const commands = await (
      await fetch(base + session + "commands", { headers: device })
    ).json();
    assert.equal(commands.commands[0].id, command.id);
    assert.equal(
      (
        await fetch(
          base + session + "result",
          json({ id: command.id, ok: true }, device),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await (
          await fetch(base + session + "result?id=" + command.id, {
            headers: operator,
          })
        ).json()
      ).state,
      "executed",
    );
    assert.equal((await upload(1)).status, 200);
    assert.equal((await submit({ ...command, id: randomUUID() })).status, 409);
    assert.equal((await upload(1, true)).status, 200);
    assert.equal(
      (await submit({ ...command, id: randomUUID(), frame: 3, orientation: 1 }))
        .status,
      409,
    );
    assert.equal(d.parallelFrames, 2);
    assert.equal((await upload(1, false, 10)).status, 200);
    assert.equal((await (await upload(0, true, 9)).json()).dropped, true);
    assert.equal((await upload(1, false, 0)).status, 400);
    const current = await fetch(base + session + "frame", {
      headers: operator,
    });
    assert.equal(current.headers.get("X-TOGE-Frame"), "4");
    assert.equal(current.headers.get("X-TOGE-Orientation"), "1");
    assert.equal(current.headers.get("X-TOGE-Dark"), "0");
    await current.arrayBuffer();
    assert.equal(
      (
        await fetch(
          base + session + "rename",
          json(
            { name: "Renamed " + installationId },
            { ...operator, ...credentials },
          ),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(
          base + session + "stop",
          json({}, { ...operator, ...credentials }),
        )
      ).status,
      200,
    );
    assert.equal(
      (await fetch(base + session + "status", { headers: operator })).status,
      401,
    );
    if (store.pool) {
      const { devices, connections, audit } = await (
        await fetch(base + "/api/inventory", { headers: { cookie } })
      ).json();
      assert.ok(
        devices.some(
          (device) =>
            device.id === installationId &&
            device.name.startsWith("Renamed") &&
            !device.online,
        ),
      );
      assert.ok(
        connections.some(
          (entry) =>
            entry.device_id === installationId &&
            entry.close_reason === "admin_revoked",
        ),
      );
      assert.ok(audit.some((entry) => entry.event === "admin_revoked"));
    }
  } finally {
    if (reader) await reader.cancel().catch(() => {});
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await store.pool?.end();
  }
});
