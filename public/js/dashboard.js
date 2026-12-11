const map = L.map("map").setView([26.769201853397057, 75.83967731890976], 15);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  maxZoom: 19
}).addTo(map);

const socket = io();
const markers = new Map();
let vehicles = [];

function markerIcon(status) {
  const color = status === "offline" ? "#e15a5a" : "#20b879";
  return L.divIcon({
    className: "",
    html: `<div style="background:${color};width:18px;height:18px;border:3px solid white;border-radius:50%;box-shadow:0 1px 7px #0005"></div>`,
    iconSize: [18,18], iconAnchor: [9,9]
  });
}

function normalizeStatus(status) {
  return status === "offline" ? "offline" : "online";
}

function renderList() {
  const sorted = [...vehicles].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  document.getElementById("vehicleCount").textContent = sorted.length;
  document.getElementById("onlineCount").textContent = sorted.filter(v => normalizeStatus(v.status) === "online").length;
  document.getElementById("offlineCount").textContent = sorted.filter(v => normalizeStatus(v.status) === "offline").length;
  document.getElementById("vehicleList").innerHTML = sorted.length
    ? sorted.map(v => {
        const status = normalizeStatus(v.status);
        return `
        <div class="vehicle">
          <div><strong>${escapeHtml(v.id)}</strong><small>${escapeHtml(v.driver || "Assigned driver")} · ${Number(v.speed || 0)} km/h</small></div>
          <span class="status ${status}">● ${status.toUpperCase()}</span>
        </div>`;
      }).join("")
    : `<div class="vehicle"><div><strong>Waiting for GPS…</strong><small>No coordinates received yet</small></div></div>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
}

function upsertVehicle(vehicle, options = {}) {
  const index = vehicles.findIndex(v => v.id === vehicle.id);
  const existing = index >= 0 ? vehicles[index] : null;
  if (
    options.fromSnapshot &&
    existing?.updatedAt &&
    vehicle.updatedAt &&
    new Date(existing.updatedAt) > new Date(vehicle.updatedAt)
  ) {
    return;
  }

  const normalized = { ...vehicle, status: normalizeStatus(vehicle.status) };
  if (index >= 0) vehicles[index] = { ...existing, ...normalized };
  else vehicles.push(normalized);

  if (
    normalized.lat != null && normalized.lng != null &&
    normalized.lat !== "" && normalized.lng !== "" &&
    Number.isFinite(Number(normalized.lat)) && Number.isFinite(Number(normalized.lng))
  ) {
    const position = [Number(normalized.lat), Number(normalized.lng)];
    let marker = markers.get(normalized.id);
    const isFirstMarker = markers.size === 0;
    if (marker) {
      marker.setLatLng(position).setIcon(markerIcon(normalized.status));
    } else {
      marker = L.marker(position, { icon: markerIcon(normalized.status) }).addTo(map);
      markers.set(normalized.id, marker);
      if (isFirstMarker) map.setView(position, Math.max(map.getZoom(), 15));
    }
    const popupHtml = `<b>${escapeHtml(normalized.id)}</b><br>${escapeHtml(normalized.status)} · ${Number(normalized.speed || 0)} km/h`;
    if (marker.getPopup()) marker.setPopupContent(popupHtml);
    else marker.bindPopup(popupHtml);
  }
  renderList();
}

function setConnectionState(text, connected) {
  const el = document.getElementById("connection");
  el.textContent = text;
  el.classList.toggle("disconnected", !connected);
}

async function loadVehicles() {
  try {
    const response = await fetch("/api/vehicles");
    if (!response.ok) throw new Error("Could not load vehicles");
    (await response.json()).forEach(v => upsertVehicle(v, { fromSnapshot: true }));
    renderList();
  } catch (error) {
    console.error(error);
    setConnectionState("API unavailable", false);
  }
}

socket.on("connect", () => setConnectionState("● Connected", true));
socket.on("disconnect", () => setConnectionState("Disconnected", false));
socket.on("vehicles:snapshot", list => {
  list.forEach(v => upsertVehicle(v, { fromSnapshot: true }));
  renderList();
});
socket.on("location:update", data => upsertVehicle(data.vehicle));
socket.on("vehicle:status", vehicle => upsertVehicle(vehicle));

loadVehicles();
