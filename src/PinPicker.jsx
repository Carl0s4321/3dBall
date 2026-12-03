import { useEffect, useRef, useState } from "react";
import { ATTRIBUTION, TILES, loadLeaflet } from "./MapView";

// Full-screen map. Drag the map under the fixed pin (or tap to move it), then Save.
export default function PinPicker({ open, initial, onClose, onSave }) {
  const dialog = useRef(null);
  const box = useRef(null);
  const map = useRef(null);
  const [center, setCenter] = useState(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const el = dialog.current;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setMessage("");
    loadLeaflet().then((L) => {
      if (cancelled || !box.current) return;
      const start = initial ? [initial.lat, initial.lng] : [20, 0];
      const m = L.map(box.current, { center: start, zoom: initial ? 15 : 2, worldCopyJump: true });
      L.tileLayer(TILES, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(m);
      const update = () => {
        const c = m.getCenter().wrap();
        setCenter({ lat: c.lat, lng: c.lng });
      };
      m.on("move", update);
      m.on("click", (e) => m.panTo(e.latlng)); // tap anywhere to put the pin there
      update();
      map.current = m;
      setTimeout(() => m.invalidateSize(), 50); // the dialog was just shown
      if (!initial && navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          ({ coords }) => !cancelled && m.setView([coords.latitude, coords.longitude], 15),
          () => {},
          { timeout: 8000 }
        );
      }
    });
    return () => {
      cancelled = true;
      map.current?.remove();
      map.current = null;
    };
  }, [open, initial]);

  const locate = () => {
    if (!navigator.geolocation) return setMessage("This browser can't share a location.");
    setMessage("");
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => map.current?.setView([coords.latitude, coords.longitude], 16),
      () => setMessage("Couldn't get your location. Drag the map instead."),
      { timeout: 10000 }
    );
  };

  const pillStyle = { padding: "8px 14px", borderRadius: 999, border: "1px solid #555a70", background: "#23273a", color: "#fff", cursor: "pointer", font: "14px system-ui, sans-serif" };

  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      style={{ border: "none", padding: 0, width: "min(640px, 100%)", height: "min(560px, 100dvh)", maxWidth: "100%", maxHeight: "100dvh", borderRadius: 16, background: "#23273a", color: "#fff", overflow: "hidden" }}
    >
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        <div ref={box} style={{ position: "absolute", inset: 0 }} />

        {/* fixed pin: its tip is the exact centre of the map */}
        <div style={{ position: "absolute", left: "50%", top: "50%", zIndex: 1000, pointerEvents: "none", fontSize: 36, lineHeight: "36px", transform: "translate(-50%, -100%)", filter: "drop-shadow(0 3px 3px #0008)" }}>📍</div>

        <div style={{ position: "absolute", top: 12, left: 12, right: 12, zIndex: 1000, display: "flex", justifyContent: "space-between", gap: 8, pointerEvents: "none" }}>
          <span style={{ ...pillStyle, pointerEvents: "auto", cursor: "default", fontVariantNumeric: "tabular-nums" }}>
            {message || (center ? `${center.lat.toFixed(5)}, ${center.lng.toFixed(5)}` : "Loading map...")}
          </span>
          <button type="button" onClick={locate} style={{ ...pillStyle, pointerEvents: "auto" }}>📍 My location</button>
        </div>

        <div style={{ position: "absolute", bottom: 24, left: 12, right: 12, zIndex: 1000, display: "flex", justifyContent: "center", gap: 8 }}>
          <button type="button" onClick={onClose} style={pillStyle}>Cancel</button>
          <button
            type="button"
            disabled={!center}
            onClick={() => {
              onSave({ lat: Math.round(center.lat * 1e5) / 1e5, lng: Math.round(center.lng * 1e5) / 1e5 });
              onClose();
            }}
            style={{ ...pillStyle, background: "#4f7cff", border: "1px solid #4f7cff" }}
          >
            Save this pin
          </button>
        </div>
      </div>
    </dialog>
  );
}
