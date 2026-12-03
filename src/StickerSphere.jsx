import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Canvas, invalidate as redraw, useFrame, useLoader, useThree } from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import { BUILTINS, createTextureCache, stickerUrl } from "./stickers";
import { useGlobe } from "./useGlobe";
import StickerTray from "./StickerTray";
import UploadDialog from "./UploadDialog";
import Sparkles, { SPARKLE_MS, makeSparkles } from "./Sparkles";
import { saveSnapshot } from "./snapshot";
import {
  HOLO, copyFragment, glossPaint, glossRoughness, holoDeclarations, holoPaintFragment, holoShine,
  paintFragment, paintVertex, stickerRandom,
} from "./shaders";

/* ------------------------------------------------------------------ */
/* GPU painter: bakes stickers into the cube map that skins the sphere */
/* ------------------------------------------------------------------ */

const FACE_AXES = [
  [1, 0, 0], [-1, 0, 0],
  [0, 1, 0], [0, -1, 0],
  [0, 0, 1], [0, 0, -1],
].map((a) => new THREE.Vector3(...a));

// Angle between the centre of a cube face and its corner
const FACE_REACH = Math.acos(1 / Math.sqrt(3));

function createPainter(resolution, wrinkleTexture) {
  const holoResolution = resolution / 2; // wrinkles are soft, half size is plenty

  // The colour skin
  const target = new THREE.WebGLCubeRenderTarget(resolution, {
    depthBuffer: false,
    colorSpace: THREE.SRGBColorSpace,
  });
  target.texture.generateMipmaps = true;
  target.texture.minFilter = THREE.LinearMipmapLinearFilter;

  // A second skin that holds each sticker's own wrinkle pattern
  const holoTarget = new THREE.WebGLCubeRenderTarget(holoResolution, { depthBuffer: false });
  holoTarget.texture.generateMipmaps = true;
  holoTarget.texture.minFilter = THREE.LinearMipmapLinearFilter;

  // Off-screen "brushes": never added to the visible scene
  const shared = {
    sticker: { value: null },
    center: { value: new THREE.Vector3() },
    right: { value: new THREE.Vector3() },
    up: { value: new THREE.Vector3() },
    halfSize: { value: new THREE.Vector2() },
  };
  const blending = {
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  };
  const material = new THREE.ShaderMaterial({
    vertexShader: paintVertex,
    fragmentShader: paintFragment,
    uniforms: { ...shared, face: { value: 0 } },
    ...blending,
  });
  const holoMaterial = new THREE.ShaderMaterial({
    vertexShader: paintVertex,
    fragmentShader: holoPaintFragment,
    uniforms: {
      ...shared,
      face: { value: 0 },
      wrinkleMap: { value: wrinkleTexture },
      wrinkle: { value: new THREE.Vector4() },
      holoRand: { value: new THREE.Vector2() },
    },
    ...blending,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  const holoQuad = new THREE.Mesh(quad.geometry, holoMaterial);
  quad.frustumCulled = holoQuad.frustumCulled = false;
  const camera = new THREE.Camera();

  // Another brush: copies saved snapshot pixels onto a face, replacing what's there
  const copyMaterial = new THREE.ShaderMaterial({
    vertexShader: paintVertex,
    fragmentShader: copyFragment,
    uniforms: { saved: { value: null } },
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
  });

  const targets = [
    { target, size: resolution, colorSpace: THREE.SRGBColorSpace },
    { target: holoTarget, size: holoResolution, colorSpace: THREE.NoColorSpace },
  ];

  return {
    texture: target.texture,
    holoTexture: holoTarget.texture,

    clear(gl) {
      const previousTarget = gl.getRenderTarget();
      const previousColor = gl.getClearColor(new THREE.Color());
      const previousAlpha = gl.getClearAlpha();
      gl.setClearColor(0x000000, 0);
      for (const { target: t } of targets) {
        for (let face = 0; face < 6; face++) {
          gl.setRenderTarget(t, face);
          gl.clear(true, false, false);
        }
      }
      gl.setRenderTarget(previousTarget);
      gl.setClearColor(previousColor, previousAlpha);
    },

    // seed: the sticker's number, which decides how its wrinkles are placed
    stamp(gl, { texture, center, up, size, seed }) {
      const u = material.uniforms;
      const image = texture.image;
      const aspect = image.width / image.height || 1;

      u.sticker.value = texture;
      u.center.value.copy(center);
      u.up.value.copy(up);
      u.right.value.crossVectors(up, center).normalize();
      // `size` is the longest side of the sticker, as an arc in radians
      u.halfSize.value
        .set(Math.min(1, aspect), Math.min(1, 1 / aspect))
        .multiplyScalar(size / 2);

      const random = stickerRandom(seed);
      holoMaterial.uniforms.wrinkle.value.set(random.rotation, random.scale, ...random.offset);
      holoMaterial.uniforms.holoRand.value.set(random.flip, random.phase);

      // Only redraw the cube faces the sticker can actually touch
      const reach = Math.min(Math.PI, FACE_REACH + u.halfSize.value.length());
      const faces = [0, 1, 2, 3, 4, 5].filter(
        (i) => center.dot(FACE_AXES[i]) >= Math.cos(reach)
      );

      const previousTarget = gl.getRenderTarget();
      const previousAutoClear = gl.autoClear;
      gl.autoClear = false; // keep everything painted so far

      faces.forEach((face, i) => {
        // Rebuild mipmaps once, after the last face
        const last = i === faces.length - 1;
        u.face.value = holoMaterial.uniforms.face.value = face;
        target.texture.generateMipmaps = last;
        gl.setRenderTarget(target, face);
        gl.render(quad, camera);
        holoTarget.texture.generateMipmaps = last;
        gl.setRenderTarget(holoTarget, face);
        gl.render(holoQuad, camera);
      });

      gl.setRenderTarget(previousTarget);
      gl.autoClear = previousAutoClear;
    },

    // Copy both skins from the GPU into ordinary memory: 12 arrays of RGBA bytes
    // (6 colour faces, then 6 wrinkle faces)
    read(gl) {
      return targets.flatMap(({ target: t, size: n }) =>
        [0, 1, 2, 3, 4, 5].map((face) => {
          const pixels = new Uint8Array(n * n * 4);
          gl.readRenderTargetPixels(t, 0, 0, n, n, pixels, face);
          return pixels;
        })
      );
    },

    // The reverse: put the 12 saved arrays back
    load(gl, faces) {
      const previousTarget = gl.getRenderTarget();
      quad.material = copyMaterial;
      faces.forEach((pixels, index) => {
        const { target: t, size: n, colorSpace } = targets[index < 6 ? 0 : 1];
        const face = index % 6;
        const saved = new THREE.DataTexture(pixels, n, n);
        saved.colorSpace = colorSpace;
        saved.needsUpdate = true;
        copyMaterial.uniforms.saved.value = saved;
        t.texture.generateMipmaps = face === 5;
        gl.setRenderTarget(t, face);
        gl.render(quad, camera);
        saved.dispose();
      });
      quad.material = material;
      gl.setRenderTarget(previousTarget);
    },

    dispose() {
      target.dispose();
      holoTarget.dispose();
      copyMaterial.dispose();
      material.dispose();
      holoMaterial.dispose();
      quad.geometry.dispose();
    },
  };
}

/* ------------------------------------------------------------------ */
/* Click effects: jelly wobble + camera jerk                           */
/* ------------------------------------------------------------------ */

const MAX_HITS = 8; // wobbles that can overlap
const PAINT_PER_FRAME = 50; // spreads a long history over many frames
const CLICK_GAP_MS = 250; // stays under the server's rate limit
const WOBBLE = { decay: 6, freq: 18, duration: 1.2 };
const KICK = { decay: 14, freq: 28, duration: 0.45, shift: 0.06, zoom: 0.05 };

// Damped spring: starts at 0, swings, settles back to 0
const spring = (t, { decay, freq }) => Math.exp(-decay * t) * Math.sin(freq * t);

function resetCamera(camera) {
  camera.zoom = 1;
  camera.clearViewOffset(); // also rebuilds the projection matrix
  camera.updateProjectionMatrix();
}

const wobbleDeclarations = /* glsl */ `
  uniform vec4 uHits[${MAX_HITS}]; // xyz = hit direction, w = spring value now
  varying vec3 vPaintDir;
`;

// New radius is (1 + h). Also rebuilds the normal so the dent is lit correctly.
const wobbleNormal = /* glsl */ `
  vec3 n = normalize(position);
  float h = 0.0;
  vec3 grad = vec3(0.0); // surface gradient of h

  for (int i = 0; i < ${MAX_HITS}; i++) {
    vec3 c = uHits[i].xyz;
    float s = uHits[i].w;
    float cosA = clamp(dot(n, c), -1.0, 1.0);
    float a = acos(cosA);                        // angle from the hit point
    float dent = exp(-(a * a) / (0.45 * 0.45));  // local poke
    float p2 = 1.5 * cosA * cosA - 0.5;          // whole-body squash

    h -= s * (0.09 * dent + 0.035 * p2);

    float dentSlope = 0.09 * 2.0 * dent / (0.45 * 0.45) * a / max(sin(a), 1e-4);
    float p2Slope = 0.035 * 3.0 * cosA;
    grad -= s * (dentSlope + p2Slope) * (c - cosA * n);
  }

  objectNormal = normalize((1.0 + h) * n - grad);
`;

/* ------------------------------------------------------------------ */
/* Holographic sheen: on stickers, along wrinkles, where light reflects */
/* ------------------------------------------------------------------ */

const WRINKLE_URL = "/wrinkle.webp"; // in the public folder

/* ------------------------------------------------------------------ */
/* The sphere                                                          */
/* ------------------------------------------------------------------ */

function PaintableSphere({ queue, textures, send, captureRef, sticker, size, color, resolution, onPlaced }) {
  const lastClick = useRef(0);
  const gl = useThree((s) => s.gl);
  const camera = useThree((s) => s.camera);
  const invalidate = useThree((s) => s.invalidate);
  const meshRef = useRef();

  const size2d = useThree((s) => s.size);
  const hitUniform = useMemo(
    () => ({ value: Array.from({ length: MAX_HITS }, () => new THREE.Vector4()) }),
    []
  );
  const hitTimes = useRef(Array(MAX_HITS).fill(-Infinity));
  const nextHit = useRef(0);
  const kick = useRef(null);

  const wrinkle = useLoader(THREE.TextureLoader, WRINKLE_URL);
  useMemo(() => {
    wrinkle.wrapS = wrinkle.wrapT = THREE.MirroredRepeatWrapping; // no hard edges
    wrinkle.needsUpdate = true;
  }, [wrinkle]);

  const painter = useMemo(() => createPainter(resolution, wrinkle), [resolution, wrinkle]);

  // Standard lit material, with the painted cube map layered over the base color
  const material = useMemo(() => {
    const m = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.paintMap = { value: painter.texture };
      shader.uniforms.holoMap = { value: painter.holoTexture };
      shader.uniforms.uHits = hitUniform;

      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", `#include <common>\n${wobbleDeclarations}`)
        .replace("#include <beginnormal_vertex>", `#include <beginnormal_vertex>\n${wobbleNormal}`)
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
           transformed = position * (1.0 + h);
           vPaintDir = position; // undeformed, so stickers stretch with the skin`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", `#include <common>\n${holoDeclarations}`)
        .replace(
          "#include <map_fragment>",
glossPaint
        )
        .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>\n${glossRoughness}`)
        .replace("#include <opaque_fragment>", `${holoShine}\n#include <opaque_fragment>`);
    };
    // Without this, Three.js can reuse the old compiled shader after a hot reload
    m.customProgramCacheKey = () => wobbleNormal + holoDeclarations + holoShine + glossPaint + glossRoughness;
    return m;
  }, [painter, hitUniform]);

  useLayoutEffect(() => {
    painter.clear(gl);
    invalidate();
    return () => {
      painter.dispose();
      material.dispose();
    };
  }, [gl, painter, material, invalidate]);

  useLayoutEffect(() => {
    material.color.set(color);
    invalidate();
  }, [material, color, invalidate]);

  // Paint stickers arriving from the server, strictly in order
  useFrame(() => {
    const { items, snapshot } = queue;
    if (snapshot) {
      if (!snapshot.faces) return; // still downloading
      painter.load(gl, snapshot.faces);
      queue.seq = snapshot.seq;
      queue.snapshot = null;
    }
    let count = 0;
    while (count < PAINT_PER_FRAME && items.length) {
      const event = items[0];
      const texture = textures.get(event.sticker);
      if (texture === undefined) break; // still loading: wait, to keep the order
      items.shift();
      count++;
      queue.seq = event.seq;
      if (!texture) queue.incomplete = true; // never snapshot a globe with gaps
      if (texture) {
        painter.stamp(gl, {
          texture,
          center: new THREE.Vector3(...event.c),
          up: new THREE.Vector3(...event.u),
          size: event.size,
          seed: event.seq,
        });
      }
    }
    items.slice(0, 20).forEach((e) => textures.get(e.sticker)); // load ahead
    if (items.length && textures.get(items[0].sticker) !== undefined) invalidate();
  });

  // Lets the Save snapshot button read the paint. Returns null if not ready.
  useEffect(() => {
    captureRef.current = () => {
      const ready = queue.seq > 0 && !queue.snapshot && !queue.items.length && !queue.incomplete;
      if (!ready) return null;
      return { epoch: queue.epoch, seq: queue.seq, resolution, faces: painter.read(gl) };
    };
  }, [captureRef, queue, painter, gl, resolution]);

  // Never leave the camera mid-jerk (e.g. when the sphere reloads)
  useEffect(() => () => resetCamera(camera), [camera]);

  // Runs only while something is animating
  useFrame(() => {
    const now = performance.now() / 1000;
    let busy = false;

    hitTimes.current.forEach((start, i) => {
      const t = now - start;
      const alive = t < WOBBLE.duration;
      hitUniform.value[i].w = alive ? spring(t, WOBBLE) : 0;
      busy = busy || alive;
    });

    if (kick.current) {
      const { start, x, y } = kick.current;
      const t = now - start;
      if (t < KICK.duration) {
        const k = spring(t, KICK);
        const { width, height } = size2d;
        // Shift and zoom the lens; OrbitControls' own state is never touched
        camera.zoom = 1 + KICK.zoom * k;
        camera.setViewOffset(
          width, height,
          x * KICK.shift * k * width, -y * KICK.shift * k * height,
          width, height
        );
        busy = true;
      } else {
        resetCamera(camera);
        kick.current = null;
      }
    }

    if (busy) invalidate();
  });

  const handleClick = (event) => {
    event.stopPropagation();
    // Ignore the "click" that ends a rotate drag
    if (event.delta > 5) return;
    if (performance.now() - lastClick.current < CLICK_GAP_MS) return;

    const mesh = meshRef.current;
    const toLocal = mesh.getWorldQuaternion(new THREE.Quaternion()).invert();
    const center = mesh.worldToLocal(event.point.clone()).normalize();

    // Start from "upright for the viewer", then spin it randomly below
    const toViewer = new THREE.Vector3(0, 0, 1)
      .applyQuaternion(camera.quaternion)
      .applyQuaternion(toLocal);
    const tilt = new THREE.Quaternion().setFromUnitVectors(toViewer, center);
    const up = new THREE.Vector3(0, 1, 0)
      .applyQuaternion(camera.quaternion)
      .applyQuaternion(toLocal)
      .applyQuaternion(tilt)
      .normalize();

    // Every sticker gets its own random spin and size
    up.applyAxisAngle(center, Math.random() * Math.PI * 2);
    const randomSize = Math.min(0.6, Math.max(0.1, size * (0.6 + Math.random() * 0.8)));

    // The sticker is painted when the server sends it back to everyone
    if (!send({ sticker, c: center.toArray(), u: up.toArray(), size: randomSize })) return;
    lastClick.current = performance.now();

    const now = performance.now() / 1000;
    const slot = nextHit.current;
    nextHit.current = (slot + 1) % MAX_HITS; // reuse the oldest slot
    hitUniform.value[slot].set(center.x, center.y, center.z, 0);
    hitTimes.current[slot] = now;
    kick.current = { start: now, x: event.pointer.x, y: event.pointer.y };
    onPlaced?.(event.nativeEvent.clientX, event.nativeEvent.clientY);

    invalidate();
  };

  return (
    <mesh ref={meshRef} material={material} onClick={handleClick}>
      <sphereGeometry args={[1, 96, 64]} />
    </mesh>
  );
}

/* ------------------------------------------------------------------ */
/* A light you steer with the pointer                                  */
/* ------------------------------------------------------------------ */

const REST = { x: 0.4, y: 0.5 };

function CursorLight() {
  const light = useRef();
  const pointer = useRef({ ...REST });
  const element = useThree((s) => s.gl.domElement);
  const invalidate = useThree((s) => s.invalidate);

  useEffect(() => {
    const move = (e) => {
      const r = element.getBoundingClientRect();
      pointer.current.x = ((e.clientX - r.left) / r.width) * 2 - 1;
      pointer.current.y = 1 - ((e.clientY - r.top) / r.height) * 2;
      invalidate();
    };
    const leave = () => {
      Object.assign(pointer.current, REST);
      invalidate();
    };
    element.addEventListener("pointermove", move);
    element.addEventListener("pointerleave", leave);
    return () => {
      element.removeEventListener("pointermove", move);
      element.removeEventListener("pointerleave", leave);
    };
  }, [element, invalidate]);

  // Direction is defined relative to the camera, so it follows you around
  useFrame(({ camera }) => {
    const { x, y } = pointer.current;
    light.current.position.set(x * 2, y * 2, 1).applyQuaternion(camera.quaternion);
  });

  return <directionalLight ref={light} intensity={2} />;
}

/* ------------------------------------------------------------------ */
/* Animated sticker that follows the mouse                             */
/* ------------------------------------------------------------------ */

// Native CSS cursors can't animate reliably, so this is an HTML overlay.
// CSS keyframes give the picture its movement.
const cursorCss = `
  @keyframes sticker-wiggle {
    0%, 100% { transform: rotate(-10deg) scale(1); }
    50%      { transform: rotate(10deg) scale(1.12); }
  }
`;

function StickerCursor({ cursorRef, src }) {
  return (
    <div
      ref={cursorRef}
      style={{ position: "absolute", left: 0, top: 0, display: "none", pointerEvents: "none", zIndex: 1 }}
    >
      <style>{cursorCss}</style>
      <img
        src={src}
        alt=""
        style={{
          position: "absolute",
          width: 52,
          height: 52,
          left: -26,
          top: -26,
          objectFit: "contain",
          opacity: 0.85,
          animation: "sticker-wiggle 0.8s ease-in-out infinite",
        }}
      />
      {/* exact spot the sticker will land */}
      <span
        style={{
          position: "absolute",
          width: 4,
          height: 4,
          left: -3,
          top: -3,
          borderRadius: "50%",
          background: "#fff",
          border: "1px solid #000",
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Public component                                                    */
/* ------------------------------------------------------------------ */

export default function StickerSphere({
  color = "#4f7cff",
  resolution = 1024, // pixels per cube face
  style,
}) {
  const { queue, added, removedIds, online, onlineCount, send, reload, addUpload } =
    useGlobe(resolution);
  const textures = useMemo(() => createTextureCache(() => redraw()), []);
  const [selected, setSelected] = useState(BUILTINS[0]);
  const [size, setSize] = useState(0.35);
  const [notice, setNotice] = useState("");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [bursts, setBursts] = useState([]);
  const rootRef = useRef(null);
  const cursorRef = useRef(null);
  const captureRef = useRef(null);
  // The button appears at yoursite/?admin. The server still demands the token.
  const isAdminView = new URLSearchParams(location.search).has("admin");
  const [token, setToken] = useState("");

  const handleSnapshot = async () => {
    const capture = captureRef.current?.();
    if (!capture) return setNotice("Not ready. Wait for loading to finish, or reload the page.");
    setNotice("Saving snapshot...");
    try {
      await saveSnapshot(capture, token);
      setNotice(`Snapshot saved at sticker #${capture.seq}.`);
    } catch (error) {
      setNotice(error.message);
    }
  };

  useEffect(() => () => textures.dispose(), [textures]);

  // Fall back if the selected sticker was taken down
  useEffect(() => {
    setSelected((id) => (removedIds.includes(id) ? BUILTINS[0] : id));
  }, [removedIds]);

  // Four sparkles around the click. Each set removes itself after one run.
  const handlePlaced = (clientX, clientY) => {
    const rect = rootRef.current.getBoundingClientRect();
    const burst = makeSparkles(clientX - rect.left, clientY - rect.top);
    setBursts((list) => [...list, burst]);
    setTimeout(() => setBursts((list) => list.filter((b) => b.id !== burst.id)), SPARKLE_MS + 80);
  };

  const handleUploaded = ({ id, item }) => {
    addUpload(item ?? { id, created: Date.now() });
    setSelected(id);
    setNotice("Your sticker is live. Click the sphere to place it.");
  };

  // Move the overlay directly through the DOM: no React re-render per mouse move
  const moveCursor = (e) => {
    const el = cursorRef.current;
    if (e.pointerType === "touch") {
      el.style.display = "none";
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    el.style.display = "block";
    el.style.transform = `translate(${e.clientX - r.left}px, ${e.clientY - r.top}px)`;
  };

  const pill = {
    padding: "8px 12px",
    borderRadius: 999,
    background: "#23273a",
    color: "#fff",
    font: "14px system-ui, sans-serif",
  };

  return (
    <div ref={rootRef} style={{ position: "relative", width: "100%", height: "100dvh", overflow: "hidden", background: "#11131c", ...style }}>
      <div
        style={{ position: "absolute", inset: 0, cursor: "none" }}
        onPointerMove={moveCursor}
        onPointerLeave={() => (cursorRef.current.style.display = "none")}
      >
        <Canvas
          flat
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ position: [0, 0, 3], fov: 50 }}
          // A browser graphics reset erases the paint, so fetch it again
          onCreated={({ gl }) => gl.domElement.addEventListener("webglcontextrestored", reload)}
        >
          <ambientLight intensity={1.1} />
          <CursorLight />
          <PaintableSphere
            key={queue.id} // a new queue means: start blank and repaint
            queue={queue}
            textures={textures}
            send={send}
            captureRef={captureRef}
            sticker={selected}
            size={size}
            color={color}
            resolution={resolution}
            onPlaced={handlePlaced}
          />
          <OrbitControls makeDefault enablePan={false} minDistance={1.5} maxDistance={6} />
        </Canvas>
        <StickerCursor cursorRef={cursorRef} src={stickerUrl(selected)} />
      </div>

      {bursts.map((burst) => (
        <Sparkles key={burst.id} burst={burst} />
      ))}

      {/* people online, top left */}
      <div style={{ ...pill, position: "absolute", top: 16, left: 16, zIndex: 2, display: "flex", alignItems: "center", gap: 8, fontVariantNumeric: "tabular-nums" }}>
        <span style={{ width: 8, height: 8, borderRadius: "50%", background: online ? "#3ddc84" : "#888" }} />
        {online && onlineCount !== null ? `${onlineCount} online` : "Connecting..."}
      </div>

      {/* size and messages, floating just above the tray */}
      <div
        style={{
          position: "absolute", left: 0, right: 0, bottom: 144, zIndex: 2, display: "flex", flexDirection: "column",
          alignItems: "center", gap: 8, pointerEvents: "none", color: "#fff", font: "14px system-ui, sans-serif",
        }}
      >
        {notice && <div role="status" style={{ ...pill, pointerEvents: "auto" }}>{notice}</div>}
        <label style={{ ...pill, display: "flex", alignItems: "center", gap: 8, pointerEvents: "auto" }}>
          Average size
          <input type="range" min="0.1" max="0.5" step="0.05" value={size} onChange={(e) => setSize(Number(e.target.value))} />
        </label>
        {isAdminView && (
          <div style={{ display: "flex", gap: 8, pointerEvents: "auto" }}>
            <input
              type="password"
              placeholder="Admin token"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              style={{ padding: "0 10px", borderRadius: 8, border: "1px solid #555a70" }}
            />
            <button type="button" style={{ ...pill, border: "none", cursor: "pointer" }} onClick={handleSnapshot}>
              Save snapshot
            </button>
          </div>
        )}
      </div>

      <StickerTray
        selected={selected}
        onSelect={setSelected}
        added={added}
        removedIds={removedIds}
        onAdd={() => setUploadOpen(true)}
      />
      <UploadDialog open={uploadOpen} onClose={() => setUploadOpen(false)} onUploaded={handleUploaded} />
    </div>
  );
}
