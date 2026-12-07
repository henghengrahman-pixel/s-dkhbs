"use strict";
const http = require("node:http"),
  crypto = require("node:crypto"),
  fs = require("node:fs"),
  path = require("node:path");
const store = require("./store");
const sessions = new Map(),
  logins = new Map();
const VERSION = "4.2.1";
function enrollmentLog(result, mode) {
  console.info(
    JSON.stringify({ event: "enrollment", result, mode, version: VERSION }),
  );
}
const attempts = new Map();
const digest = (v) => crypto.createHash("sha256").update(String(v)).digest();
const equal = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));
function configured() {
  return (
    !!process.env.ADMIN_ID &&
    (process.env.ADMIN_PASSWORD || "").length >= 12 &&
    (process.env.SESSION_SECRET || "").length >= 32 &&
    (process.env.ENROLLMENT_KEY || "").length >= 32
  );
}
function loginToken(req) {
  return (req.headers.cookie || "").match(
    /(?:^|;\s*)toge_session=([a-f0-9]{64}\.[a-f0-9]{64})(?:;|$)/,
  )?.[1];
}
function signature(id) {
  return crypto
    .createHmac("sha256", process.env.SESSION_SECRET || "")
    .update(id)
    .digest("hex");
}
function loginHash(req) {
  return digest(loginToken(req)).toString("hex");
}
function authenticated(req) {
  if (!configured()) return false;
  const token = loginToken(req);
  if (!token) return false;
  const [id, sig] = token.split(".");
  return (
    equal(sig, signature(id)) &&
    (logins.get(digest(token).toString("hex")) || 0) > Date.now()
  );
}
function cookie(value, age) {
  return `toge_session=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;
}
const enrollmentAttempts = new Map();
function allowEnrollment(req) {
  const now = Date.now();
  for (const [ip, bucket] of enrollmentAttempts)
    if (bucket.until <= now) enrollmentAttempts.delete(ip);
  const ip = req.socket.remoteAddress;
  const bucket = enrollmentAttempts.get(ip) || { until: now + 60000, count: 0 };
  if (enrollmentAttempts.size >= 1000 && !enrollmentAttempts.has(ip))
    return false;
  enrollmentAttempts.set(ip, bucket);
  return ++bucket.count <= 60;
}
function allowedAttempt() {
  const now = Date.now();
  const bucket = Math.floor(now / 60000);
  const n = attempts.get(bucket) || 0;
  attempts.clear();
  attempts.set(bucket, n + 1);
  return n < 30;
}

const random = () => crypto.randomBytes(32).toString("hex");
const TTL = 120000,
  MAX = 3600000,
  FRESH = 2500;
function removeSession(id, reason = "expired") {
  const session = sessions.get(id);
  sessions.delete(id);
  if (session?.viewer) session.viewer.end();
  session?.snapshotWaiter?.();
  if (session?.connectionId)
    track(store.disconnect(session.connectionId, reason));
}
const pendingWrites = new Set();
function track(operation) {
  if (pendingWrites.size >= 200)
    console.error("Audit writes above expected concurrency");
  const handled = operation.catch(() =>
    console.error("PostgreSQL background operation failed"),
  );
  pendingWrites.add(handled);
  handled.finally(() => pendingWrites.delete(handled));
}
function clean(value, fallback = "") {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, 80)
    : fallback;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
let pendingEnrollments = 0;
function publish(session) {
  session.snapshotWaiter?.();
  const viewer = session.viewer;
  if (!viewer || viewer.destroyed || viewer.writableNeedDrain || !session.frame)
    return;
  const prefix = Buffer.alloc(20);
  prefix.writeUInt32BE(session.frame.length, 0);
  prefix.writeUInt32BE(session.frameCount, 4);
  prefix.writeUInt32BE(session.darkFrame ? 1 : 0, 8);
  prefix.writeUInt32BE(Date.now() - session.frameAt, 12);
  prefix.writeUInt32BE(session.orientation || 0, 16);
  viewer.cork();
  viewer.write(prefix);
  viewer.write(session.frame);
  viewer.uncork();
}
function rtcIceServers() {
  if (!process.env.TOGE_ICE_SERVERS) return [];
  try {
    const servers = JSON.parse(process.env.TOGE_ICE_SERVERS);
    if (!Array.isArray(servers) || servers.length > 8) return [];
    return servers.flatMap(({ urls, username, credential } = {}) => {
      const list = Array.isArray(urls) ? urls : [urls];
      if (
        !list.length ||
        list.length > 8 ||
        !list.every(
          (url) =>
            typeof url === "string" &&
            /^(stun|stuns|turn|turns):[^\s]+$/.test(url) &&
            url.length < 512,
        )
      )
        return [];
      return [
        {
          urls: list,
          ...(typeof username === "string" ? { username } : {}),
          ...(typeof credential === "string" ? { credential } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}
function iceDiagnostics() {
  const servers = rtcIceServers();
  return {
    configured: !!process.env.TOGE_ICE_SERVERS,
    entries: servers.length,
    relay: servers.some(
      (s) =>
        !!s.username &&
        !!s.credential &&
        s.urls.some((url) => /^turns?:/.test(url)),
    ),
  };
}
function saveResult(session, id, result) {
  if (session.results.size >= 64)
    session.results.delete(session.results.keys().next().value);
  session.results.set(id, result);
}
function prune() {
  const now = Date.now();
  for (const [k, expiry] of logins) if (expiry <= now) logins.delete(k);
  for (const [k, s] of sessions)
    if (now - s.seen > TTL || now - s.created > MAX) removeSession(k);
}
const timer = setInterval(prune, 10000);
timer.unref();
function send(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(obj));
}
async function body(req, max) {
  let n = 0;
  const chunks = [];
  try {
    if (Number(req.headers["content-length"]) > max)
      throw Object.assign(new Error("Payload too large"), { status: 413 });
    for await (const b of req.iterator({ destroyOnReturn: false })) {
      n += b.length;
      if (n > max)
        throw Object.assign(new Error("Payload too large"), { status: 413 });
      chunks.push(b);
    }
    return Buffer.concat(chunks, n);
  } catch (error) {
    req.resume();
    throw error;
  }
}
function json(b) {
  try {
    return JSON.parse(b.toString());
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}
function bearer(req) {
  return (req.headers.authorization || "").match(
    /^Bearer ([a-f0-9]{64})$/,
  )?.[1];
}
function valid(c) {
  if (!c || typeof c !== "object") return false;
  if (c.type === "doubleTap")
    return [c.x, c.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1);
  if (
    c.duration !== undefined &&
    (!Number.isInteger(c.duration) || c.duration < 50 || c.duration > 1500)
  )
    return false;
  const xy = (v) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
  return (
    (c.type === "tap" && xy(c.x) && xy(c.y)) ||
    (c.type === "swipe" && [c.x, c.y, c.x2, c.y2].every(xy)) ||
    ["back", "home", "recent"].includes(c.type) ||
    (c.type === "text" &&
      typeof c.text === "string" &&
      c.text.length > 0 &&
      c.text.length <= 300)
  );
}
const server = http.createServer(async (req, res) => {
  try {
    res.setHeader("X-TOGE-Version", VERSION);
    if (process.env.NODE_ENV === "production")
      res.setHeader("Strict-Transport-Security", "max-age=31536000");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' blob:; connect-src 'self'; media-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    );
    if (
      req.method === "POST" &&
      req.headers.origin &&
      req.headers.origin !==
        (process.env.PUBLIC_ORIGIN ||
          "https://toge8008-production.up.railway.app") &&
      !(
        process.env.NODE_ENV !== "production" &&
        req.headers.origin === "http://" + req.headers.host
      )
    )
      return send(res, 403, { error: "Origin denied", code: "ORIGIN_DENIED" });
    const u = new URL(req.url, "http://localhost"),
      p = u.pathname,
      m = req.method;
    prune();
    if (
      m === "GET" &&
      [
        "/",
        "/app.js",
        "/style.css",
        "/login.js",
        "/device",
        "/device.js",
      ].includes(p)
    ) {
      if (p === "/device" && !authenticated(req)) {
        res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
        return res.end();
      }
      const f =
        p === "/device"
          ? "device.html"
          : p === "/"
            ? authenticated(req)
              ? "index.html"
              : "login.html"
            : p.slice(1);
      res.writeHead(200, {
        "Content-Type": f.endsWith(".js")
          ? "text/javascript"
          : f.endsWith(".css")
            ? "text/css"
            : "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return res.end(fs.readFileSync(path.join(__dirname, "public", f)));
    }
    if (m === "GET" && p === "/ready") {
      if (
        !configured() ||
        (process.env.NODE_ENV === "production" && !store.pool)
      )
        return send(res, 503, { ok: false });
      try {
        if (store.pool) await store.pool.query("SELECT 1");
        return send(res, 200, { ok: true });
      } catch {
        return send(res, 503, { ok: false });
      }
    }
    if (m === "GET" && p === "/api/inventory") {
      if (!authenticated(req))
        return send(res, 401, { error: "Login required" });
      const inventory = await store.list();
      if (!authenticated(req))
        return send(res, 401, { error: "Login required" });
      const active = new Set(
        [...sessions.values()]
          .filter((s) => Date.now() - s.seen < 15000)
          .map((s) => s.deviceId),
      );
      inventory.devices = inventory.devices.map((d) => ({
        ...d,
        online: active.has(d.id),
      }));
      return send(res, 200, inventory);
    }
    if (m === "GET" && p === "/health")
      return send(res, configured() ? 200 : 503, {
        ok: configured(),
        version: VERSION,
        ice: iceDiagnostics(),
      });
    if (m === "POST" && p === "/api/login") {
      if (!configured())
        return send(res, 503, { error: "Admin ENV belum lengkap" });
      if (
        req.headers["content-type"] !== "application/json" ||
        req.headers["x-toge-request"] !== "1"
      )
        return send(res, 400, { error: "Invalid request" });
      if (!allowedAttempt())
        return send(res, 429, {
          error: "Terlalu banyak percobaan. Coba lagi nanti.",
        });
      const d = json(await body(req, 2048));
      if (!d || typeof d.id !== "string" || typeof d.password !== "string")
        return send(res, 400, { error: "Invalid credentials" });
      const idOk = equal(d.id, process.env.ADMIN_ID),
        passOk = equal(d.password, process.env.ADMIN_PASSWORD);
      if (!idOk || !passOk)
        return send(res, 401, { error: "ID atau password salah" });
      const old = authenticated(req) ? loginHash(req) : null;
      if (!old && logins.size >= 1000)
        return send(res, 503, { error: "Capacity" });
      const id = random(),
        token = id + "." + signature(id),
        hash = digest(token).toString("hex");
      const expiry = Date.now() + 28800000;
      await store.saveLogin(hash, expiry, old);
      if (old) logins.delete(old);
      logins.set(hash, expiry);
      res.setHeader("Set-Cookie", cookie(token, 28800));
      return send(res, 200, { ok: true });
    }
    if (m === "POST" && p === "/api/logout") {
      if (req.headers["x-toge-request"] !== "1")
        return send(res, 400, { error: "Invalid request" });
      if (authenticated(req)) {
        const hash = loginHash(req);
        logins.delete(hash);
        await store.revokeLogin(hash);
      }
      res.setHeader("Set-Cookie", cookie("", 0));
      return send(res, 200, { ok: true });
    }

    if (m === "POST" && p === "/api/session") {
      if (!allowEnrollment(req))
        return send(res, 429, { error: "Enrollment rate limited" });
      const data = json(await body(req, 2048));
      const key = process.env.ENROLLMENT_KEY;
      const mode = data?.control === true ? "control" : "view";
      if (!key || key.length < 32) {
        enrollmentLog("not_configured", mode);
        return send(res, 503, {
          error: "Enrollment not configured",
          code: "ENROLLMENT_NOT_CONFIGURED",
        });
      }
      if (!data || typeof data.key !== "string" || !equal(data.key, key)) {
        enrollmentLog("denied", mode);
        return send(res, 403, {
          error: "Enrollment denied",
          code: "ENROLLMENT_DENIED",
        });
      }
      if (sessions.size + pendingEnrollments >= 100) {
        enrollmentLog("capacity", mode);
        return send(res, 503, { error: "Capacity", code: "CAPACITY" });
      }
      const id = random(),
        device = random(),
        operator = random();
      const metadata = {
        id:
          typeof data.installationId === "string" &&
          UUID.test(data.installationId)
            ? data.installationId
            : crypto.randomUUID(),
        name: clean(data.name, "Android"),
        manufacturer: clean(data.manufacturer),
        model: clean(data.model),
        androidVersion: clean(data.androidVersion),
        apkVersion: clean(data.apkVersion),
      };
      let registration;
      pendingEnrollments++;
      try {
        registration = await store.register(metadata, mode === "control");
      } finally {
        pendingEnrollments--;
      }
      sessions.set(id, {
        device,
        operator,
        name: registration?.name || metadata.name,
        deviceId: metadata.id,
        connectionId: registration?.id,
        metadata,
        created: Date.now(),
        seen: Date.now(),
        frame: null,
        frameAt: 0,
        frameCount: 0,
        inputReady: false,
        darkFrame: false,
        readyAt: 0,
        commands: [],
        control: mode === "control",
        protocol: data.protocol === 4 ? 4 : 3,
        rtcEnabled: data.rtc === true && data.protocol === 4,
        rtcControl:
          data.rtcControl === true && data.rtc === true && data.protocol === 4,
        viewer: null,
        results: new Map(),
        commandIds: new Set(),
        fps: 0,
        qualityLimit:
          data.rtcControl === true && data.rtc === true && data.protocol === 4
            ? 480
            : 1080,
        uploadRttMs: null,
        battery: null,
        bytesPerSecond: 0,
      });
      enrollmentLog("accepted", mode);
      return send(res, 201, {
        id,
        device,
        operator,
        parallelFrames: 2,
        rtcControl:
          data.rtcControl === true && data.rtc === true && data.protocol === 4,
        rtc: data.rtc === true && data.protocol === 4,
      });
    }

    const match = p.match(
      /^\/api\/session\/([a-f0-9]{64})\/(frame|commands|status|stop|readiness|stream|result|rename|quality|rtc|rtc-metrics)$/,
    );
    if (!match) return send(res, 404, { error: "Not found" });
    const s = sessions.get(match[1]),
      token = bearer(req),
      action = match[2];
    if (!s || !token || (token !== s.device && token !== s.operator))
      return send(res, 401, { error: "Session unavailable" });
    const isDevice = token === s.device;
    if (!isDevice && !authenticated(req))
      return send(res, 401, { error: "Login required" });
    if (isDevice) s.seen = Date.now();
    if (action === "rtc") {
      if (!s.rtcEnabled) return send(res, 404, { error: "WebRTC unavailable" });
      const login = isDevice ? null : loginHash(req);
      if (
        s.rtc &&
        (Date.now() - s.rtc.seen > 15000 ||
          (logins.get(s.rtc.login) || 0) <= Date.now())
      )
        s.rtc = null;
      if (s.rtc && !isDevice && login !== s.rtc.login)
        return send(res, 409, { error: "Video already in use" });
      if (m === "GET") {
        if (!isDevice && s.rtc) {
          s.rtc.seen = Date.now();
          if (u.searchParams.get("view") === s.rtc.id)
            s.rtc.renderedAt = Date.now();
        }
        return send(res, 200, {
          iceServers: rtcIceServers(),
          iceConfig: iceDiagnostics(),
          ...(isDevice && s.rtc
            ? {
                viewerRendering: Date.now() - (s.rtc.renderedAt || 0) < 1200,
              }
            : {}),
          signal: s.rtc
            ? {
                id: s.rtc.id,
                ...(s.rtc.relay ? { relay: true } : {}),
                sdp: isDevice ? s.rtc.offer : s.rtc.answer,
              }
            : null,
        });
      }
      if (m === "POST") {
        const signal = json(await body(req, 96000));
        if (
          !signal ||
          !UUID.test(signal.id || "") ||
          typeof signal.sdp !== "string" ||
          signal.sdp.length > 64000 ||
          !signal.sdp.startsWith("v=0")
        )
          return send(res, 400, { error: "Invalid video signal" });
        if (sessions.get(match[1]) !== s || (!isDevice && !authenticated(req)))
          return send(res, 401, { error: "Session unavailable" });
        if (isDevice) {
          if (!s.rtc || signal.id !== s.rtc.id)
            return send(res, 409, { error: "Video offer superseded" });
          s.rtc.answer = signal.sdp;
        } else {
          if (
            s.rtc &&
            (s.rtc.login !== login || Date.now() - s.rtc.created < 1500)
          )
            return send(res, 409, { error: "Video already in use" });
          const now = Date.now();
          s.rtc = {
            id: signal.id,
            offer: signal.sdp,
            relay: signal.relay === true,
            login,
            seen: now,
            created: now,
          };
        }
        return send(res, 200, { ok: true });
      }
      return send(res, 405, { error: "Not allowed" });
    }

    if (
      action === "stop" &&
      m === "POST" &&
      (isDevice || req.headers["x-toge-request"] === "1")
    ) {
      removeSession(match[1], isDevice ? "device_stop" : "admin_revoked");
      if (store.pool)
        await store.audit(
          isDevice ? "device_stop" : "admin_revoked",
          s.deviceId,
        );
      return send(res, 200, { ok: true });
    }
    if (
      action === "rename" &&
      m === "POST" &&
      !isDevice &&
      req.headers["x-toge-request"] === "1"
    ) {
      const value = json(await body(req, 512));
      const name = clean(value?.name);
      if (!name) return send(res, 400, { error: "Name required" });
      if (!authenticated(req) || sessions.get(match[1]) !== s)
        return send(res, 401, { error: "Session unavailable" });
      await store.rename(s.deviceId, name);
      for (const device of sessions.values())
        if (device.deviceId === s.deviceId) device.name = name;
      if (store.pool) await store.audit("device_renamed", s.deviceId);
      return send(res, 200, { ok: true, name });
    }
    if (action === "rtc-metrics" && m === "POST" && isDevice && s.rtcControl) {
      const d = json(await body(req, 2048));
      const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
      if (
        !d ||
        !UUID.test(d.id || "") ||
        !validCount(d.epoch) ||
        !validCount(d.peerEpoch) ||
        !validCount(d.sequence) ||
        ![0, 1, 2, 3].includes(d.orientation) ||
        !validCount(d.width) ||
        !validCount(d.height) ||
        d.width > 8192 ||
        d.height > 8192 ||
        !validCount(d.ageMs) ||
        typeof d.inputReady !== "boolean" ||
        typeof d.dark !== "boolean" ||
        !validCount(d.submitted) ||
        !validCount(d.encoded) ||
        !validCount(d.bytes) ||
        !validCount(d.jpeg) ||
        ![
          "new",
          "checking",
          "connected",
          "completed",
          "disconnected",
          "failed",
          "closed",
        ].includes(d.ice)
      ) {
        return send(res, 400, { error: "Invalid capture metrics" });
      }
      if (sessions.get(match[1]) !== s)
        return send(res, 401, { error: "Session unavailable" });
      if (s.rtc?.id !== d.id)
        return send(res, 409, { error: "Video offer superseded" });
      if (
        s.rtc.capture &&
        (d.epoch < s.rtc.capture.epoch || d.sequence < s.rtc.capture.sequence)
      )
        return send(res, 409, { error: "Capture metrics superseded" });
      s.rtc.capture = { ...d, at: Date.now() };
      return send(res, 200, { ok: true, qualityLimit: s.qualityLimit });
    }
    const rtcReady = (login, command) => {
      const rtc = s.rtc;
      const capture = rtc?.capture;
      return !!(
        s.control &&
        s.rtcControl &&
        rtc?.login === login &&
        rtc.id === command.rtcId &&
        capture &&
        Date.now() - (rtc.renderedAt || 0) < 1200 &&
        Date.now() - capture.at + capture.ageMs < 1000 &&
        capture.inputReady &&
        !capture.dark &&
        capture.epoch === capture.peerEpoch &&
        command.epoch === capture.epoch &&
        command.orientation === capture.orientation
      );
    };
    const ready = () =>
      s.control &&
      s.inputReady &&
      !s.darkFrame &&
      Date.now() - s.readyAt < FRESH &&
      Date.now() - s.frameAt < FRESH;
    if (action === "readiness" && m === "POST" && isDevice) {
      const d = json(await body(req, 512));
      if (
        !d ||
        typeof d.inputReady !== "boolean" ||
        typeof d.darkFrame !== "boolean"
      )
        return send(res, 400, { error: "Invalid readiness" });
      s.darkFrame = d.darkFrame;
      s.inputReady = s.control && d.inputReady && !d.darkFrame;
      s.readyAt = Date.now();
      if (!s.inputReady)
        s.commands = s.commands.filter((entry) => entry.command.rtcId);
      return send(res, 200, { ok: true });
    }
    if (
      action === "quality" &&
      m === "POST" &&
      !isDevice &&
      req.headers["x-toge-request"] === "1"
    ) {
      const limit = json(await body(req, 512))?.limit;
      if (![480, 720, 1080].includes(limit))
        return send(res, 400, { error: "Invalid quality limit" });
      if (!authenticated(req) || sessions.get(match[1]) !== s)
        return send(res, 401, { error: "Session unavailable" });
      if (s.protocol !== 4) return send(res, 409, { error: "APK V4 required" });
      s.qualityLimit = limit;
      return send(res, 200, { ok: true, limit });
    }
    if (action === "status" && m === "GET")
      return send(res, 200, {
        name: s.name,
        metadata: {
          manufacturer: s.metadata.manufacturer,
          model: s.metadata.model,
          androidVersion: s.metadata.androidVersion,
          apkVersion: s.metadata.apkVersion,
        },
        control: s.control,
        inputReady: ready(),
        darkFrame: s.darkFrame,
        online: Date.now() - s.seen < 15000,
        hasFrame: !!s.frame && Date.now() - s.frameAt < FRESH,
        protocol: s.protocol,
        rtc: s.rtcEnabled,
        rtcControl: s.rtcControl,
        rtcIceConfig: s.rtcEnabled ? iceDiagnostics() : null,
        rtcCapture:
          s.rtc?.login === loginHash(req) && s.rtc.capture
            ? {
                ...s.rtc.capture,
                ageMs: s.rtc.capture.ageMs + Date.now() - s.rtc.capture.at,
              }
            : null,
        fps: s.fps,
        battery: s.battery,
        uploadRttMs: s.uploadRttMs,
        qualityLimit: s.qualityLimit,
        bitrate: s.bytesPerSecond * 8,
        frameCount: s.frameCount,
        frameAgeMs: s.frameAt ? Date.now() - s.frameAt : null,
      });
    if (action === "frame" && m === "POST" && isDevice) {
      const b = await body(req, 1500000);
      if (
        b.length < 4 ||
        b[0] !== 255 ||
        b[1] !== 216 ||
        b.at(-2) !== 255 ||
        b.at(-1) !== 217
      )
        return send(res, 400, { error: "Invalid JPEG" });
      if (sessions.get(match[1]) !== s)
        return send(res, 401, { error: "Session unavailable" });
      const orientation = Number(req.headers["x-toge-orientation"]);
      if (
        s.protocol === 4 &&
        (!Number.isSafeInteger(orientation) ||
          orientation < 0 ||
          orientation > 3)
      )
        return send(res, 400, { error: "Invalid orientation" });
      const seq = req.headers["x-toge-capture-seq"];
      if (seq !== undefined || s.captureSequence !== undefined) {
        const number = Number(seq);
        if (!Number.isSafeInteger(number) || number < 1)
          return send(res, 400, { error: "Invalid capture sequence" });
        if (number <= (s.captureSequence || 0))
          return send(res, 200, {
            ok: true,
            dropped: true,
            qualityLimit: s.qualityLimit,
          });
        s.captureSequence = number;
      }
      const now = Date.now(),
        delta = now - s.frameAt;
      if (s.frameAt && delta > 0) {
        s.fps = Math.round(s.fps * 0.8 + Math.min(60, 1000 / delta) * 0.2);
        s.bytesPerSecond = Math.round(
          s.bytesPerSecond * 0.8 + ((b.length * 1000) / delta) * 0.2,
        );
      }
      s.frame = b;
      const captureAge = Number(req.headers["x-toge-capture-age"] ?? 0);
      s.frameAt =
        now -
        (Number.isInteger(captureAge) && captureAge >= 0
          ? Math.min(captureAge, FRESH)
          : FRESH);
      s.frameCount++;
      if (s.protocol === 4) {
        if (s.orientation !== orientation)
          s.commands = s.commands.filter((entry) => entry.command.rtcId);
        s.orientation = orientation;
        const uploadRttMs = Number(req.headers["x-toge-upload-rtt"]);
        const battery = Number(req.headers["x-toge-battery"]);
        if (
          Number.isInteger(uploadRttMs) &&
          uploadRttMs >= 0 &&
          uploadRttMs <= 30000
        )
          s.uploadRttMs = uploadRttMs;
        if (Number.isInteger(battery) && battery >= 0 && battery <= 100)
          s.battery = battery;
        s.darkFrame = req.headers["x-toge-dark"] === "1";
        s.inputReady =
          s.control && !s.darkFrame && req.headers["x-toge-ready"] === "1";
        s.readyAt = now;
        if (!s.inputReady)
          s.commands = s.commands.filter((entry) => entry.command.rtcId);
      }
      publish(s);
      return send(res, 200, { ok: true, qualityLimit: s.qualityLimit });
    }
    const snapshotActive = () => s.snapshotViewer?.until > Date.now();
    const canView = (hash) =>
      s.viewer
        ? s.viewerLogin === hash
        : snapshotActive() && s.snapshotViewer.login === hash;
    if (action === "frame" && m === "GET" && !isDevice) {
      const started = Date.now();
      const login = loginHash(req);
      const snapshot = req.headers["x-toge-snapshot"] === "1";
      const after = u.searchParams.get("after");
      const authorizeViewer = () =>
        !(s.viewer || snapshotActive()) || canView(login);
      const hasNewFrame = () =>
        s.frame &&
        Date.now() - s.frameAt < FRESH &&
        after !== String(s.frameCount);
      if (snapshot && !authorizeViewer())
        return send(res, 409, { code: "VIEWER_ACTIVE" });
      if (
        snapshot &&
        !hasNewFrame() &&
        u.searchParams.get("wait") === "1" &&
        !s.snapshotWaiter
      ) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timeout);
            res.removeListener("close", finish);
            if (s.snapshotWaiter === finish) s.snapshotWaiter = null;
            resolve();
          };
          const timeout = setTimeout(finish, 1000);
          s.snapshotWaiter = finish;
          res.once("close", finish);
        });
        if (res.destroyed) return;
        if (!authenticated(req) || sessions.get(match[1]) !== s)
          return send(res, 401, { error: "Session unavailable" });
        if (!authorizeViewer())
          return send(res, 409, { code: "VIEWER_ACTIVE" });
      }
      if (snapshot && s.frame && Date.now() - s.frameAt < FRESH)
        s.snapshotViewer = { login, until: Date.now() + 1800 };
      if (!hasNewFrame()) {
        res.writeHead(204, { "Cache-Control": "no-store" });
        return res.end();
      }
      res.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "no-store",
        "X-TOGE-Frame": s.frameCount,
        "X-TOGE-Orientation": s.orientation || 0,
        "X-TOGE-Dark": s.darkFrame ? "1" : "0",
        "X-TOGE-Frame-Age": Date.now() - s.frameAt,
        "X-TOGE-Frame-Wait": Date.now() - started,
      });
      return res.end(s.frame);
    }
    if (action === "stream" && m === "GET" && !isDevice) {
      if (s.viewer || (snapshotActive() && !canView(loginHash(req))))
        return send(res, 409, {
          error: "Viewer already connected",
          code: "VIEWER_ACTIVE",
        });
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      s.viewer = res;
      s.viewerLogin = loginHash(req);
      const heartbeat = setInterval(() => {
        prune();
        if (!authenticated(req) || sessions.get(match[1]) !== s) res.end();
        else if (!res.writableNeedDrain) res.write(Buffer.alloc(20));
      }, 1000);
      res.on("close", () => {
        clearInterval(heartbeat);
        if (s.viewer === res) {
          s.viewer = null;
          s.viewerLogin = null;
          if (s.protocol === 4)
            s.commands = s.commands.filter((entry) => entry.command.rtcId);
        }
      });
      if (s.frameAt && Date.now() - s.frameAt < FRESH) publish(s);
      return;
    }
    if (action === "result" && m === "POST" && isDevice) {
      const result = json(await body(req, 512));
      if (
        !result ||
        typeof result.ok !== "boolean" ||
        !s.commandIds.has(result.id)
      )
        return send(res, 400, { error: "Invalid execution result" });
      if (s.results.has(result.id))
        return send(res, 409, { error: "Duplicate execution result" });
      saveResult(s, result.id, {
        ok: result.ok,
        executionMs:
          Number.isInteger(result.executionMs) &&
          result.executionMs >= 0 &&
          result.executionMs <= 2200
            ? result.executionMs
            : undefined,
        reason:
          !result.ok &&
          typeof result.reason === "string" &&
          /^[A-Z_]{1,32}$/.test(result.reason)
            ? result.reason
            : undefined,
      });
      return send(res, 200, { ok: true });
    }
    if (action === "result" && m === "GET" && !isDevice) {
      const id = u.searchParams.get("id");
      if (!s.results.has(id)) return send(res, 200, { state: "pending" });
      const result = s.results.get(id);
      return send(res, 200, {
        state: result.ok ? "executed" : "failed",
        reason: result.reason,
        executionMs: result.executionMs,
      });
    }
    if (action === "commands" && m === "POST" && !isDevice) {
      if (!s.control) return send(res, 403, { error: "View only" });
      const c = json(await body(req, 2048));
      if (
        !valid(c) ||
        (c.rtcId !== undefined &&
          (typeof c.rtcId !== "string" ||
            !UUID.test(c.rtcId) ||
            !Number.isSafeInteger(c.epoch) ||
            c.epoch < 1 ||
            ![0, 1, 2, 3].includes(c.orientation)))
      )
        return send(res, 400, { error: "Invalid command" });
      const login = loginHash(req);
      if (
        !(c.rtcId ? rtcReady(login, c) : ready()) ||
        sessions.get(match[1]) !== s ||
        !authenticated(req)
      )
        return send(res, 409, {
          error: "Input unavailable",
          code: "INPUT_UNAVAILABLE",
        });
      if (s.protocol === 4) {
        if (
          !UUID.test(c.id || "") ||
          (!c.rtcId &&
            (!canView(login) ||
              !Number.isSafeInteger(c.frame) ||
              c.frame > s.frameCount ||
              s.frameCount - c.frame > 30 ||
              c.orientation !== s.orientation))
        )
          return send(res, 409, {
            error: "Frame or orientation changed",
            code: "STALE_FRAME",
          });
        if (s.commandIds.has(c.id))
          return send(res, 409, {
            error: "Duplicate command",
            code: "DUPLICATE_COMMAND",
          });
      }
      if (s.commands.length >= 20)
        return send(res, 429, { error: "Queue full" });
      if (s.protocol === 4) {
        if (s.commandIds.size >= 2048)
          return send(res, 429, { error: "Command session limit" });
        s.commandIds.add(c.id);
      }
      s.commands.push({
        command: c,
        at: Date.now(),
        login: loginHash(req),
      });
      return send(res, 202, { ok: true });
    }
    if (action === "commands" && m === "GET" && isDevice && !s.rtcControl) {
      const now = Date.now();
      const commands = s.commands
        .splice(0)
        .filter(
          (entry) =>
            ready() &&
            now - entry.at < 2000 &&
            (logins.get(entry.login) || 0) > now &&
            (s.protocol !== 4 ||
              (canView(entry.login) &&
                entry.command.orientation === s.orientation)),
        )
        .map((entry) => entry.command);
      return send(res, 200, { commands });
    }
    if (action === "commands" && m === "GET" && isDevice) {
      // A command is handed off once. Its ID remains reserved even if the response is lost.
      const commands = [];
      const entry = s.commands.shift();
      if (entry) {
        const { command, login, at } = entry;
        const reason =
          (logins.get(login) || 0) <= Date.now()
            ? "VIEWER_REVOKED"
            : Date.now() - at >= 2000
              ? "COMMAND_EXPIRED"
              : command.rtcId
                ? rtcReady(login, command)
                  ? null
                  : "STALE_CAPTURE"
                : !ready()
                  ? "STALE_CAPTURE"
                  : s.protocol === 4 && command.orientation !== s.orientation
                    ? "ROTATION_CHANGED"
                    : s.protocol === 4 && !canView(login)
                      ? "VIEWER_REVOKED"
                      : null;
        if (!reason) commands.push(command);
        else if (s.protocol === 4)
          saveResult(s, command.id, { ok: false, reason });
      }
      return send(res, 200, { commands });
    }
    return send(res, 405, { error: "Not allowed" });
  } catch (e) {
    if (!e.status) console.error("Request failed with internal error");
    if (!res.headersSent)
      send(res, e.status || 500, {
        error: e.status ? e.message : "Server error",
      });
    else res.end();
  }
});
server.requestTimeout = 10000;
server.headersTimeout = 8000;

async function start() {
  const port = Number(process.env.PORT || 8080);
  if (
    !configured() ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (process.env.NODE_ENV === "production" && !store.pool)
  ) {
    console.error(
      "Invalid PORT or missing required configuration (ADMIN_ID, ADMIN_PASSWORD, SESSION_SECRET, ENROLLMENT_KEY, DATABASE_URL)",
    );
    process.exitCode = 1;
    await store.pool?.end();
    return;
  }
  try {
    await store.initialize();
    for (const [hash, expiry] of await store.loadLogins())
      logins.set(hash, expiry);
  } catch {
    console.error("Database connection or migration failed");
    process.exitCode = 1;
    await store.pool?.end();
    return;
  }
  server.listen(port, "0.0.0.0");
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => {
      for (const id of sessions.keys()) removeSession(id, "server_shutdown");
      server.close(async () => {
        await Promise.all(pendingWrites);
        await store.pool?.end();
      });
      setTimeout(() => server.closeAllConnections(), 3000).unref();
    });
}
if (require.main === module) void start();
module.exports = { server, sessions };
