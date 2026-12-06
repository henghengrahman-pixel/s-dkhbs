"use strict";
const $ = (id) => document.getElementById(id),
  img = $("screen"),
  controls = [
    ...document.querySelectorAll("[data-command]"),
    $("remoteText"),
    $("sendText"),
  ];
let session = null,
  url = null,
  timer = null,
  closed = false,
  ready = false,
  frameAt = 0,
  start = null,
  lastFrame = -1,
  lastWheel = 0,
  inFlight = false;
const validToken = (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
function setReady(value) {
  ready = !!value;
  for (const b of controls) b.disabled = !ready;
  if (!ready) {
    start = null;
    clearTimeout(clickTimer);
    queuedClick = null;
  }
}
function clearImage(text) {
  generation++;
  pendingFrame = null;
  live = false;
  if (url) URL.revokeObjectURL(url);
  url = null;
  img.hidden = true;
  img.classList.remove("is-stale");
  img.removeAttribute("src");
  $("placeholder").textContent = text;
  $("placeholder").hidden = false;
  $("fullscreen").disabled = true;
  $("screenshot").disabled = true;
  lastFrame = -1;
  frameAt = 0;
  setReady(false);
  $("status").textContent = "Menunggu gambar · kontrol dijeda";
}
function api(part, opts = {}) {
  return fetch("/api/session/" + session.id + "/" + part, {
    ...opts,
    headers: { Authorization: "Bearer " + session.token, ...opts.headers },
    cache: "no-store",
    signal: opts.signal || AbortSignal.timeout(8000),
  });
}
let clickTimer, queuedClick;
let protocol = 3,
  orientation = 0,
  live = false,
  streamAbort,
  pendingFrame,
  decoding = false,
  generation = 0;
let snapshotMode = false,
  lastStatus,
  visibleFrames = 0,
  measuredAt = performance.now(),
  visibleFps = 0;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rtcVideo = $("rtcScreen");
let rtcRunning = false;
let rtcPeer = null;
let rtcRenderedAt = 0;
let rtcFrames = 0;
let rtcFps = 0;
let rtcLive = false;
let rtcRoute = "";

function setRtcLive(active) {
  if (rtcLive === active) return;
  rtcLive = active;

  $("screenWrap").classList.toggle("rtc-live", active);
  updateControls();
}

function closeRtc() {
  const previous = rtcPeer;
  rtcPeer = null;
  previous?.close();
  rtcVideo.srcObject = null;
  rtcVideo.hidden = true;
  rtcRenderedAt = 0;
  rtcRoute = "";
  setRtcLive(false);
}

async function waitForIce(peer) {
  const deadline = Date.now() + 5500;
  while (
    !closed &&
    peer === rtcPeer &&
    peer.iceGatheringState !== "complete" &&
    Date.now() < deadline
  ) {
    await pause(100);
  }
}

async function rtcLoop() {
  if (
    rtcRunning ||
    !window.RTCPeerConnection ||
    !rtcVideo.requestVideoFrameCallback
  )
    return;
  rtcRunning = true;
  try {
    while (!closed && session) {
      try {
        const config = await api("rtc");
        if (!config.ok) throw Error("WebRTC configuration unavailable");
        const { iceServers } = await config.json();
        if (closed || !session) break;
        const peer = new RTCPeerConnection({ iceServers });
        rtcPeer = peer;
        rtcRenderedAt = 0;
        peer.ontrack = (event) => {
          if (rtcPeer !== peer || closed) return;
          rtcVideo.srcObject = new MediaStream([event.track]);
          rtcVideo.hidden = false;
          void rtcVideo.play().catch(() => {});
          const render = () => {
            if (rtcPeer !== peer || closed) return;
            rtcRenderedAt = Date.now();
            rtcFrames++;
            setRtcLive(true);
            rtcVideo.requestVideoFrameCallback(render);
          };
          rtcVideo.requestVideoFrameCallback(render);
        };
        const receiver = peer.addTransceiver("video", {
          direction: "recvonly",
        });
        const codecs = RTCRtpReceiver.getCapabilities("video")?.codecs || [];
        const h264 = codecs.filter(
          (codec) => codec.mimeType.toLowerCase() === "video/h264",
        );
        if (h264.length && receiver.setCodecPreferences)
          receiver.setCodecPreferences([
            ...h264,
            ...codecs.filter((codec) => !h264.includes(codec)),
          ]);
        await peer.setLocalDescription(await peer.createOffer());
        await waitForIce(peer);
        if (closed || peer !== rtcPeer) break;
        const id = crypto.randomUUID();
        const offer = await api("rtc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, sdp: peer.localDescription.sdp }),
        });
        if (!offer.ok) throw Error("WebRTC offer refused");
        const deadline = Date.now() + 18000;
        while (
          !closed &&
          session &&
          Date.now() < deadline &&
          !peer.remoteDescription
        ) {
          const answer = await api("rtc");
          if (!answer.ok) throw Error("WebRTC answer unavailable");
          const { signal } = await answer.json();
          if (signal?.id === id && signal.sdp)
            await peer.setRemoteDescription({
              type: "answer",
              sdp: signal.sdp,
            });
          else await pause(500);
        }
        if (!peer.remoteDescription) throw Error("WebRTC answer timed out");
        let unhealthySince = Date.now();
        while (!closed && session && peer === rtcPeer) {
          const health = await api("rtc");
          if (!health.ok) throw Error("WebRTC heartbeat failed");
          const { signal } = await health.json();
          if (signal?.id !== id) throw Error("WebRTC session replaced");
          if (peer.connectionState === "connected") {
            unhealthySince = Date.now();
            const reports = await peer.getStats();
            for (const report of reports.values()) {
              if (
                report.type !== "transport" ||
                !report.selectedCandidatePairId
              )
                continue;
              const pair = reports.get(report.selectedCandidatePairId);
              if (!pair) continue;
              const local = reports.get(pair.localCandidateId);
              const remote = reports.get(pair.remoteCandidateId);
              rtcRoute =
                local?.candidateType === "relay" ||
                remote?.candidateType === "relay"
                  ? "TURN"
                  : "langsung";
            }
          } else if (
            peer.connectionState === "failed" ||
            Date.now() - unhealthySince > 6500
          )
            throw Error("WebRTC disconnected");
          await pause(1800);
        }
      } catch (error) {
        console.warn("WebRTC:", error.message);
        closeRtc();
        if (!closed && session) await pause(3000);
      } finally {
        closeRtc();
      }
    }
  } finally {
    rtcRunning = false;
  }
}

async function send(command) {
  if (
    !session ||
    closed ||
    !ready ||
    !url ||
    Date.now() - frameAt > 1800 ||
    inFlight ||
    !document.hasFocus()
  )
    return;
  inFlight = true;
  const id = crypto.randomUUID();
  const body =
    protocol === 4
      ? { ...command, id, frame: lastFrame, orientation }
      : command;
  const notice = $("notice");
  try {
    const r = await api("commands", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const failure = await r.json();
      notice.textContent =
        failure.code === "STALE_FRAME"
          ? "Tampilan berubah. Coba lagi setelah gambar diperbarui."
          : "Perintah ditolak (" + r.status + ").";
      return;
    }
    const acceptedAt = performance.now();
    notice.textContent = "Menunggu perangkat…";
    if (protocol === 3) {
      notice.textContent =
        "Diterima server. APK lama tidak mengirim hasil eksekusi.";
      return;
    }
    for (let i = 0; i < 12 && !closed && session; i++) {
      await pause(175);
      const response = await api("result?id=" + id);
      if (!response.ok) throw new Error("Status tidak tersedia");
      const { state, reason } = await response.json();
      if (state !== "pending") {
        notice.textContent =
          state === "executed"
            ? "Dijalankan di HP · konfirmasi " +
              Math.round(performance.now() - acceptedAt) +
              " ms."
            : {
                STALE_CAPTURE:
                  "Klik tidak dijalankan: Android belum punya gambar segar.",
                ROTATION_CHANGED:
                  "Klik tidak dijalankan: orientasi HP berubah.",
                ACCESSIBILITY_OFF:
                  "Klik tidak dijalankan: aksesibilitas TOGE8008 tidak aktif.",
                WINDOW_BLOCKED: "Klik tidak dijalankan: jendela ini dibatasi.",
                WINDOW_UNAVAILABLE:
                  "Klik tidak dijalankan: jendela Android belum siap.",
                GESTURE_CANCELLED: "Sentuhan dibatalkan oleh Android.",
                GESTURE_REJECTED: "Sentuhan ditolak oleh Android.",
                EXECUTION_TIMEOUT: "Android belum mengonfirmasi eksekusi.",
              }[reason] || "HP tidak mengonfirmasi eksekusi perintah.";
        return;
      }
    }
    notice.textContent = "Eksekusi belum terkonfirmasi.";
  } catch {
    notice.textContent = "Koneksi gagal saat menunggu hasil.";
    setReady(false);
  } finally {
    inFlight = false;
  }
}

function updateControls() {
  const orientationMatches =
    !rtcLive ||
    rtcVideo.videoWidth > rtcVideo.videoHeight ===
      img.naturalWidth > img.naturalHeight;
  const safe =
    lastStatus?.inputReady &&
    live &&
    url &&
    Date.now() - frameAt < 1800 &&
    orientationMatches &&
    (!rtcLive || Date.now() - rtcRenderedAt < 1800);
  setReady(safe);
  if (img.classList.contains("is-stale")) return;
  $("status").textContent = safe
    ? "Online · kontrol siap" + (rtcLive ? " · WebRTC" : "")
    : lastStatus?.darkFrame
      ? "Online · frame gelap, kontrol dijeda"
      : lastStatus?.control
        ? "Online · kontrol belum siap"
        : "Online · hanya lihat";
}

async function decodeLatest() {
  if (decoding) return;
  decoding = true;
  try {
    while (pendingFrame && !closed) {
      const frame = pendingFrame;
      pendingFrame = null;
      const next = URL.createObjectURL(
        new Blob([frame.bytes], { type: "image/jpeg" }),
      );
      try {
        const test = new Image();
        test.src = next;
        await test.decode();
        if (
          closed ||
          frame.generation !== generation ||
          Date.now() - frame.received > 1800
        ) {
          URL.revokeObjectURL(next);
          continue;
        }
        if (url) URL.revokeObjectURL(url);
        url = next;
        img.src = next;
        img.hidden = false;
        img.classList.remove("is-stale");
        $("placeholder").hidden = true;
        $("fullscreen").disabled = false;
        $("screenshot").disabled = false;
        lastFrame = frame.sequence;
        frameAt = frame.received;
        orientation = frame.orientation;
        live = !frame.dark;
        visibleFrames++;
        updateControls();
      } catch {
        URL.revokeObjectURL(next);
        clearImage("Frame rusak. Menunggu gambar baru…");
      }
    }
  } finally {
    decoding = false;
  }
}

async function snapshot() {
  const started = Date.now();
  const r = await api("frame?wait=1&after=" + lastFrame, {
    headers: { "X-TOGE-Snapshot": "1" },
    signal: AbortSignal.timeout(2500),
  });
  if (r.status === 204 || closed) return;
  if (!r.ok) throw Error("Frame HTTP " + r.status);
  const sequence = Number(r.headers.get("X-TOGE-Frame"));
  const wait = Number(r.headers.get("X-TOGE-Frame-Wait")) || 0;
  const received =
    Math.min(Date.now(), started + wait) -
    Number(r.headers.get("X-TOGE-Frame-Age"));
  if (sequence === lastFrame || Date.now() - received >= 1800) {
    await r.body.cancel();
    return;
  }
  pendingFrame = {
    bytes: await r.arrayBuffer(),
    sequence,
    received,
    orientation: Number(r.headers.get("X-TOGE-Orientation")),
    dark: r.headers.get("X-TOGE-Dark") === "1",
    generation,
  };
  await decodeLatest();
}

async function snapshots() {
  while (snapshotMode && !closed && session) {
    try {
      await snapshot();
    } catch {
      if (!url && !closed)
        $("status").textContent = "Menunggu gambar dari server";
      await pause(250);
    }
    await pause(60);
  }
}

async function stream() {
  if (streamAbort || closed || !session) return;
  const controller = new AbortController();
  streamAbort = controller;
  let reader;
  let lastImage = Date.now();
  const timeout = setInterval(() => {
    if (Date.now() - lastImage > 2200) controller.abort();
  }, 500);
  try {
    const response = await fetch("/api/session/" + session.id + "/stream", {
      headers: { Authorization: "Bearer " + session.token },
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) throw new Error("Stream HTTP " + response.status);
    reader = response.body.getReader();
    const header = new Uint8Array(20);
    let offset = 0,
      frame = null;
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let cursor = 0; cursor < value.length;) {
        const target = frame?.bytes || header;
        const size = Math.min(target.length - offset, value.length - cursor);
        target.set(value.subarray(cursor, cursor + size), offset);
        offset += size;
        cursor += size;
        if (offset !== target.length) continue;
        offset = 0;
        if (frame) {
          lastImage = Date.now();
          pendingFrame = frame;
          frame = null;
          void decodeLatest();
          continue;
        }
        const dto = new DataView(header.buffer);
        const length = dto.getUint32(0);
        if (length === 0) continue;
        if (length > 1500000) throw new Error("Frame exceeds maximum");
        frame = {
          bytes: new Uint8Array(length),
          sequence: dto.getUint32(4),
          dark: !!dto.getUint32(8),
          received: Date.now() - dto.getUint32(12),
          orientation: dto.getUint32(16),
          generation,
        };
      }
    }
  } catch {
    if (!closed) $("status").textContent = "Menghubungkan ulang gambar…";
  } finally {
    clearInterval(timeout);
    controller.abort();
    if (reader) reader.releaseLock();
    streamAbort = null;
    pendingFrame = null;
    if (!closed && session) {
      snapshotMode = true;
      void snapshots();
      if (!url) clearImage("Mengambil gambar lewat mode kompatibel…");
    }
  }
}

async function tick() {
  if (closed || !session) return;
  try {
    const r = await api("status");
    if (closed) return;
    if (r.status === 401) {
      streamAbort?.abort();
      clearImage("Sesi perangkat atau login telah berakhir.");
      $("status").textContent = "Sesi berakhir";
      session = null;
      return;
    }
    if (!r.ok) throw Error();
    lastStatus = await r.json();
    if (lastStatus.rtc) void rtcLoop();
    protocol = lastStatus.protocol || 3;
    $("deviceName").textContent = lastStatus.name;
    document.title = "TOGE8008 | " + lastStatus.name;
    const now = performance.now();
    if (now - measuredAt >= 1000) {
      visibleFps = Math.round((1000 * visibleFrames) / (now - measuredAt));
      rtcFps = Math.round((1000 * rtcFrames) / (now - measuredAt));
      rtcFrames = 0;
      measuredAt = now;
      visibleFrames = 0;
    }
    $("diag").textContent =
      "Frame " +
      lastStatus.frameCount +
      (lastStatus.frameAgeMs == null
        ? ""
        : " · frame masuk " +
          (lastStatus.frameAgeMs / 1000).toFixed(1) +
          " dtk lalu") +
      " · " +
      (rtcLive ? rtcFps : visibleFps) +
      " FPS ditampilkan · tampil #" +
      (lastFrame < 0 ? "–" : lastFrame) +
      " · " +
      Math.round(lastStatus.bitrate / 1000) +
      " kbps masuk server" +
      (rtcLive
        ? " · WebRTC" + (rtcRoute ? " " + rtcRoute : "")
        : snapshotMode
          ? " · mode kompatibel"
          : " · JPEG");
    if (!snapshotMode) void stream();
    if (!lastStatus.online) $("status").textContent = "Offline";
    else if (url) updateControls();
  } catch {
    if (!closed) {
      streamAbort?.abort();
      clearImage("Koneksi terputus.");
      $("status").textContent = "Menghubungkan kembali…";
    }
  }
  if (!closed && session) timer = setTimeout(tick, snapshotMode ? 300 : 600);
}
const staleCheck = setInterval(() => {
  if (rtcLive && Date.now() - rtcRenderedAt >= 1800) setRtcLive(false);
  if (!url) return;
  const age = Date.now() - frameAt;
  if (age >= 8000) {
    clearImage("Tidak ada gambar baru dari sesi.");
  } else if (age >= 1800 && !img.classList.contains("is-stale")) {
    setReady(false);
    $("screenshot").disabled = true;
    img.classList.add("is-stale");
    $("status").textContent = "Gambar terakhir · kontrol dijeda";
    $("placeholder").textContent = "Gambar terakhir · menunggu frame baru";
    $("placeholder").hidden = false;
  }
}, 200);
window.addEventListener("message", (e) => {
  if (
    e.origin !== location.origin ||
    e.source !== window.opener ||
    e.data?.type !== "TOGE_POPUP_SESSION" ||
    session ||
    closed ||
    !validToken(e.data.id) ||
    !validToken(e.data.token)
  )
    return;
  session = { id: e.data.id, token: e.data.token };
  $("status").textContent = "Menghubungkan…";
  tick();
});
const handshake = setInterval(() => {
  if (session || closed || !window.opener || window.opener.closed) {
    clearInterval(handshake);
    return;
  }
  window.opener.postMessage({ type: "TOGE_POPUP_READY" }, location.origin);
}, 200);
window.addEventListener("keydown", (event) => {
  if (
    event.repeat ||
    event.isComposing ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.target instanceof HTMLInputElement ||
    event.target instanceof HTMLButtonElement ||
    !ready
  )
    return;
  if (event.key === "Escape" && !document.fullscreenElement) {
    event.preventDefault();
    void send({ type: "back" });
  }
});
$("close").onclick = () => window.close();
window.addEventListener("pagehide", () => {
  closed = true;
  clearTimeout(timer);
  clearInterval(staleCheck);
  streamAbort?.abort();
  closeRtc();
  clearImage("Jendela ditutup");
  session = null;
});
window.addEventListener("blur", () => {
  start = null;
  queuedClick = null;
  clearTimeout(clickTimer);
});
function point(e) {
  const r = img.getBoundingClientRect(),
    w = rtcLive ? rtcVideo.videoWidth : img.naturalWidth,
    h = rtcLive ? rtcVideo.videoHeight : img.naturalHeight;
  if (!w || !h || !r.width || !r.height) return null;
  const scale = Math.min(r.width / w, r.height / h),
    dw = w * scale,
    dh = h * scale,
    x = (e.clientX - r.left - (r.width - dw) / 2) / dw,
    y = (e.clientY - r.top - (r.height - dh) / 2) / dh;
  return x < 0 || y < 0 || x > 1 || y > 1 ? null : { x, y };
}
img.onpointerdown = (e) => {
  if (!ready || e.button !== 0) return;
  const p = point(e);
  if (!p) return;
  start = { ...p, at: performance.now(), orientation };
  img.setPointerCapture(e.pointerId);
};
img.onpointercancel = () => (start = null);
img.onpointerup = (e) => {
  const a = start,
    b = point(e);
  start = null;
  if (!a || !b || a.orientation !== orientation) return;
  const duration = Math.min(1500, Math.round(performance.now() - a.at));
  const stationary = Math.hypot(a.x - b.x, a.y - b.y) < 0.025;
  if (!stationary) {
    void send({
      type: "swipe",
      x: a.x,
      y: a.y,
      x2: b.x,
      y2: b.y,
      duration: Math.max(100, duration),
    });
  } else if (protocol === 4 && duration < 550) {
    if (
      queuedClick &&
      queuedClick.orientation === orientation &&
      Math.hypot(queuedClick.x - a.x, queuedClick.y - a.y) < 0.04
    ) {
      clearTimeout(clickTimer);
      queuedClick = null;
      void send({ type: "doubleTap", x: a.x, y: a.y });
    } else {
      if (queuedClick) {
        clearTimeout(clickTimer);
        void send({ type: "tap", x: queuedClick.x, y: queuedClick.y });
      }
      queuedClick = a;
      clickTimer = setTimeout(() => {
        const click = queuedClick;
        queuedClick = null;
        if (click && click.orientation === orientation)
          void send({ type: "tap", x: click.x, y: click.y });
      }, 190);
    }
  } else {
    void send({
      type: "tap",
      x: a.x,
      y: a.y,
      duration: protocol === 4 ? duration : 70,
    });
  }
};
img.addEventListener(
  "wheel",
  (e) => {
    if (!ready || !document.hasFocus()) return;
    const a = point(e);
    if (!a) return;
    e.preventDefault();
    if (Date.now() - lastWheel < 450) return;
    lastWheel = Date.now();
    const x = Math.max(0.1, Math.min(0.9, a.x));
    send({
      type: "swipe",
      x,
      y: e.deltaY > 0 ? 0.75 : 0.25,
      x2: x,
      y2: e.deltaY > 0 ? 0.25 : 0.75,
    });
  },
  { passive: false },
);
for (const b of document.querySelectorAll("[data-command]"))
  b.onclick = () => send({ type: b.dataset.command });
$("textForm").onsubmit = (e) => {
  e.preventDefault();
  if (ready && $("remoteText").value)
    send({ type: "text", text: $("remoteText").value });
};
$("fullscreen").onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $("screenWrap").requestFullscreen();
  } catch {
    $("notice").textContent = "Fullscreen tidak tersedia.";
  }
};
$("screenshot").onclick = () => {
  if (!url || Date.now() - frameAt > 3000) return;
  const a = document.createElement("a");
  if (rtcLive) {
    if (!ready) return;
    const canvas = document.createElement("canvas");
    canvas.width = rtcVideo.videoWidth;
    canvas.height = rtcVideo.videoHeight;
    canvas.getContext("2d").drawImage(rtcVideo, 0, 0);
    a.href = canvas.toDataURL("image/jpeg");
  } else a.href = url;
  a.download =
    "TOGE8008-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jpg";
  a.click();
};
