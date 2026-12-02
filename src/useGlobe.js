import { useCallback, useEffect, useRef, useState } from "react";
import { invalidate } from "@react-three/fiber";
import { loadSnapshot } from "./snapshot";

const visitorStorageKey = "sticker-globe:visitor";
let visitorId;
try {
  visitorId = localStorage.getItem(visitorStorageKey);
  if (!visitorId) {
    visitorId = crypto.randomUUID();
    localStorage.setItem(visitorStorageKey, visitorId);
  }
} catch {
  visitorId = crypto.randomUUID();
}

// Live connection to the shared globe.
// `queue` holds stickers waiting to be painted. A new queue object means
// "start from a blank sphere", so key the sphere by queue.id.
export function useGlobe(resolution) {
  const [queue, setQueue] = useState({ id: 0, items: [] });
  const [uploads, setUploads] = useState(null); // null until connected once
  const [online, setOnline] = useState(false);
  const [onlineCount, setOnlineCount] = useState(null);
  const [removed, setRemoved] = useState(null); // last sticker taken down
  const [reloadCount, setReloadCount] = useState(0);
  const socket = useRef(null);
  const queueId = useRef(0);
  const skipSnapshot = useRef(false); // set if a download fails

  // Newest first, matching the 40 the server sends
  const addUpload = useCallback((id) => {
    setUploads((list) => [id, ...(list ?? []).filter((other) => other !== id)].slice(0, 40));
  }, []);

  const reload = useCallback(() => setReloadCount((n) => n + 1), []);

  useEffect(() => {
    let current;
    let epoch = null;
    let lastSeq = 0;
    let retry;
    let retryLoad;
    let stopped = false;

    const startFresh = () => {
      // seq = last sticker painted; snapshot = saved paint still to be applied
      current = { id: ++queueId.current, items: [], seq: 0, snapshot: null };
      lastSeq = 0;
      setQueue(current);
    };
    startFresh();

    // Download saved paint. Newer stickers wait in the queue until it's applied.
    const fetchSnapshot = async (queue, seq) => {
      lastSeq = seq;
      queue.snapshot = { seq, faces: null };
      try {
        queue.snapshot.faces = await loadSnapshot({ epoch: queue.epoch, seq }, resolution);
        invalidate();
      } catch {
        // Start over shortly, replaying the full history instead
        if (stopped || queue !== current) return;
        skipSnapshot.current = true;
        retryLoad = setTimeout(reload, 1000);
      }
    };

    const connect = () => {
      const protocol = location.protocol === "https:" ? "wss" : "ws";
      const wanted = skipSnapshot.current ? 0 : resolution; // 0 = no snapshot
      const ws = new WebSocket(
        `${protocol}://${location.host}/ws?after=${lastSeq}&epoch=${epoch ?? 0}&resolution=${wanted}&visitor=${encodeURIComponent(visitorId)}`
      );
      socket.current = ws;

      ws.onmessage = ({ data }) => {
        if (stopped) return;
        const message = JSON.parse(data);
        if (message.type === "hello") {
          if (epoch !== null && message.epoch !== epoch) startFresh();
          epoch = message.epoch;
          current.epoch = epoch;
          if (message.snapshot) fetchSnapshot(current, message.snapshot.seq);
          setUploads(message.stickers);
          setOnline(true);
        } else if (message.type === "events") {
          for (const event of message.events) {
            lastSeq = event.seq;
            current.items.push(event);
          }
          invalidate();
        } else if (message.type === "online") {
          setOnlineCount(message.count);
        } else if (message.type === "uploaded") {
          addUpload(message.id);
        } else if (message.type === "removed") {
          setUploads((list) => list?.filter((id) => id !== message.id));
          setRemoved(message.id);
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        setOnline(false);
        // random delay so everyone doesn't reconnect at the same instant
        retry = setTimeout(connect, 1000 + Math.random() * 2000);
      };
    };
    connect();

    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(retryLoad);
      socket.current.close();
    };
  }, [reloadCount, resolution, addUpload, reload]);

  // Returns false if the sticker couldn't be sent
  const send = useCallback((event) => {
    if (socket.current?.readyState !== WebSocket.OPEN) return false;
    socket.current.send(JSON.stringify(event));
    return true;
  }, []);

  return { queue, uploads, removed, online, onlineCount, send, reload, addUpload };
}
