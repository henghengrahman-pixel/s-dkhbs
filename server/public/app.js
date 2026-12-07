"use strict";
const devices = new Map(),
  message = document.querySelector("#message");
const $ = (id) => document.getElementById(id);
function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function button(parent, label, fn, cls) {
  const b = el("button", label, cls);
  b.type = "button";
  b.onclick = fn;
  parent.append(b);
  return b;
}
function api(d, part) {
  return fetch("/api/session/" + d.id + "/" + part, {
    headers: { Authorization: "Bearer " + d.token },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
}
function stats() {
  const list = [...devices.values()];
  $("total").textContent = list.length;
  $("online").textContent = list.filter((d) => d.online).length;
  $("offline").textContent = list.filter((d) => !d.online).length;
  $("ready").textContent = list.filter((d) => d.ready).length;
  $("empty").hidden = !!list.length;
}
function setState(d, label, online = false, ready = false) {
  d.online = online;
  d.ready = ready;
  d.status.textContent = label;
  d.status.className = "state " + (ready ? "good" : online ? "warn" : "muted");
  stats();
}
function closePopup(d) {
  if (d.popup && !d.popup.closed) d.popup.close();
  d.popup = null;
  d.open.textContent = "Buka Pop Up";
}
function remove(d) {
  d.closed = true;
  clearTimeout(d.timer);
  closePopup(d);
  d.card.remove();
  devices.delete(d.id);
  stats();
}
function openPopup(d) {
  if (d.popup && !d.popup.closed) {
    d.popup.focus();
    return;
  }
  const width = Math.min(390, screen.availWidth);
  const height = Math.min(820, screen.availHeight);
  const w = window.open(
    new URLSearchParams(location.search).get("ice") === "relay"
      ? "/device?ice=relay"
      : "/device",
    "toge-device-" + d.id,
    "popup=yes,width=" +
      width +
      ",height=" +
      height +
      ",resizable=yes,scrollbars=yes",
  );
  if (!w) {
    message.textContent =
      "Pop-up diblokir. Izinkan pop-up untuk situs TOGE8008, lalu klik lagi.";
    return;
  }
  d.popup = w;
  d.open.textContent = "Fokus Pop Up";
  message.textContent = "Jendela perangkat dibuka.";
}
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || e.data?.type !== "TOGE_POPUP_READY")
    return;
  for (const d of devices.values()) {
    if (!d.closed && d.popup && d.popup === e.source) {
      e.source.postMessage(
        { type: "TOGE_POPUP_SESSION", id: d.id, token: d.token },
        location.origin,
      );
      return;
    }
  }
});
async function tick(d) {
  if (d.closed) return;
  try {
    if (d.popup?.closed) {
      d.popup = null;
      d.open.textContent = "Buka Pop Up";
    }
    const r = await api(d, "status");
    if (d.closed) return;
    if (r.status === 401) {
      setState(d, "Sesi berakhir");
      d.open.disabled = true;
      return;
    }
    if (!r.ok) throw Error();
    const s = await r.json();
    if (d.closed) return;
    d.title.textContent = s.name;
    d.quality.disabled = s.protocol !== 4;
    if (document.activeElement !== d.quality)
      d.quality.value = String(s.qualityLimit || 1080);
    d.diag.textContent = `${[s.metadata?.model, s.metadata?.androidVersion && "Android " + s.metadata.androidVersion, s.metadata?.apkVersion && "APK " + s.metadata.apkVersion].filter(Boolean).join(" · ")} · ${s.fps ?? 0} FPS masuk server · Frame: ${s.frameCount ?? 0} · ${s.frameAgeMs == null ? "menunggu gambar" : Math.round(s.frameAgeMs / 1000) + " dtk sejak frame terakhir"}`;
    if (s.battery != null)
      d.diag.textContent += " · Baterai " + s.battery + "%";
    if (s.uploadRttMs != null)
      d.diag.textContent += " · RTT unggah " + s.uploadRttMs + " ms";
    setState(
      d,
      !s.online
        ? "Offline"
        : s.inputReady
          ? "Online · izin kontrol aktif"
          : s.darkFrame
            ? "Online · frame gelap"
            : s.control
              ? "Online · kontrol belum siap"
              : "Online · hanya lihat",
      s.online,
      s.online && s.inputReady,
    );
  } catch {
    if (!d.closed) setState(d, "Menghubungkan kembali…");
  }
  if (!d.closed) d.timer = setTimeout(() => tick(d), 1500);
}
function mount(id, token, s) {
  const d = { id, token, online: false, ready: false };
  d.card = el("article", null, "device-row");
  const details = el("div", null, "device-info");
  d.title = el("h3", s.name);
  d.status = el("span", "Menghubungkan…", "state");
  d.diag = el("small", "Menunggu status…", "muted");
  details.append(d.title, d.status, d.diag);
  const actions = el("div", null, "actions");
  d.open = button(actions, "Buka Pop Up", () => openPopup(d));
  button(actions, "Ubah nama", () => rename(d), "secondary");
  button(actions, "Cabut sesi", () => revoke(d), "secondary");
  d.quality = el("select");
  d.quality.setAttribute("aria-label", "Batas kualitas streaming");
  [480, 720, 1080].forEach((limit) =>
    d.quality.add(new Option("Maks. " + limit + " px", limit)),
  );
  d.quality.value = String(s.qualityLimit || 1080);
  d.quality.disabled = s.protocol !== 4;
  d.quality.onchange = async () => {
    try {
      await mutate(d, "quality", { limit: Number(d.quality.value) });
      message.textContent = "Batas kualitas diperbarui.";
    } catch (failure) {
      message.textContent = "Gagal mengubah kualitas. " + failure.message;
    }
  };
  actions.append(d.quality);
  button(actions, "Lepas dari panel", () => remove(d), "secondary");
  d.card.append(details, actions);
  $("devices").append(d.card);
  devices.set(id, d);
  stats();
  tick(d);
}
$("pair").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("code"),
    code = input.value.trim();
  if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(code)) {
    message.textContent = "Format kode sesi tidak valid.";
    return;
  }
  const [id, token] = code.split(":");
  if (devices.has(id)) {
    message.textContent = "Perangkat sudah terdaftar di panel.";
    return;
  }
  $("pairButton").disabled = true;
  try {
    const r = await api({ id, token }, "status");
    if (!r.ok) throw Error();
    const s = await r.json();
    if (!devices.has(id)) mount(id, token, s);
    input.value = "";
    message.textContent = "Perangkat ditambahkan. Klik Buka Pop Up.";
  } catch {
    message.textContent =
      "Kode salah, sesi berakhir, login kedaluwarsa, atau server tidak tersedia.";
  } finally {
    $("pairButton").disabled = false;
  }
};
$("logout").onclick = async () => {
  try {
    const r = await fetch("/api/logout", {
      method: "POST",
      headers: { "X-TOGE-Request": "1" },
    });
    if (!r.ok) throw Error();
    for (const d of devices.values()) remove(d);
    location.reload();
  } catch {
    message.textContent = "Logout gagal. Coba lagi.";
  }
};

async function mutate(d, action, data) {
  const response = await fetch("/api/session/" + d.id + "/" + action, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + d.token,
      "X-TOGE-Request": "1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error((await response.json()).error);
  return response.json();
}

async function rename(device) {
  const name = window.prompt("Nama perangkat", device.title.textContent);
  if (!name?.trim()) return;
  try {
    const result = await mutate(device, "rename", { name });
    device.title.textContent = result.name;
    message.textContent = "Nama perangkat disimpan.";
  } catch (failure) {
    message.textContent = "Gagal menyimpan nama. " + failure.message;
  }
}

async function revoke(device) {
  if (
    !window.confirm("Cabut akses untuk sesi " + device.title.textContent + "?")
  )
    return;
  try {
    await mutate(device, "stop", {});
    remove(device);
    message.textContent = "Akses sesi dicabut.";
  } catch (failure) {
    message.textContent = "Gagal mencabut sesi. " + failure.message;
  }
}

$("refreshInventory").onclick = async () => {
  const status = $("inventoryStatus");
  try {
    const response = await fetch("/api/inventory", {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const result = await response.json();
    const time = (date) => new Date(date).toLocaleString("id-ID");
    $("inventoryDevices").replaceChildren(
      ...result.devices.map((d) =>
        el("li", d.name + " · " + (d.online ? "Online" : "Offline")),
      ),
    );
    $("inventoryConnections").replaceChildren(
      ...result.connections.map((d) =>
        el(
          "li",
          d.name +
            " · " +
            time(d.opened_at) +
            " · " +
            (d.closed_at
              ? time(d.closed_at) + " · " + d.close_reason
              : "Aktif"),
        ),
      ),
    );
    $("inventoryAudit").replaceChildren(
      ...result.audit.map((d) =>
        el(
          "li",
          time(d.occurred_at) +
            " · " +
            d.event +
            (d.name ? " · " + d.name : ""),
        ),
      ),
    );
    status.textContent = result.devices.length + " perangkat ditampilkan.";
  } catch (failure) {
    status.textContent = "Gagal memuat inventaris. " + failure.message;
  }
};
