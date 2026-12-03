import { useEffect, useRef } from "react";

// Open-source maps: Leaflet + OpenStreetMap tiles. No account or API key needed.
let leaflet; // loaded the first time a map is needed, so the globe loads faster
export async function loadLeaflet() {
  if (!leaflet) {
    const [module] = await Promise.all([import("leaflet"), import("leaflet/dist/leaflet.css")]);
    leaflet = module.default ?? module;
  }
  return leaflet;
}

export const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

const pinIcon = (L) =>
  L.divIcon({
    className: "",
    html: '<div style="font-size:30px;line-height:30px;transform:translate(-50%,-100%);filter:drop-shadow(0 2px 2px #0008)">📍</div>',
    iconSize: [0, 0],
  });

// A small read-only map with a pin on it
export default function MapView({ lat, lng, zoom = 14, height = 150 }) {
  const box = useRef(null);

  useEffect(() => {
    let map;
    let cancelled = false;
    loadLeaflet().then((L) => {
      if (cancelled || !box.current) return;
      map = L.map(box.current, {
        center: [lat, lng],
        zoom,
        zoomControl: false,
        dragging: false,
        scrollWheelZoom: false,
        doubleClickZoom: false,
        touchZoom: false,
        boxZoom: false,
        keyboard: false,
        attributionControl: true,
      });
      L.tileLayer(TILES, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(map);
      L.marker([lat, lng], { icon: pinIcon(L), interactive: false }).addTo(map);
    });
    return () => {
      cancelled = true;
      map?.remove();
    };
  }, [lat, lng, zoom]);

  return <div ref={box} style={{ height, borderRadius: 10, overflow: "hidden", background: "#1a1d2b" }} />;
}
