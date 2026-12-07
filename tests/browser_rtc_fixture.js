// Browser control/renderer fixture. Replaces ICE only in tests and feeds real canvas frames.
(() => {
  let epoch = 1;
  let paused = false;
  const peers = new Set();
  window.fixtureVideoPaused = (value) => {
    paused = value;
  };
  window.fixtureRotate = () => ++epoch;
  window.RTCPeerConnection = class {
    constructor() {
      this.connectionState = "new";
      this.iceConnectionState = "new";
      this.iceGatheringState = "complete";
      this.peerEpoch = epoch;
      this.frames = 0;
      peers.add(this);
    }
    addTransceiver() {
      return {};
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\na=candidate:fixture\r\n" };
    }
    async setLocalDescription(offer) {
      this.localDescription = offer;
    }
    async setRemoteDescription(answer) {
      this.remoteDescription = answer;
      this.connectionState = "connected";
      this.iceConnectionState = "completed";
      const canvas = document.createElement("canvas");
      canvas.width = this.peerEpoch === 1 ? 480 : 960;
      canvas.height = this.peerEpoch === 1 ? 960 : 480;
      const paint = canvas.getContext("2d");
      const frame = () => {
        if (paused || this.peerEpoch !== epoch) return;
        paint.fillStyle = ++this.frames % 2 ? "#3a6ba5" : "#4c90dc";
        paint.fillRect(0, 0, canvas.width, canvas.height);
      };
      frame();
      this.media = canvas.captureStream(24);
      this.timer = setInterval(frame, 42);
      this.ontrack?.({ track: this.media.getVideoTracks()[0] });
    }
    close() {
      this.connectionState = "closed";
      this.iceConnectionState = "closed";
      clearInterval(this.timer);
      this.media?.getTracks().forEach((track) => track.stop());
      peers.delete(this);
    }
    async getStats() {
      return new Map();
    }
  };
})();
