import * as THREE from "three";

const BUILTIN_IMAGES = {
  star: "/stickers/sticker1.webp",
  heart: "/stickers/sticker2.webp",
  bolt: "/stickers/sticker3.webp",
  smile: "/stickers/sticker4.webp",
  flower: "/stickers/sticker5.webp",
  ring: "/stickers/sticker6.webp",
};

export const BUILTINS = Object.keys(BUILTIN_IMAGES); // match server.js

export function stickerUrl(id) {
  return BUILTIN_IMAGES[id] ?? `/api/stickers/${id}`;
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
      load(id, entry);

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

export async function uploadSticker(file) {
  let png;
  try {
    png = await prepareUpload(file);
  } catch {
    throw new Error("Couldn't read that image");
  }
  const response = await fetch("/api/stickers", {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: png,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "Upload failed");
  return result.id;
}
