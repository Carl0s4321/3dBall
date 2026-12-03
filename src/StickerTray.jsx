import { useEffect, useRef, useState } from "react";
import { stickerUrl } from "./stickers";
import { useStickerList } from "./useStickerList";
import MapView from "./MapView";

const PEEK = 128; // px height of the closed tray
const HOLD_MS = 450; // press this long to see a sticker's details
const HOVER_MS = 350; // mouse rests on a card this long
const LEAVE_MS = 250; // grace period so the mouse can travel to the panel
const MOVE_SLOP = 8; // moving further than this is a scroll, not a hold

const mapLink = (lat, lng) =>
  `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=15/${lat}/${lng}`;

function Details({ item, onClose, floating, panelProps }) {
  if (item.builtin) {
    return (
      <Panel onClose={onClose} floating={floating} panelProps={panelProps}>
        <strong>Built-in sticker</strong>
      </Panel>
    );
  }
  return (
    <Panel onClose={onClose} floating={floating} panelProps={panelProps}>
      <strong style={{ fontSize: 15 }}>{item.title || "Untitled sticker"}</strong>
      <div style={{ color: "#b9bed3", marginTop: 2 }}>
        Posted {new Date(item.created).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
      </div>
      {item.lat != null && (
        <div style={{ marginTop: 8 }}>
          <MapView lat={item.lat} lng={item.lng} height={140} />
          <a href={mapLink(item.lat, item.lng)} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "#8fb0ff", fontSize: 12 }}>
            📍 {item.lat.toFixed(4)}, {item.lng.toFixed(4)} · open bigger map
          </a>
        </div>
      )}
      {item.note && <p style={{ margin: "8px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.note}</p>}
      {item.links?.map((href) => (
        <div key={href} style={{ marginTop: 6, overflowWrap: "anywhere" }}>
          🔗 <a href={href} target="_blank" rel="noopener noreferrer nofollow ugc" style={{ color: "#8fb0ff" }}>{href.replace(/^https?:\/\//, "")}</a>
        </div>
      ))}
    </Panel>
  );
}

function Panel({ children, onClose, floating, panelProps }) {
  return (
    <div
      role="dialog"
      aria-label="Sticker details"
      {...panelProps}
      style={{
        position: "absolute", left: 12, right: 12, zIndex: 5, ...(floating ? { bottom: "calc(100% + 8px)", margin: "0 auto", maxWidth: 420 } : { bottom: 12 }), maxHeight: "60%", overflowY: "auto",
        padding: 14, borderRadius: 14, background: "#10121b", border: "1px solid #3a3f55", boxShadow: "0 8px 30px #0008",
        font: "14px system-ui, sans-serif", color: "#fff",
      }}
    >
      <button type="button" aria-label="Close details" onClick={onClose} style={{ position: "absolute", top: 6, right: 8, background: "none", border: "none", color: "#fff", fontSize: 18, cursor: "pointer" }}>×</button>
      {children}
    </div>
  );
}

export default function StickerTray({ selected, onSelect, added, removedIds, onAdd }) {
  const { items, loadMore, loading, failed, done } = useStickerList(added, removedIds);
  const [open, setOpen] = useState(false);
  const [drag, setDrag] = useState(null); // live height while dragging the handle
  const [shown, setShown] = useState(null); // item whose details are visible
  const [by, setBy] = useState("hold"); // how it was opened: "hold" stays until closed, "hover" goes away with the mouse
  const hover = useRef({ show: 0, hide: 0 });
  const scroller = useRef(null);
  const sentinel = useRef(null);
  const hold = useRef({ timer: 0, x: 0, y: 0, fired: false });
  const dragStart = useRef(null);

  const openHeight = () => Math.min(window.innerHeight * 0.75, 640);

  // Load the next batch only when the end of the list scrolls into view
  useEffect(() => {
    const end = sentinel.current;
    if (!end || done || failed) return;
    const watcher = new IntersectionObserver(
      ([entry]) => entry.isIntersecting && loadMore(),
      { root: scroller.current }
    );
    watcher.observe(end);
    return () => watcher.disconnect();
  }, [items.length, done, failed, loadMore, open]);

  // Handle: drag up/down, or tap to toggle
  const onHandleDown = (e) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = { y: e.clientY, from: open ? openHeight() : PEEK, moved: false };
  };
  const onHandleMove = (e) => {
    const s = dragStart.current;
    if (!s) return;
    const dy = s.y - e.clientY;
    if (Math.abs(dy) > 4) s.moved = true;
    setDrag(Math.max(PEEK, Math.min(openHeight(), s.from + dy)));
  };
  const onHandleUp = () => {
    const s = dragStart.current;
    dragStart.current = null;
    if (!s) return;
    if (!s.moved) setOpen((v) => !v);
    else setOpen((drag ?? s.from) > (PEEK + openHeight()) / 2);
    setDrag(null);
  };

  // Press and hold a card for details; quick tap selects it
  const cancelHold = () => clearTimeout(hold.current.timer);

  // Mouse: rest on a card to see details, move away to hide them
  const hideSoon = () => {
    clearTimeout(hover.current.show);
    clearTimeout(hover.current.hide);
    hover.current.hide = setTimeout(() => setShown((s) => (by === "hover" ? null : s)), LEAVE_MS);
  };
  const onCardEnter = (e, item) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(hover.current.hide);
    clearTimeout(hover.current.show);
    hover.current.show = setTimeout(() => {
      setBy("hover");
      setShown(item);
    }, HOVER_MS);
  };
  useEffect(() => () => { clearTimeout(hover.current.show); clearTimeout(hover.current.hide); }, []);
  const onCardDown = (e, item) => {
    const h = hold.current;
    h.fired = false;
    h.x = e.clientX;
    h.y = e.clientY;
    clearTimeout(h.timer);
    h.timer = setTimeout(() => {
      h.fired = true;
      setBy("hold");
      setShown(item);
      navigator.vibrate?.(10);
    }, HOLD_MS);
  };
  const onCardMove = (e) => {
    const h = hold.current;
    if (Math.hypot(e.clientX - h.x, e.clientY - h.y) > MOVE_SLOP) cancelHold();
  };
  const onCardClick = (item) => {
    if (hold.current.fired) return; // that was a hold, not a tap
    onSelect(item.id);
    setShown(null);
    setOpen(false);
  };

  const height = drag ?? (open ? openHeight() : PEEK);
  const expanded = height > PEEK + 40;

  return (
    <div
      style={{
        position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 3, height,
        transition: drag === null ? "height 0.25s ease" : "none",
        display: "flex", flexDirection: "column",
        background: "#1a1d2bf2", backdropFilter: "blur(8px)", borderRadius: "18px 18px 0 0",
        boxShadow: "0 -6px 24px #0006", color: "#fff", font: "14px system-ui, sans-serif",
      }}
    >
      <div
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleUp}
        role="button"
        tabIndex={0}
        aria-label={open ? "Collapse stickers" : "Open all stickers"}
        aria-expanded={open}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setOpen((v) => !v)}
        style={{ padding: "10px 0 6px", cursor: "grab", touchAction: "none", display: "grid", placeItems: "center" }}
      >
        <span style={{ width: 44, height: 5, borderRadius: 3, background: "#555a70" }} />
      </div>

      <div style={{ padding: "0 16px 6px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong>Stickers</strong>
        <button
          type="button"
          onClick={onAdd}
          style={{ padding: "6px 12px", borderRadius: 999, border: "1px solid #555a70", background: "#23273a", color: "#fff", cursor: "pointer" }}
        >
          + Add yours
        </button>
      </div>

      <div
        ref={scroller}
        onScroll={cancelHold}
        style={{
          flex: 1, minHeight: 0, padding: "4px 16px 16px",
          display: expanded ? "grid" : "flex",
          gridTemplateColumns: "repeat(auto-fill, minmax(92px, 1fr))",
          gap: 10, alignContent: "start",
          overflowX: expanded ? "hidden" : "auto",
          overflowY: expanded ? "auto" : "hidden",
          overscrollBehavior: "contain",
        }}
      >
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-label={item.title || (item.builtin ? "Built-in sticker" : "Uploaded sticker")}
            aria-pressed={selected === item.id}
            onPointerDown={(e) => onCardDown(e, item)}
            onPointerMove={onCardMove}
            onPointerUp={cancelHold}
            onPointerEnter={(e) => onCardEnter(e, item)}
            onPointerLeave={() => { cancelHold(); hideSoon(); }}
            onPointerCancel={cancelHold}
            onContextMenu={(e) => e.preventDefault()}
            onClick={() => onCardClick(item)}
            style={{
              flex: "none", width: expanded ? "auto" : 76, aspectRatio: "1", padding: 8, cursor: "pointer",
              borderRadius: 14, background: selected === item.id ? "#3a3f55" : "#23273a",
              border: selected === item.id ? "2px solid #fff" : "2px solid #2d3248",
              userSelect: "none", WebkitTouchCallout: "none",
            }}
          >
            <img
              src={stickerUrl(item.id)}
              alt=""
              loading="lazy"
              draggable={false}
              style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", pointerEvents: "none" }}
            />
          </button>
        ))}

        <div ref={sentinel} style={{ flex: "none", gridColumn: "1 / -1", width: expanded ? "auto" : 40, minHeight: 24, display: "grid", placeItems: "center", color: "#8b91a8", fontSize: 12 }}>
          {failed ? (
            <button type="button" onClick={loadMore} style={{ background: "none", border: "none", color: "#8fb0ff", cursor: "pointer" }}>Retry</button>
          ) : loading ? "Loading..." : done && expanded ? "That's all of them" : null}
        </div>
      </div>

      {shown && (
        <Details
          item={shown}
          onClose={() => setShown(null)}
          floating={!expanded}
          panelProps={{
            onPointerEnter: () => clearTimeout(hover.current.hide),
            onPointerLeave: hideSoon,
          }}
        />
      )}
    </div>
  );
}
