import { useEffect, useRef, useState } from "react";
import { uploadSticker } from "./stickers";
import MapView from "./MapView";
import PinPicker from "./PinPicker";

const field = {
  width: "100%",
  boxSizing: "border-box",
  padding: "8px 10px",
  borderRadius: 8,
  border: "1px solid #555a70",
  background: "#1a1d2b",
  color: "#fff",
  font: "inherit",
};
const label = { display: "block", marginTop: 12, fontSize: 13, color: "#b9bed3" };

export default function UploadDialog({ open, onClose, onUploaded }) {
  const dialog = useRef(null);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [links, setLinks] = useState([""]);
  const [pin, setPin] = useState(null); // { lat, lng } or nothing
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const el = dialog.current;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    if (!file) return setPreview(null);
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const reset = () => {
    setFile(null); setTitle(""); setNote(""); setLinks([""]); setPin(null); setError("");
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!file) return setError("Choose a picture first.");
    setError("");
    let details = {};
    try {
      const cleaned = links.map((l) => l.trim()).filter(Boolean).map((l) => {
        const href = /^[a-z][a-z0-9+.-]*:/i.test(l) ? l : `https://${l}`;
        const url = new URL(href);
        if (!/^https?:$/.test(url.protocol)) throw new Error("Links must start with http or https.");
        return url.href;
      });
      details = {
        title: title.trim() || undefined,
        note: note.trim() || undefined,
        links: cleaned.length ? cleaned : undefined,
        lat: pin?.lat,
        lng: pin?.lng,
      };
    } catch (e) {
      return setError(e instanceof TypeError ? "One of the links isn't a valid address." : e.message);
    }
    setBusy(true);
    try {
      const result = await uploadSticker(file, details);
      onUploaded(result);
      reset();
      onClose();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <dialog
      ref={dialog}
      onClose={onClose}
      onClick={(e) => e.target === dialog.current && !busy && onClose()}
      style={{ border: "none", borderRadius: 16, padding: 0, background: "#23273a", color: "#fff", width: "min(420px, calc(100% - 24px))", maxHeight: "90dvh", font: "14px system-ui, sans-serif" }}
    >
      <form onSubmit={submit} style={{ padding: 20 }}>
        <h2 style={{ margin: 0, fontSize: 18 }}>Add a sticker</h2>

        <label style={{ ...label, display: "flex", alignItems: "center", gap: 12, cursor: "pointer" }}>
          <span style={{ width: 72, height: 72, borderRadius: 12, background: "#1a1d2b", display: "grid", placeItems: "center", overflow: "hidden", flex: "none" }}>
            {preview ? <img src={preview} alt="" style={{ width: "100%", height: "100%", objectFit: "contain" }} /> : "＋"}
          </span>
          <span>{file ? file.name : "Choose a picture"}</span>
          <input type="file" accept="image/*" hidden onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>

        <label style={label}>Title (optional)
          <input style={field} value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Cat on a mailbox" />
        </label>

        <div style={label}>Where did you find it? (optional)
          {pin ? (
            <div style={{ marginTop: 6 }}>
              <MapView lat={pin.lat} lng={pin.lng} height={120} />
              <div style={{ display: "flex", gap: 12, marginTop: 6 }}>
                <button type="button" onClick={() => setPicking(true)} style={{ background: "none", border: "none", color: "#8fb0ff", cursor: "pointer", padding: 0 }}>Move pin</button>
                <button type="button" onClick={() => setPin(null)} style={{ background: "none", border: "none", color: "#ff8a8a", cursor: "pointer", padding: 0 }}>Remove pin</button>
              </div>
            </div>
          ) : (
            <button type="button" onClick={() => setPicking(true)} style={{ ...field, marginTop: 6, cursor: "pointer", textAlign: "left" }}>📍 Pick on map</button>
          )}
          <small>The pin is shown publicly. Share only what you're comfortable with.</small>
        </div>

        <label style={label}>Description (optional)
          <textarea style={{ ...field, resize: "vertical" }} rows={3} maxLength={280} value={note} onChange={(e) => setNote(e.target.value)} placeholder="A short story or note" />
        </label>

        <div style={label}>Links (optional, up to 3)
          {links.map((value, i) => (
            <input
              key={i}
              style={{ ...field, marginTop: 6 }}
              value={value}
              inputMode="url"
              placeholder="https://..."
              onChange={(e) => setLinks((list) => list.map((v, j) => (j === i ? e.target.value : v)))}
            />
          ))}
          {links.length < 3 && (
            <button type="button" onClick={() => setLinks((l) => [...l, ""])} style={{ marginTop: 6, background: "none", border: "none", color: "#8fb0ff", cursor: "pointer", padding: 0 }}>
              + Add another link
            </button>
          )}
        </div>

        <div role="alert" style={{ minHeight: 18, marginTop: 10, color: "#ff8a8a" }}>{error}</div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
          <button type="button" disabled={busy} onClick={onClose} style={{ ...field, width: "auto", cursor: "pointer" }}>Cancel</button>
          <button type="submit" disabled={busy} style={{ ...field, width: "auto", cursor: "pointer", background: "#4f7cff", border: "1px solid #4f7cff" }}>
            {busy ? "Uploading..." : "Upload"}
          </button>
        </div>
      </form>
    </dialog>
    <PinPicker open={picking} initial={pin} onClose={() => setPicking(false)} onSave={setPin} />
    </>
  );
}
