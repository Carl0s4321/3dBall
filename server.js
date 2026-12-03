import { DurableObject } from "cloudflare:workers";

const BUILTINS = ["sticker1", "sticker2", "sticker3", "sticker4", "sticker5", "sticker6"]; // match src/stickers.js
const MIN_GAP_MS = 150; // per connection
const MAX_BYTES = 300_000; // enough for any 256x256 PNG
const MAX_SIDE = 256;
const UPLOADS_PER_HOUR = 20; // per IP address
const STALE_MS = 60_000; // a tab silent this long (no heartbeat) stops counting as online
const LIST_LIMIT = 48; // most stickers one list request can return
const MAX_TITLE = 60;
const MAX_NOTE = 280;
const MAX_LINKS = 3;
const MAX_LINK = 200;
const MAX_FACE_BYTES = 7_900_000; // one compressed snapshot face (row limit is 8 MB)

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

// Optional text typed by the uploader: trimmed, control characters removed
function cleanText(value, max, multiline = false) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new Error("not text");
  const controls = multiline ? /[\u0000-\u0009\u000B-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g;
  const text = value.replace(/\r\n?/g, "\n").replace(controls, " ").replace(multiline ? /[ \t]{2,}/g : / {2,}/g, " ").trim();
  if (!text) return null;
  if ([...text].length > max) throw new Error("too long");
  return text;
}

// Optional details sent with an upload (title, note, links, pin). Throws if anything is off.
function parseDetails(header) {
  if (!header) return { title: null, note: null, links: null, lat: null, lng: null };
  if (header.length > 8000) throw new Error("too big");
  const raw = JSON.parse(decodeURIComponent(header));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not an object");

  const list = raw.links ?? [];
  if (!Array.isArray(list) || list.length > MAX_LINKS) throw new Error("links");
  const links = list.map((link) => {
    if (typeof link !== "string" || link.length > MAX_LINK) throw new Error("link");
    const parsed = new URL(link);
    // web links only (never javascript: and similar), and no user:password@
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) throw new Error("link");
    if (parsed.href.length > 2 * MAX_LINK) throw new Error("link");
    return parsed.href;
  });

  let lat = null;
  let lng = null;
  if (raw.lat != null || raw.lng != null) {
    if (typeof raw.lat !== "number" || typeof raw.lng !== "number") throw new Error("pin");
    if (!(Math.abs(raw.lat) <= 90 && Math.abs(raw.lng) <= 180)) throw new Error("pin");
    lat = Math.round(raw.lat * 1e5) / 1e5;
    lng = Math.round(raw.lng * 1e5) / 1e5;
  }

  return {
    title: cleanText(raw.title, MAX_TITLE),
    note: cleanText(raw.note, MAX_NOTE, true),
    links: links.length ? JSON.stringify(links) : null,
    lat,
    lng,
  };
}

// A database row as the browser sees it. `n` is the position used for paging.
function toItem(row) {
  const item = { n: row.n, id: row.id, created: row.created };
  if (row.title) item.title = row.title;
  if (row.note) item.note = row.note;
  if (row.links) item.links = JSON.parse(row.links);
  if (row.lat != null && row.lng != null) {
    item.lat = row.lat;
    item.lng = row.lng;
  }
  return item;
}

const hex = (buffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

const sha256 = (data) => crypto.subtle.digest("SHA-256", data);

// Compare hashes so response timing reveals nothing about the token
async function isAdmin(request, token) {
  if (!token) return false;
  const encode = (s) => new TextEncoder().encode(s);
  const [a, b] = await Promise.all(
    [request.headers.get("Authorization") ?? "", `Bearer ${token}`].map(
      async (s) => new Uint8Array(await sha256(encode(s)))
    )
  );
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

// Accept only a small, still PNG with nothing appended to it
export function isValidPng(bytes) {
  if (bytes.length < 45 || bytes.length > MAX_BYTES) return false;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!signature.every((b, i) => bytes[i] === b)) return false;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let first = true;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    if (first) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = view.getUint32(offset + 8);
      const height = view.getUint32(offset + 12);
      if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) return false;
      first = false;
    }
    if (type === "acTL") return false; // animated PNG
    if (type === "IEND") return end === bytes.length;
    offset = end;
  }
  return false;
}

// Never trust the browser: accept only well-formed sticker events
function parseEvent(raw) {
  try {
    if (typeof raw !== "string" || raw.length > 400) return null;
    const { sticker, c, u, size } = JSON.parse(raw);
    const unit = (v) =>
      Array.isArray(v) && v.length === 3 && v.every(Number.isFinite) &&
      Math.abs(Math.hypot(...v) - 1) < 0.01;
    const ok =
      typeof sticker === "string" &&
      unit(c) && unit(u) &&
      Math.abs(c[0] * u[0] + c[1] * u[1] + c[2] * u[2]) < 0.01 &&
      typeof size === "number" && size >= 0.1 && size <= 0.6;
    return ok ? { sticker, c, u, size } : null;
  } catch {
    return null;
  }
}

// One instance = one shared globe. It numbers every sticker,
// so every visitor paints them in the same order.
export class Globe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.departed = new WeakSet(); // sockets that have disconnected
    this.announcing = null;
    this.lastCount = -1;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, sticker TEXT NOT NULL, data TEXT NOT NULL)"
    );
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS uploads (
         id TEXT PRIMARY KEY, status TEXT NOT NULL, data BLOB,
         ip TEXT NOT NULL, created INTEGER NOT NULL)`
    );
    // Details were added later, so older databases get the new columns here
    for (const column of ["title TEXT", "note TEXT", "links TEXT", "lat REAL", "lng REAL"]) {
      try {
        this.sql.exec(`ALTER TABLE uploads ADD COLUMN ${column}`);
      } catch {
        // already there
      }
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS uploads_by_ip ON uploads (ip, created)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS uploads_by_age ON uploads (created)");
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS snapshots (
         seq INTEGER NOT NULL, face INTEGER NOT NULL, resolution INTEGER NOT NULL,
         data BLOB NOT NULL, PRIMARY KEY (seq, face))`
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', 1)");
  }

  rows(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }

  // The epoch changes whenever history is rewritten, telling browsers to repaint
  epoch() {
    return this.rows("SELECT value FROM meta WHERE key = 'epoch'")[0].value;
  }

  upload(id) {
    return this.rows("SELECT status, data FROM uploads WHERE id = ?", id)[0];
  }

  itemById(id) {
    return toItem(
      this.rows(
        "SELECT rowid AS n, id, created, title, note, links, lat, lng FROM uploads WHERE id = ?", id
      )[0]
    );
  }

  // One page of uploaded stickers, newest first. `before` is the last `n` already seen.
  listUploads(url) {
    const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(LIST_LIMIT, Math.max(1, Number(url.searchParams.get("limit")) || 24));
    const rows = this.rows(
      `SELECT rowid AS n, id, created, title, note, links, lat, lng FROM uploads
       WHERE status = 'live' AND rowid < ? ORDER BY rowid DESC LIMIT ?`,
      before, limit
    );
    return json({ items: rows.map(toItem), next: rows.length === limit ? rows.at(-1).n : null });
  }

  // The newest snapshot that has all twelve faces
  latestSnapshot(resolution) {
    return this.rows(
      `SELECT seq FROM snapshots WHERE resolution = ?
       GROUP BY seq HAVING COUNT(*) = 12 ORDER BY seq DESC LIMIT 1`,
      resolution
    )[0];
  }

  broadcast(body) {
    const message = JSON.stringify(body);
    for (const peer of this.ctx.getWebSockets()) {
      try {
        peer.send(message);
      } catch {
        // that visitor is disconnecting
      }
    }
  }

  // People, not connections: one tab can briefly own several sockets (a page
  // reload, React dev mode, a reconnect), and a closed browser can leave a dead
  // one behind. Each tab has an id, and a tab that stopped pinging is dropped.
  onlineCount() {
    const now = Date.now();
    const people = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1 || this.departed.has(ws)) continue;
      const info = ws.deserializeAttachment() ?? {};
      if (now - (info.seen ?? now) > STALE_MS) continue;
      people.add(info.id ?? ws);
    }
    return people.size;
  }

  // Joins and leaves that happen close together are combined into one message,
  // and nothing is sent if the number didn't change.
  announceOnline() {
    this.announcing ??= setTimeout(() => {
      this.announcing = null;
      const count = this.onlineCount();
      if (count === this.lastCount) return;
      this.lastCount = count;
      this.broadcast({ type: "online", count });
    }, 500);
  }

  webSocketClose(ws) {
    this.departed.add(ws);
    try {
      ws.close(1000, "bye"); // finish the goodbye so the socket really goes away
    } catch {
      // already closed
    }
    this.announceOnline();
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/ws") return this.connect(request, url);

    if (path === "/api/stickers" && request.method === "GET") return this.listUploads(url);

    if (path === "/api/stickers" && request.method === "POST") {
      return this.receiveUpload(request, url);
    }

    const image = path.match(/^\/api\/stickers\/([a-f0-9]{64})$/);
    if (image && request.method === "GET") {
      const row = this.upload(image[1]);
      if (row?.status !== "live") return json({ error: "Not found" }, 404);
      return this.png(row.data, "public, max-age=3600");
    }

    const face = path.match(/^\/api\/snapshot\/(\d+)\/(\d+)\/(\d|1[01])$/);
    if (face && request.method === "GET") {
      const [, epoch, seq, index] = face.map(Number);
      const row =
        epoch === this.epoch() &&
        this.rows("SELECT data FROM snapshots WHERE seq = ? AND face = ?", seq, index)[0];
      if (!row) return json({ error: "Not found" }, 404);
      return new Response(row.data, {
        headers: { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=86400" },
      });
    }

    if (path.startsWith("/api/admin/")) return this.admin(request, url);

    return json({ error: "Not found" }, 404);
  }

  png(data, cache) {
    return new Response(data, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": cache,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  connect(request, url) {
    if (request.headers.get("Upgrade") !== "websocket") return json({ error: "Expected WebSocket" }, 426);
    if (request.headers.get("Origin") !== url.origin) return json({ error: "Forbidden" }, 403);

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server); // lets the object sleep while idle
    const given = url.searchParams.get("id") ?? "";
    const id = /^[a-zA-Z0-9-]{8,40}$/.test(given) ? given : crypto.randomUUID();
    server.serializeAttachment({ id, seen: Date.now(), last: 0 });

    const epoch = this.epoch();
    // A returning visitor only needs what they missed. A new one (or anyone, after
    // history was rewritten) starts from the latest snapshot, if there is one.
    const sameHistory = Number(url.searchParams.get("epoch")) === epoch;
    let after = sameHistory ? Number(url.searchParams.get("after")) || 0 : 0;
    let snapshot = null;
    if (after === 0) {
      snapshot = this.latestSnapshot(Number(url.searchParams.get("resolution"))) ?? null;
      after = snapshot?.seq ?? 0;
    }
    server.send(JSON.stringify({ type: "hello", epoch, snapshot, online: this.onlineCount() }));
    const history = this.rows("SELECT seq, data FROM events WHERE seq > ? ORDER BY seq", after);
    for (let i = 0; i < history.length; i += 500) {
      const events = history.slice(i, i + 500).map((r) => ({ seq: r.seq, ...JSON.parse(r.data) }));
      server.send(JSON.stringify({ type: "events", events }));
    }

    this.announceOnline();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    const now = Date.now();
    const info = ws.deserializeAttachment() ?? {};
    ws.serializeAttachment({ ...info, seen: now });
    if (raw === "ping") return this.announceOnline(); // heartbeat: this tab is still here
    if (now - (info.last ?? 0) < MIN_GAP_MS) return;

    const event = parseEvent(raw);
    if (!event) return;
    if (!BUILTINS.includes(event.sticker) && this.upload(event.sticker)?.status !== "live") return;
    ws.serializeAttachment({ ...info, seen: now, last: now });

    const { seq } = this.sql
      .exec(
        "INSERT INTO events (sticker, data) VALUES (?, ?) RETURNING seq",
        event.sticker, JSON.stringify(event)
      )
      .one();
    this.broadcast({ type: "events", events: [{ seq, ...event }] });
  }

  async receiveUpload(request, url) {
    if (request.headers.get("Origin") !== url.origin) return json({ error: "Forbidden" }, 403);
    let details;
    try {
      details = parseDetails(request.headers.get("X-Sticker-Details"));
    } catch {
      return json({ error: "Those details aren't valid" }, 400);
    }
    const declared = Number(request.headers.get("Content-Length"));
    if (declared > MAX_BYTES) return json({ error: "Image is too large" }, 413);

    // Finish all the waiting first, so the checks and insert below can't interleave
    const body = await request.arrayBuffer();
    if (!isValidPng(new Uint8Array(body))) return json({ error: "Not a valid sticker image" }, 400);
    const id = hex(await sha256(body)); // identical images share one entry
    const address = request.headers.get("CF-Connecting-IP") ?? "local";
    const ip = hex(await sha256(new TextEncoder().encode(address)));

    const existing = this.upload(id);
    if (existing?.status === "removed") return json({ error: "That image isn't allowed" }, 403);
    if (existing) return json({ id, item: this.itemById(id) });

    const now = Date.now();
    const recent = this.rows(
      "SELECT COUNT(*) AS n FROM uploads WHERE ip = ? AND created > ?", ip, now - 3_600_000
    )[0].n;
    if (recent >= UPLOADS_PER_HOUR) return json({ error: "Upload limit reached. Try again later" }, 429);

    this.sql.exec(
      `INSERT INTO uploads (id, status, data, ip, created, title, note, links, lat, lng)
       VALUES (?, 'live', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, body, ip, now, details.title, details.note, details.links, details.lat, details.lng
    );
    const item = this.itemById(id);
    this.broadcast({ type: "uploaded", item }); // everyone gets it right away
    return json({ id, item }, 201);
  }

  // Optional clean-up tools. Disabled unless ADMIN_TOKEN is set.
  async admin(request, url) {
    const path = url.pathname;
    if (!(await isAdmin(request, this.env.ADMIN_TOKEN))) return json({ error: "Wrong token" }, 401);

    if (path === "/api/admin/snapshot" && request.method === "POST") {
      return this.receiveSnapshot(request, url);
    }

    if (path === "/api/admin/stickers" && request.method === "GET") {
      return json(
        this.rows("SELECT id FROM uploads WHERE status = 'live' ORDER BY created DESC LIMIT 200")
      );
    }

    if (path === "/api/admin/clear" && request.method === "POST") {
      this.sql.exec("DELETE FROM events");
      this.rewrite();
      return json({ ok: true });
    }

    const match = path.match(/^\/api\/admin\/stickers\/([a-f0-9]{64})\/(image|remove)$/);
    const row = match && this.upload(match[1]);
    if (!row || row.status === "removed") return json({ error: "Not found" }, 404);
    const [, id, action] = match;

    if (action === "image" && request.method === "GET") return this.png(row.data, "no-store");
    if (action !== "remove" || request.method !== "POST") return json({ error: "Method not allowed" }, 405);

    // Keep the id as a ban so the same image can't be uploaded again
    this.sql.exec("UPDATE uploads SET status = 'removed', data = NULL, title = NULL, note = NULL, links = NULL, lat = NULL, lng = NULL WHERE id = ?", id);
    this.sql.exec("DELETE FROM events WHERE sticker = ?", id); // erase it from the globe
    this.broadcast({ type: "removed", id });
    this.rewrite();
    return json({ ok: true });
  }

  // Stores one face. Only the admin can call this, because everyone trusts the result.
  async receiveSnapshot(request, url) {
    const [epoch, seq, face, resolution] = ["epoch", "seq", "face", "resolution"].map((name) =>
      Number(url.searchParams.get(name) ?? NaN)
    );
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_FACE_BYTES) return json({ error: "Snapshot face is too large" }, 413);

    const newest = this.rows("SELECT MAX(seq) AS seq FROM events")[0].seq ?? 0;
    const valid =
      [seq, face, resolution].every(Number.isInteger) &&
      seq > 0 && seq <= newest && face >= 0 && face <= 11 && resolution > 0 && body.byteLength > 0;
    if (!valid) return json({ error: "Invalid snapshot" }, 400);
    if (epoch !== this.epoch()) return json({ error: "History changed. Reload and try again" }, 409);

    this.sql.exec(
      "INSERT OR REPLACE INTO snapshots (seq, face, resolution, data) VALUES (?, ?, ?, ?)",
      seq, face, resolution, body
    );
    const complete = this.latestSnapshot(resolution);
    if (complete) this.sql.exec("DELETE FROM snapshots WHERE seq < ?", complete.seq);
    return json({ ok: true });
  }

  // Bump the epoch and make everyone reconnect and repaint
  rewrite() {
    this.sql.exec("DELETE FROM snapshots"); // they may contain what was just removed
    this.sql.exec("UPDATE meta SET value = value + 1 WHERE key = 'epoch'");
    for (const peer of this.ctx.getWebSockets()) {
      try {
        peer.close(4000, "reload");
      } catch {
        // already closing
      }
    }
  }
}

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/ws" || pathname.startsWith("/api/")) {
      return env.GLOBE.getByName("main").fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
};
