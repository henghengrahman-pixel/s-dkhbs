"use strict";
const $ = (id) => document.getElementById(id),
  img = $("screen"),
  screenWrap = $("screenWrap"),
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
  lastWheel = 0;
const validToken = (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
function setReady(value) {
  ready = !!value;
  for (const b of controls) b.disabled = !ready;
  if (!ready) {
    start = null;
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
let rtcId = null;
let rtcRendererFrames = 0;
let rtcStats;
let rtcState = "Menyiapkan ICE";
let rtcFeedbackAt = 0;
let statusAt = 0;
let rtcReconnect = false;
const forceRelay = new URLSearchParams(location.search).get("ice") === "relay";
const pendingInput = [];
const inputResults = [];
const videoSamples = [];
let videoSampleAt = 0;
let sendingInput = false;
let inputOrder = 0;
let noticeOrder = 0;
const rtcFresh = () => rtcLive && Date.now() - rtcRenderedAt < 900;

function readRtcStats(reports, previous) {
  let incoming;
  for (const report of reports.values()) {
    if (report.type === "transport" && report.selectedCandidatePairId) {
      const pair = reports.get(report.selectedCandidatePairId);
      const local = reports.get(pair?.localCandidateId);
      const remote = reports.get(pair?.remoteCandidateId);
      if (local && remote) {
        rtcRoute =
          local.candidateType === "relay" || remote.candidateType === "relay"
            ? "TURN"
            : "langsung";
      }
    }
    if (
      report.type === "inbound-rtp" &&
      (report.kind || report.mediaType) === "video"
    )
      incoming = report;
  }
  if (!incoming) return undefined;
  const elapsed = incoming.timestamp - previous?.timestamp;
  const received = incoming.packetsReceived - previous?.packetsReceived;
  const lost = Math.max(0, incoming.packetsLost - previous?.packetsLost);
  return {
    ...incoming,
    kbps:
      elapsed > 0
        ? Math.round(
            (8 * (incoming.bytesReceived - previous.bytesReceived)) / elapsed,
          )
        : null,
    loss: received + lost > 0 ? (100 * lost) / (received + lost) : null,
    decodedFps:
      elapsed > 0
        ? (1000 * (incoming.framesDecoded - previous.framesDecoded)) / elapsed
        : null,
    receivedFps:
      elapsed > 0
        ? (1000 * (incoming.framesReceived - previous.framesReceived)) / elapsed
        : null,
  };
}

function rtcControlsReady() {
  const capture = lastStatus?.rtcCapture;
  return !!(
    rtcFresh() &&
    rtcPeer?.connectionState === "connected" &&
    Date.now() - rtcFeedbackAt < 900 &&
    Date.now() - statusAt < 1000 &&
    capture?.id === rtcId &&
    capture.epoch === capture.peerEpoch &&
    capture.inputReady &&
    !capture.dark &&
    capture.ageMs + Date.now() - statusAt < 1000 &&
    capture.width > 0 &&
    capture.height > 0 &&
    rtcVideo.videoWidth > 0 &&
    Math.abs(
      (rtcVideo.videoWidth * capture.height) /
        (rtcVideo.videoHeight * capture.width) -
        1,
    ) < 0.03
  );
}

function setRtcLive(active) {
  if (rtcLive === active) return;
  rtcLive = active;

  screenWrap.classList.toggle("rtc-live", active);
  if (active) {
    $("fullscreen").disabled = false;
    $("screenshot").disabled = false;
  } else if (!url || Date.now() - frameAt >= 1800) {
    img.classList.add("is-stale");
    $("placeholder").textContent = "Menunggu gambar baru";
    $("placeholder").hidden = false;
    $("fullscreen").disabled = true;
    $("screenshot").disabled = true;
  }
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
  rtcId = null;
  rtcStats = undefined;
  rtcFeedbackAt = 0;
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
  let retryViaRelay = false;
  try {
    while (!closed && session) {
      let iceFailed = false;
      let relayAttempt = false;
      try {
        const config = await api("rtc");
        if (!config.ok) throw Error("WebRTC configuration unavailable");
        const { iceServers, iceConfig } = await config.json();
        if (closed || !session) break;
        const relay = forceRelay || (retryViaRelay && iceConfig?.relay);
        retryViaRelay = false;
        if (forceRelay && !iceConfig?.relay)
          throw Error("Mode relay membutuhkan konfigurasi TURN");
        relayAttempt = relay;
        rtcState = iceConfig?.relay
          ? "Menyiapkan ICE"
          : "TURN belum dikonfigurasi";
        rtcReconnect = false;
        const peer = new RTCPeerConnection({
          iceServers,
          iceTransportPolicy: relay ? "relay" : "all",
        });
        rtcPeer = peer;
        rtcRenderedAt = 0;
        rtcRendererFrames = 0;
        peer.ontrack = (event) => {
          if (rtcPeer !== peer || closed) return;
          rtcVideo.srcObject = new MediaStream([event.track]);
          rtcVideo.hidden = false;
          void rtcVideo.play().catch(() => {});
          const render = (now, metadata) => {
            if (rtcPeer !== peer || closed) return;
            const count = metadata.presentedFrames;
            rtcFrames +=
              rtcRendererFrames && count > rtcRendererFrames
                ? count - rtcRendererFrames
                : 1;
            rtcRendererFrames = count;
            const captureDelay =
              metadata.captureTime == null ? 0 : now - metadata.captureTime;
            const receiveDelay =
              metadata.receiveTime == null ? 0 : now - metadata.receiveTime;
            if (captureDelay < 1000 && receiveDelay < 750) {
              rtcRenderedAt = Date.now();
              setRtcLive(true);
            }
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
        if (!/^a=candidate:/m.test(peer.localDescription.sdp)) {
          iceFailed = true;
          throw Error(
            "ICE lokal tidak menghasilkan kandidat" + (relay ? " TURN" : ""),
          );
        }
        const id = crypto.randomUUID();
        rtcId = id;
        const offer = await api("rtc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, relay, sdp: peer.localDescription.sdp }),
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
          if (signal?.id === id && signal.sdp) {
            if (!/^a=candidate:/m.test(signal.sdp)) {
              iceFailed = true;
              throw Error(
                "ICE Android tidak menghasilkan kandidat" +
                  (relay ? " TURN" : ""),
              );
            }
            await peer.setRemoteDescription({
              type: "answer",
              sdp: signal.sdp,
            });
          } else await pause(300);
        }
        if (!peer.remoteDescription) throw Error("WebRTC answer timed out");
        let unhealthySince = Date.now();
        let statsAt = 0;
        while (!closed && session && peer === rtcPeer) {
          if (rtcReconnect) throw Error("Jalur jaringan berubah");
          const capture = lastStatus?.rtcCapture;
          if (capture?.id === id && capture.epoch !== capture.peerEpoch)
            throw Error("Orientasi atau ukuran layar berubah");
          const state = peer.connectionState;
          if (state === "connected") {
            unhealthySince = Date.now();
            if (Date.now() - statsAt >= 1000) {
              rtcStats = readRtcStats(await peer.getStats(), rtcStats);
              statsAt = Date.now();
            }
            rtcState = rtcFresh()
              ? "ICE terhubung"
              : "ICE terhubung · menunggu video";
          } else {
            rtcState = "ICE " + state;
            if (
              state === "failed" ||
              state === "closed" ||
              (navigator.onLine && Date.now() - unhealthySince > 6500)
            ) {
              iceFailed = true;
              throw Error("WebRTC " + state);
            }
          }
          const rendering =
            rtcFresh() &&
            state === "connected" &&
            (!lastStatus?.rtcControl ||
              (capture?.id === id &&
                capture.epoch === capture.peerEpoch &&
                capture.ageMs + Date.now() - statusAt < 1000));
          try {
            const health = await api(rendering ? "rtc?view=" + id : "rtc", {
              signal: AbortSignal.timeout(1500),
            });
            if (health.status === 401) {
              endSession();
              break;
            }
            if (health.ok) {
              const { signal } = await health.json();
              if (signal?.id !== id) {
                rtcReconnect = true;
              } else {
                rtcFeedbackAt = rendering ? Date.now() : 0;
              }
            } else rtcFeedbackAt = 0;
          } catch {
            rtcFeedbackAt = 0;
          }
          updateControls();
          await pause(330);
        }
      } catch (error) {
        rtcState = error.message;
        console.warn("WebRTC:", error.message);
        closeRtc();
        retryViaRelay = iceFailed && !forceRelay && !relayAttempt;
        if (!closed && session) await pause(iceFailed ? 1800 : 900);
      } finally {
        closeRtc();
      }
    }
  } finally {
    rtcRunning = false;
  }
}

function endSession() {
  streamAbort?.abort();
  session = null;
  closeRtc();
  clearImage(
    "Sesi perangkat atau login berakhir. Cek TOGE8008 di HP dan beri izin berbagi ulang jika Android menghentikannya.",
  );
  $("status").textContent = "Sesi berakhir";
}

function controlContext() {
  if (!ready || !session || closed || !document.hasFocus()) return null;
  if (rtcLive && lastStatus?.rtcControl) {
    if (!rtcControlsReady()) return null;
    const capture = lastStatus.rtcCapture;
    return { rtcId, epoch: capture.epoch, orientation: capture.orientation };
  }
  if (!url || !live || Date.now() - frameAt >= 1800) return null;
  return { frame: lastFrame, orientation };
}

function setNotice(order, text) {
  if (order >= noticeOrder) {
    noticeOrder = order;
    $("notice").textContent = text;
  }
}

function send(command) {
  const context = controlContext();
  if (!context) return;
  const order = ++inputOrder;
  if (pendingInput.length >= 20) {
    setNotice(order, "Antrean penuh. Klik ini belum dikirim.");
    return;
  }
  const id = crypto.randomUUID();
  const body = protocol === 4 ? { ...command, ...context, id } : command;
  pendingInput.push({
    order,
    id,
    context,
    body,
    at: performance.now(),
    protocol,
  });
  void flushInput();
}

async function flushInput() {
  if (sendingInput) return;
  sendingInput = true;
  try {
    while (pendingInput.length && session && !closed) {
      const item = pendingInput.shift();
      const context = controlContext();
      if (
        !context ||
        item.context.rtcId !== context.rtcId ||
        item.context.epoch !== context.epoch ||
        item.context.orientation !== context.orientation ||
        performance.now() - item.at >= 1200
      ) {
        setNotice(
          item.order,
          "Klik belum dikirim karena gambar atau sesi berubah.",
        );
        continue;
      }
      try {
        const response = await api("commands", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(item.body),
        });
        if (!response.ok) {
          const failure = await response.json();
          setNotice(
            item.order,
            "Perintah ditolak · " + (failure.code || response.status),
          );
        } else if (item.protocol === 4) {
          setNotice(item.order, "Menunggu konfirmasi HP…");
          void confirmInput(item);
        } else
          setNotice(
            item.order,
            "Diterima server. APK lama tidak mengirim hasil eksekusi.",
          );
      } catch {
        setNotice(item.order, "Status klik tidak diketahui · " + item.id);
      }
    }
  } finally {
    sendingInput = false;
  }
}

async function confirmInput(item) {
  const reasons = {
    STALE_CAPTURE: "Klik tidak dijalankan: Android belum punya gambar segar.",
    ROTATION_CHANGED: "Klik tidak dijalankan: orientasi HP berubah.",
    ACCESSIBILITY_OFF:
      "Klik tidak dijalankan: aksesibilitas TOGE8008 tidak aktif.",
    WINDOW_BLOCKED: "Klik tidak dijalankan: jendela ini dibatasi.",
    WINDOW_UNAVAILABLE: "Klik tidak dijalankan: jendela Android belum siap.",
    GESTURE_CANCELLED: "Sentuhan dibatalkan oleh Android.",
    GESTURE_REJECTED: "Sentuhan ditolak oleh Android.",
    EXECUTION_TIMEOUT: "Android belum mengonfirmasi eksekusi.",
    COMMAND_EXPIRED: "Perintah kedaluwarsa sebelum diterima HP.",
    VIEWER_REVOKED: "Akses penonton berakhir.",
    VIDEO_CHANGED: "Jalur video berubah sebelum klik dijalankan.",
    PARTIAL_CAPTURE: "Kontrol membutuhkan berbagi layar penuh.",
  };
  let outcome = { state: "unknown" };
  const deadline = performance.now() + 5000;
  while (session && !closed && performance.now() < deadline) {
    await pause(125);
    if (!session || closed) break;
    try {
      const response = await api("result?id=" + item.id, {
        signal: AbortSignal.timeout(750),
      });
      if (response.status === 401) break;
      if (!response.ok) continue;
      const result = await response.json();
      if (result.state !== "pending") {
        outcome = result;
        break;
      }
    } catch {
      // Only the lookup is retried. The gesture is never submitted again.
    }
  }
  const roundTripMs = Math.round(performance.now() - item.at);
  inputResults.push({
    id: item.id,
    order: item.order,
    roundTripMs,
    ...outcome,
  });
  if (inputResults.length > 128) inputResults.shift();
  setNotice(
    item.order,
    (outcome.state === "executed"
      ? "Dijalankan di HP · konfirmasi " +
        roundTripMs +
        " ms" +
        (outcome.executionMs == null
          ? ""
          : " · Android " + outcome.executionMs + " ms")
      : reasons[outcome.reason] || "Eksekusi belum terkonfirmasi.") +
      " · " +
      item.id,
  );
}

function updateControls() {
  const safe =
    rtcLive && lastStatus?.rtcControl
      ? rtcControlsReady()
      : lastStatus?.inputReady &&
        Date.now() - statusAt < 1200 &&
        live &&
        url &&
        Date.now() - frameAt < 1800 &&
        (!rtcLive ||
          (rtcFresh() &&
            rtcVideo.videoWidth > rtcVideo.videoHeight ===
              img.naturalWidth > img.naturalHeight));
  setReady(safe);
  if (!session || (!rtcLive && img.classList.contains("is-stale"))) return;
  $("status").textContent = safe
    ? "Online · kontrol siap" + (rtcLive ? " · WebRTC" : "")
    : (rtcLive ? lastStatus?.rtcCapture?.dark : lastStatus?.darkFrame)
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
    if (rtcFresh() && lastStatus?.rtcControl) {
      await pause(200);
      continue;
    }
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
    if (Date.now() - lastImage > 2200 && !rtcFresh()) controller.abort();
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
      endSession();
      return;
    }
    if (!r.ok) throw Error();
    lastStatus = await r.json();
    statusAt = Date.now();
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
    const capture = lastStatus.rtcCapture;
    if (capture && captureSample?.value.id === capture.id) {
      const elapsed = now - captureSample.at;
      if (elapsed >= 900) {
        captureFps = Math.round(
          (1000 * (capture.sequence - captureSample.value.sequence)) / elapsed,
        );
        submitFps = Math.round(
          (1000 * (capture.submitted - captureSample.value.submitted)) /
            elapsed,
        );
        encodeFps = Math.round(
          (1000 * (capture.encoded - captureSample.value.encoded)) / elapsed,
        );
        senderKbps = Math.round(
          (8 * (capture.bytes - captureSample.value.bytes)) / elapsed,
        );
        captureSample = { at: now, value: capture };
      }
    } else if (capture) {
      captureSample = { at: now, value: capture };
      captureFps = submitFps = encodeFps = senderKbps = 0;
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
          : " · JPEG") +
      (lastStatus.rtc ? " · " + rtcState + " · " + videoPhase() : "") +
      (capture
        ? ` · Android ${capture.width}×${capture.height} · capture ${captureFps} FPS · dikirim ke encoder ${submitFps} FPS · encoded ${encodeFps} FPS · JPEG dikompresi ${capture.jpeg}`
        : "") +
      (rtcStats
        ? ` · RTP ${rtcStats.kbps ?? "–"} kbps · loss ${rtcStats.loss?.toFixed(1) ?? "–"}% · terima ${Math.round(rtcStats.receivedFps ?? 0)} FPS · decode ${Math.round(rtcStats.decodedFps ?? 0)} FPS`
        : "");
    if (now - videoSampleAt >= 1000) {
      videoSampleAt = now;
      videoSamples.push({
        time: new Date().toISOString(),
        transport: rtcLive ? rtcRoute || "WebRTC" : "JPEG",
        phase: lastStatus.rtc ? videoPhase() : null,
        ice: rtcPeer?.iceConnectionState ?? null,
        offer: rtcId,
        renderedFps: rtcLive ? rtcFps : visibleFps,
        captureFps: capture ? captureFps : null,
        submittedFps: capture ? submitFps : null,
        encodedFps: capture ? encodeFps : null,
        senderKbps: capture ? senderKbps : null,
        encoder: capture?.encoder || null,
        powerEfficientEncoder: capture?.powerEfficient ?? null,
        jpegCompressed: capture?.jpeg ?? null,
        receivedFps: rtcStats?.receivedFps ?? null,
        decodedFps: rtcStats?.decodedFps ?? null,
        bitrateKbps: rtcLive
          ? (rtcStats?.kbps ?? null)
          : Math.round(lastStatus.bitrate / 1000),
        packetLossPercent: rtcLive ? (rtcStats?.loss ?? null) : null,
        width: rtcLive ? rtcVideo.videoWidth : img.naturalWidth,
        height: rtcLive ? rtcVideo.videoHeight : img.naturalHeight,
        controlReady: ready,
      });
      if (videoSamples.length > 3800) videoSamples.shift();
    }
    if (!snapshotMode) void stream();
    if (!lastStatus.online) $("status").textContent = "Offline";
    else if (url || rtcLive) updateControls();
  } catch {
    if (!closed) {
      statusAt = 0;
      if (performance.now() - videoSampleAt >= 1000) {
        videoSampleAt = performance.now();
        videoSamples.push({
          time: new Date().toISOString(),
          phase: "signaling tidak tersedia",
          ice: rtcPeer?.iceConnectionState ?? null,
        });
        if (videoSamples.length > 3800) videoSamples.shift();
      }
      setReady(false);
      if (!rtcFresh()) {
        streamAbort?.abort();
        clearImage("Koneksi terputus.");
      }
      $("status").textContent = "Menghubungkan kembali…";
    }
  }
  if (!closed && session)
    timer = setTimeout(tick, lastStatus?.rtc || snapshotMode ? 300 : 600);
}
let captureSample;
let captureFps = 0,
  submitFps = 0,
  encodeFps = 0,
  senderKbps = 0;
function videoPhase() {
  if (rtcPeer?.connectionState !== "connected") return "ICE";
  if (rtcFresh()) return "render aktif";
  const capture = lastStatus?.rtcCapture;
  if (capture && capture.ageMs + Date.now() - statusAt >= 1000)
    return "capture Android berhenti";
  if (capture && captureFps > 0 && submitFps > 0 && encodeFps === 0)
    return "encoder belum menghasilkan";
  if (rtcStats?.decodedFps > 0) return "decode aktif, render berhenti";
  if (rtcStats?.receivedFps > 0) return "RTP diterima, decode berhenti";
  return "menunggu RTP video";
}
const staleCheck = setInterval(() => {
  if (rtcLive && !rtcFresh()) setRtcLive(false);
  if (rtcLive) {
    updateControls();
    if (url && Date.now() - frameAt >= 1800) img.classList.add("is-stale");
    return;
  }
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
});
window.addEventListener("offline", () => {
  rtcFeedbackAt = 0;
  setReady(false);
});
window.addEventListener("online", () => {
  if (rtcPeer?.connectionState !== "connected") rtcReconnect = true;
});
function point(e) {
  const r = (rtcLive ? rtcVideo : img).getBoundingClientRect(),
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
screenWrap.onpointerdown = (e) => {
  if (!ready || e.button !== 0) return;
  const p = point(e);
  if (!p) return;
  const context = controlContext();
  if (!context) return;
  start = { ...p, at: performance.now(), context };
  screenWrap.setPointerCapture(e.pointerId);
};
screenWrap.onpointercancel = () => (start = null);
screenWrap.onpointerup = (e) => {
  const a = start,
    b = point(e);
  start = null;
  const context = controlContext();
  if (
    !a ||
    !b ||
    !context ||
    a.context.rtcId !== context.rtcId ||
    a.context.epoch !== context.epoch ||
    a.context.orientation !== context.orientation
  )
    return;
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
  } else {
    void send({
      type: "tap",
      x: a.x,
      y: a.y,
      duration: protocol === 4 && duration >= 550 ? duration : 55,
    });
  }
};
screenWrap.addEventListener(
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
$("diagnostics").onclick = () => {
  const blob = new Blob(
    [JSON.stringify({ video: videoSamples, commands: inputResults }, null, 2)],
    { type: "application/json" },
  );
  const href = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = href;
  download.download = "TOGE8008-log-uji.json";
  download.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
};
$("screenshot").onclick = () => {
  if (!rtcLive && (!url || Date.now() - frameAt > 3000)) return;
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
