// A snapshot is the finished paint (6 cube faces) after sticker number `seq`.
// Pixels are gzipped raw bytes, so loading gives back exactly what was saved.

const FACES = [0, 1, 2, 3, 4, 5];

const pipe = (stream, transform) => new Response(stream.pipeThrough(transform)).arrayBuffer();

export async function loadSnapshot({ epoch, seq }, resolution) {
  return Promise.all(
    FACES.map(async (face) => {
      const response = await fetch(`/api/snapshot/${epoch}/${seq}/${face}`);
      if (!response.ok) throw new Error("Snapshot unavailable");
      const buffer = await pipe(response.body, new DecompressionStream("gzip"));
      if (buffer.byteLength !== resolution * resolution * 4) throw new Error("Snapshot is damaged");
      return new Uint8Array(buffer);
    })
  );
}

export async function saveSnapshot({ epoch, seq, resolution, faces }, token) {
  // The server switches to the new snapshot once all six faces have arrived
  for (const face of FACES) {
    const body = await pipe(new Blob([faces[face]]).stream(), new CompressionStream("gzip"));
    const query = new URLSearchParams({ epoch, seq, resolution, face });
    const response = await fetch(`/api/admin/snapshot?${query}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body,
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || "Couldn't save the snapshot");
    }
  }
}
