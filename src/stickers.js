import * as THREE from "three";

/* Built-in stickers are image files in public/stickers/ */

export const BUILTINS = ["sticker1", "sticker2", "sticker3", "sticker4", "sticker5", "sticker6"]; // match server.js

export function stickerUrl(id) {
  return BUILTINS.includes(id) ? `/stickers/${id}.webp` : `/api/stickers/${id}`;
}

/* Textures load on demand. Only the most recently used stay in GPU memory. */

export function createTextureCache(onLoad, limit = 128) {
  const cache = new Map(); // id -> { texture }
  const loader = new THREE.TextureLoader();

  const prepare = (texture) => {
    texture.colorSpace = THREE.SRGBColorSpace;
    return texture;
  };

  const load = (id, entry, attempt = 1) => {
    loader.load(
      stickerUrl(id),
      (texture) => {
        if (cache.get(id) !== entry) return texture.dispose();
        entry.texture = prepare(texture);
        onLoad();
      },
      undefined,
      () => {
        if (cache.get(id) !== entry) return;
        if (attempt < 3) return setTimeout(() => load(id, entry, attempt + 1), 1000 * attempt);
        entry.texture = null; // give up for now and skip this sticker
        onLoad();
      }
    );
  };

  return {
    // Returns a texture, undefined while loading, or null if unavailable
    get(id) {
      let entry = cache.get(id);
      if (entry) {
        cache.delete(id); // re-insert to mark as recently used
        cache.set(id, entry);
        return entry.texture;
      }
      entry = { texture: undefined };
      cache.set(id, entry);
      // anything that isn't a built-in or an upload id (old data) is skipped
      if (BUILTINS.includes(id) || /^[a-f0-9]{64}$/.test(id)) load(id, entry);
      else entry.texture = null;

      if (cache.size > limit) {
        const [oldest, old] = cache.entries().next().value;
        old.texture?.dispose();
        cache.delete(oldest);
      }
      return entry.texture;
    },
    dispose() {
      cache.forEach((entry) => entry.texture?.dispose());
      cache.clear();
    },
  };
}

/* Shrink an upload to a small still PNG (this also strips photo metadata) */

export async function prepareUpload(file) {
  // An <img> can read any picture format the browser can display, SVG included
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();

    const width = image.naturalWidth || 256; // some SVGs have no size
    const height = image.naturalHeight || 256;
    const scale = Math.min(1, 256 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);

    return await new Promise((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Empty image"))), "image/png")
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

// details (all optional): { title, note, links: [url], lat, lng }
export async function uploadSticker(file, details = {}) {
  let png;
  try {
    png = await prepareUpload(file);
  } catch {
    throw new Error("Couldn't read that image");
  }
  const headers = { "Content-Type": "image/png" };
  if (Object.values(details).some((v) => v !== undefined)) {
    headers["X-Sticker-Details"] = encodeURIComponent(JSON.stringify(details));
  }
  const response = await fetch("/api/stickers", { method: "POST", headers, body: png });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Upload failed");
  return result; // { id, item }
}
