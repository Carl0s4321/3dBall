import { useCallback, useEffect, useRef, useState } from "react";
import { invalidate } from "@react-three/fiber";
import { loadSnapshot } from "./snapshot";

const MAX_ADDED = 200;
const newId = () =>
  crypto.randomUUID?.() ??
  Array.from({ length: 4 }, () => Math.random().toString(16).slice(2, 10)).join("");

// Live connection to the shared globe.
// `queue` holds stickers waiting to be painted. A new queue object means
// "start from a blank sphere", so key the sphere by queue.id.
export function useGlobe(resolution) {
  const [queue, setQueue] = useState({ id: 0, items: [] });
  const [added, setAdded] = useState([]); // uploads that arrived while this page was open
  const [removedIds, setRemovedIds] = useState([]); // stickers a moderator took down
  const [online, setOnline] = useState(false);
  const [onlineCount, setOnlineCount] = useState(null);
  const [reloadCount, setReloadCount] = useState(0);
  const socket = useRef(null);
  const queueId = useRef(0);
  const skipSnapshot = useRef(false); // set if a download fails
  const clientId = useRef(null); // identifies this tab to the server
  clientId.current ??= newId();

  // Newest first
  const addUpload = useCallback((item) => {
    setAdded((list) => [item, ...list.filter((other) => other.id !== item.id)].slice(0, MAX_ADDED));
  }, []);

  const reload = useCallback(() => setReloadCount((n) => n + 1), []);

  useEffect(() => {
    let current;
    let epoch = null;
    let lastSeq = 0;
    let retry;
    let retryLoad;
    let heartbeat;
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
        `${protocol}://${location.host}/ws?after=${lastSeq}&epoch=${epoch ?? 0}&resolution=${wanted}&id=${clientId.current}`
      );
      socket.current = ws;

      ws.onopen = () => {
        clearInterval(heartbeat);
        // tells the server this tab is still here
        heartbeat = setInterval(() => ws.readyState === 1 && ws.send("ping"), 20000);
      };

      ws.onmessage = ({ data }) => {
        if (stopped) return;
        const message = JSON.parse(data);
        if (message.type === "hello") {
          if (epoch !== null && message.epoch !== epoch) startFresh();
          epoch = message.epoch;
          current.epoch = epoch;
          if (message.snapshot) fetchSnapshot(current, message.snapshot.seq);
          if (message.online) setOnlineCount(message.online);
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
          addUpload(message.item);
        } else if (message.type === "removed") {
          setRemovedIds((list) => [...list, message.id]);
          setAdded((list) => list.filter((item) => item.id !== message.id));
        }
      };
      ws.onclose = () => {
        clearInterval(heartbeat);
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
      clearInterval(heartbeat);
      socket.current.close();
    };
  }, [reloadCount, resolution, addUpload, reload]);

  // Returns false if the sticker couldn't be sent
  const send = useCallback((event) => {
    if (socket.current?.readyState !== WebSocket.OPEN) return false;
    socket.current.send(JSON.stringify(event));
    return true;
  }, []);

  return { queue, added, removedIds, online, onlineCount, send, reload, addUpload };
}
