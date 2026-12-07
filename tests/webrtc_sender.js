async (device) => {
  const headers = {
    Authorization: "Bearer " + device.device,
    "Content-Type": "application/json",
  };
  const path = "/api/session/" + device.id + "/rtc";
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 960;
  const paint = canvas.getContext("2d");
  const draw = () => {
    paint.fillStyle = Date.now() % 1000 < 500 ? "#1465ca" : "#149e99";
    paint.fillRect(0, 0, canvas.width, canvas.height);
  };
  draw();
  const ticker = setInterval(draw, 40);
  const media = canvas.captureStream(24);
  let current;
  let currentId;
  let stopped = false;
  window.stopTestSender = () => {
    stopped = true;
    clearInterval(ticker);
    current?.close();
    media.getTracks().forEach((track) => track.stop());
  };
  (async () => {
    const sleep = () => new Promise((resolve) => setTimeout(resolve, 200));
    while (!stopped) {
      const result = await fetch(path, { headers });
      if (!result.ok) throw Error("Sender signaling unavailable");
      const { signal, iceServers } = await result.json();
      if (signal && signal.id !== currentId) {
        current?.close();
        current = new RTCPeerConnection({
          iceServers,
          iceTransportPolicy: signal.relay ? "relay" : "all",
        });
        currentId = signal.id;
        const complete = new Promise((resolve) => {
          current.addEventListener("icegatheringstatechange", () => {
            if (current.iceGatheringState === "complete") resolve();
          });
        });
        await current.setRemoteDescription({ type: "offer", sdp: signal.sdp });
        current.addTrack(media.getVideoTracks()[0], media);
        await current.setLocalDescription(await current.createAnswer());
        await Promise.race([
          complete,
          new Promise((resolve) => setTimeout(resolve, 2500)),
        ]);
        const response = await fetch(path, {
          method: "POST",
          headers,
          body: JSON.stringify({
            id: signal.id,
            sdp: current.localDescription.sdp,
          }),
        });
        if (!response.ok) throw Error("Sender answer refused");
      }
      await sleep();
    }
  })().catch((error) => {
    if (!stopped) window.testSenderError = error.message;
  });
};
