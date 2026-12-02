import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Canvas,
  invalidate as redraw,
  useFrame,
  useLoader,
  useThree,
} from "@react-three/fiber";
import { OrbitControls } from "@react-three/drei";
import * as THREE from "three";
import {
  BUILTINS,
  createTextureCache,
  stickerUrl,
  uploadSticker,
} from "./stickers";
import { useGlobe } from "./useGlobe";
import { saveSnapshot } from "./snapshot";

/* ------------------------------------------------------------------ */
/* GPU painter: bakes stickers into the cube map that skins the sphere */
/* ------------------------------------------------------------------ */

const FACE_AXES = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
].map((a) => new THREE.Vector3(...a));

// Angle between the centre of a cube face and its corner
const FACE_REACH = Math.acos(1 / Math.sqrt(3));

const paintVertex = /* glsl */ `
  varying vec2 vP;
  void main() {
    vP = position.xy;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const paintFragment = /* glsl */ `
  uniform sampler2D sticker;
  uniform int face;
  uniform vec3 center;
  uniform vec3 right;
  uniform vec3 up;
  uniform vec2 halfSize; // angular half size, in radians
  varying vec2 vP;

  // 3D direction of this texel (standard WebGL cube map layout)
  vec3 faceDirection(vec2 p) {
    if (face == 0) return vec3( 1.0, -p.y, -p.x);
    if (face == 1) return vec3(-1.0, -p.y,  p.x);
    if (face == 2) return vec3( p.x,  1.0,  p.y);
    if (face == 3) return vec3( p.x, -1.0, -p.y);
    if (face == 4) return vec3( p.x, -p.y,  1.0);
    return vec3(-p.x, -p.y, -1.0);
  }

  void main() {
    vec3 d = normalize(faceDirection(vP));

    // Wrap the flat sticker around the sphere (azimuthal equidistant),
    // so there is no pinching at the poles and no seam.
    vec2 q = vec2(dot(d, right), dot(d, up));
    float len = length(q);
    float angle = atan(len, dot(d, center));
    vec2 offset = len > 1e-6 ? q * (angle / len) : vec2(0.0);
    vec2 uv = offset / (2.0 * halfSize) + 0.5;

    // Sample before discarding so mipmap derivatives stay valid
    vec4 color = texture2D(sticker, uv);
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) discard;

    gl_FragColor = vec4(color.rgb * color.a, color.a); // premultiplied alpha
  }
`;

const copyFragment = /* glsl */ `
  uniform sampler2D saved;
  varying vec2 vP;
  void main() {
    gl_FragColor = texture2D(saved, vP * 0.5 + 0.5);
  }
`;

function createPainter(resolution) {
  const target = new THREE.WebGLCubeRenderTarget(resolution, {
    depthBuffer: false,
    colorSpace: THREE.SRGBColorSpace,
  });
  target.texture.generateMipmaps = true;
  target.texture.minFilter = THREE.LinearMipmapLinearFilter;

  // Off-screen "brush": never added to the visible scene
  const material = new THREE.ShaderMaterial({
    vertexShader: paintVertex,
    fragmentShader: paintFragment,
    uniforms: {
      sticker: { value: null },
      face: { value: 0 },
      center: { value: new THREE.Vector3() },
      right: { value: new THREE.Vector3() },
      up: { value: new THREE.Vector3() },
      halfSize: { value: new THREE.Vector2() },
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const camera = new THREE.Camera();

  // Second brush: copies saved snapshot pixels onto a face, replacing what's there
  const copyMaterial = new THREE.ShaderMaterial({
    vertexShader: paintVertex,
    fragmentShader: copyFragment,
    uniforms: { saved: { value: null } },
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
  });

  return {
    texture: target.texture,

    clear(gl) {
      const previousTarget = gl.getRenderTarget();
      const previousColor = gl.getClearColor(new THREE.Color());
      const previousAlpha = gl.getClearAlpha();
      gl.setClearColor(0x000000, 0);
      for (let face = 0; face < 6; face++) {
        gl.setRenderTarget(target, face);
        gl.clear(true, false, false);
      }
      gl.setRenderTarget(previousTarget);
      gl.setClearColor(previousColor, previousAlpha);
    },

    stamp(gl, { texture, center, up, size }) {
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

      // Only redraw the cube faces the sticker can actually touch
      const reach = Math.min(Math.PI, FACE_REACH + u.halfSize.value.length());
      const faces = [0, 1, 2, 3, 4, 5].filter(
        (i) => center.dot(FACE_AXES[i]) >= Math.cos(reach),
      );

      const previousTarget = gl.getRenderTarget();
      const previousAutoClear = gl.autoClear;
      gl.autoClear = false; // keep everything painted so far

      faces.forEach((face, i) => {
        // Rebuild mipmaps once, after the last face
        target.texture.generateMipmaps = i === faces.length - 1;
        u.face.value = face;
        gl.setRenderTarget(target, face);
        gl.render(quad, camera);
      });

      gl.setRenderTarget(previousTarget);
      gl.autoClear = previousAutoClear;
    },

    // Copy the paint from the GPU into ordinary memory: six arrays of RGBA bytes
    read(gl) {
      return [0, 1, 2, 3, 4, 5].map((face) => {
        const pixels = new Uint8Array(resolution * resolution * 4);
        gl.readRenderTargetPixels(
          target,
          0,
          0,
          resolution,
          resolution,
          pixels,
          face,
        );
        return pixels;
      });
    },

    // The reverse: put six saved arrays back onto the sphere
    load(gl, faces) {
      const previousTarget = gl.getRenderTarget();
      quad.material = copyMaterial;
      faces.forEach((pixels, face) => {
        const saved = new THREE.DataTexture(pixels, resolution, resolution);
        saved.colorSpace = THREE.SRGBColorSpace;
        saved.needsUpdate = true;
        copyMaterial.uniforms.saved.value = saved;
        target.texture.generateMipmaps = face === 5;
        gl.setRenderTarget(target, face);
        gl.render(quad, camera);
        saved.dispose();
      });
      quad.material = material;
      gl.setRenderTarget(previousTarget);
    },

    dispose() {
      target.dispose();
      copyMaterial.dispose();
      material.dispose();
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
const spring = (t, { decay, freq }) =>
  Math.exp(-decay * t) * Math.sin(freq * t);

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
const HOLO = {
  scale: 0.6, // higher = smaller wrinkles (above 0.6, mirrored repeats show)
  maskLow: 0.1, // image brightness (0-1) below this gets no rainbow
  maskHigh: 0.3, // brightness above this gets the full rainbow
  strength: 1.0, // how strongly the rainbow covers the sticker
  tightness: 3, // higher = smaller highlight
};
const glslFloat = (n) => n.toFixed(4);

const holoDeclarations = /* glsl */ `
  uniform samplerCube paintMap;
  uniform sampler2D wrinkleMap;
  varying vec3 vPaintDir;

  // Triplanar mapping: project the image from the x, y and z directions and
  // blend, so a flat picture covers the ball with no seam or pinched poles
  float wrinkleMask(vec3 direction) {
    vec3 p = normalize(direction);
    vec3 w = pow(abs(p), vec3(6.0));
    w /= w.x + w.y + w.z;
    vec3 q = p * ${glslFloat(HOLO.scale)} + 0.5;
    float brightness =
      texture2D(wrinkleMap, q.yz).r * w.x +
      texture2D(wrinkleMap, q.zx).r * w.y +
      texture2D(wrinkleMap, q.xy).r * w.z;
    return smoothstep(${glslFloat(HOLO.maskLow)}, ${glslFloat(HOLO.maskHigh)}, brightness);
  }
`;

const holoShine = /* glsl */ `
  #if NUM_DIR_LIGHTS > 0
    vec3 holoView = normalize(vViewPosition);
    float crease = wrinkleMask(vPaintDir); // 0 = smooth, 1 = wrinkle
    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      vec3 L = directionalLights[i].direction;
      vec3 H = normalize(L + holoView);
      float NdotH = max(dot(normal, H), 0.0);
      float facing = smoothstep(0.0, 0.25, dot(normal, L));
      vec3 lightColor = directionalLights[i].color;
      float power = clamp(max(lightColor.r, max(lightColor.g, lightColor.b)) * 0.5, 0.0, .15);

      // stripes fixed to the skin + hue shift that follows the reflection angle
      float phase = dot(vPaintDir, vec3(0.0, 1.0, .5)) + NdotH * 8.0 + crease * .25;
      vec3 rainbow = 0.5 + 0.5 * cos(6.28318 * (phase + vec3(0.0, 0.333, 0.667)));
      rainbow = pow(rainbow, vec3(2.2)); // keep colors rich after screen gamma

      float shine = pow(NdotH, ${glslFloat(HOLO.tightness)}) * facing * power * paint.a * crease;
      outgoingLight = mix(outgoingLight, rainbow, ${glslFloat(HOLO.strength)} * shine);
    }
  #endif
`;

/* ------------------------------------------------------------------ */
/* The sphere                                                          */
/* ------------------------------------------------------------------ */

function PaintableSphere({
  queue,
  textures,
  send,
  captureRef,
  sticker,
  size,
  color,
  resolution,
}) {
  const lastClick = useRef(0);
  const gl = useThree((s) => s.gl);
  const camera = useThree((s) => s.camera);
  const invalidate = useThree((s) => s.invalidate);
  const meshRef = useRef();

  const size2d = useThree((s) => s.size);
  const hitUniform = useMemo(
    () => ({
      value: Array.from({ length: MAX_HITS }, () => new THREE.Vector4()),
    }),
    [],
  );
  const hitTimes = useRef(Array(MAX_HITS).fill(-Infinity));
  const nextHit = useRef(0);
  const kick = useRef(null);

  const painter = useMemo(() => createPainter(resolution), [resolution]);

  const wrinkle = useLoader(THREE.TextureLoader, WRINKLE_URL);
  useMemo(() => {
    wrinkle.wrapS = wrinkle.wrapT = THREE.MirroredRepeatWrapping; // no hard edges
    wrinkle.needsUpdate = true;
  }, [wrinkle]);

  // Standard lit material, with the painted cube map layered over the base color
  const material = useMemo(() => {
    const m = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.paintMap = { value: painter.texture };
      shader.uniforms.wrinkleMap = { value: wrinkle };
      shader.uniforms.uHits = hitUniform;

      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>\n${wobbleDeclarations}`,
        )
        .replace(
          "#include <beginnormal_vertex>",
          `#include <beginnormal_vertex>\n${wobbleNormal}`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
           transformed = position * (1.0 + h);
           vPaintDir = position; // undeformed, so stickers stretch with the skin`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", `#include <common>\n${holoDeclarations}`)
        .replace(
          "#include <map_fragment>",
          `vec4 paint = textureCube(paintMap, vPaintDir);
           diffuseColor.rgb = diffuseColor.rgb * (1.0 - paint.a) + paint.rgb;`,
        )
        .replace(
          "#include <opaque_fragment>",
          `${holoShine}\n#include <opaque_fragment>`,
        );
    };
    // Without this, Three.js can reuse the old compiled shader after a hot reload
    m.customProgramCacheKey = () => wobbleNormal + holoDeclarations + holoShine;
    return m;
  }, [painter, hitUniform, wrinkle]);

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
        });
      }
    }
    items.slice(0, 20).forEach((e) => textures.get(e.sticker)); // load ahead
    if (items.length && textures.get(items[0].sticker) !== undefined)
      invalidate();
  });

  // Lets the Save snapshot button read the paint. Returns null if not ready.
  useEffect(() => {
    captureRef.current = () => {
      const ready =
        queue.seq > 0 &&
        !queue.snapshot &&
        !queue.items.length &&
        !queue.incomplete;
      if (!ready) return null;
      return {
        epoch: queue.epoch,
        seq: queue.seq,
        resolution,
        faces: painter.read(gl),
      };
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
          width,
          height,
          x * KICK.shift * k * width,
          -y * KICK.shift * k * height,
          width,
          height,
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

    // Orient the sticker so it looks upright from the current viewpoint
    const toViewer = new THREE.Vector3(0, 0, 1)
      .applyQuaternion(camera.quaternion)
      .applyQuaternion(toLocal);
    const tilt = new THREE.Quaternion().setFromUnitVectors(toViewer, center);
    const up = new THREE.Vector3(0, 1, 0)
      .applyQuaternion(camera.quaternion)
      .applyQuaternion(toLocal)
      .applyQuaternion(tilt)
      .normalize();
    const rotation = (Math.random() * 2 - 1) * Math.PI;
    up.applyAxisAngle(center, rotation);
    const stickerSize = THREE.MathUtils.clamp(
      size * (0.75 + Math.random() * 0.5),
      0.1,
      0.6,
    );

    // The sticker is painted when the server sends it back to everyone
    if (!send({ sticker, c: center.toArray(), u: up.toArray(), size: stickerSize })) return;
    lastClick.current = performance.now();

    const now = performance.now() / 1000;
    const slot = nextHit.current;
    nextHit.current = (slot + 1) % MAX_HITS; // reuse the oldest slot
    hitUniform.value[slot].set(center.x, center.y, center.z, 0);
    hitTimes.current[slot] = now;
    kick.current = { start: now, x: event.pointer.x, y: event.pointer.y };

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
    light.current.position
      .set(x * 2, y * 2, 1)
      .applyQuaternion(camera.quaternion);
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
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        display: "none",
        pointerEvents: "none",
        zIndex: 1,
      }}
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
  color = "#000",
  resolution = 1024, // pixels per cube face
  style,
}) {
  const {
    queue,
    uploads,
    removed,
    online,
    onlineCount,
    send,
    reload,
    addUpload,
  } = useGlobe(resolution);
  const textures = useMemo(() => createTextureCache(() => redraw()), []);
  const [selected, setSelected] = useState(BUILTINS[0]);
  const [size, setSize] = useState(0.35);
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const cursorRef = useRef(null);
  const captureRef = useRef(null);
  // The button appears at yoursite/?admin. The server still demands the token.
  const isAdminView = new URLSearchParams(location.search).has("admin");
  const [token, setToken] = useState("");

  const handleSnapshot = async () => {
    const capture = captureRef.current?.();
    if (!capture)
      return setNotice(
        "Not ready. Wait for loading to finish, or reload the page.",
      );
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
    if (removed) setSelected((id) => (id === removed ? BUILTINS[0] : id));
  }, [removed]);

  const handleUpload = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // allow picking the same file again
    if (!file) return;

    setUploading(true);
    setNotice("Uploading...");
    try {
      const id = await uploadSticker(file);
      addUpload(id);
      setSelected(id);
      setNotice("Your sticker is live. Click the sphere to place it.");
    } catch (error) {
      setNotice(error.message);
    } finally {
      setUploading(false);
    }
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

  const buttonStyle = (active) => ({
    minWidth: 40,
    height: 40,
    padding: "0 6px",
    cursor: "pointer",
    borderRadius: 8,
    border: active ? "2px solid #fff" : "2px solid transparent",
    background: active ? "#3a3f55" : "#23273a",
    color: "#fff",
  });

  // Keep my selection visible even after newer uploads push it off the list
  const choices = [...new Set([...BUILTINS, selected, ...(uploads ?? [])])];

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100dvh",
        overflow: "hidden",
        background: "#11131c",
        ...style,
      }}
    >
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
          onCreated={({ gl }) =>
            gl.domElement.addEventListener("webglcontextrestored", reload)
          }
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
          />
          <OrbitControls
            makeDefault
            enablePan={false}
            minDistance={1.5}
            maxDistance={6}
          />
        </Canvas>
        <StickerCursor cursorRef={cursorRef} src={stickerUrl(selected)} />
      </div>

      {/* people online, top left */}
      <div
        style={{
          position: "absolute",
          top: 16,
          left: 16,
          zIndex: 2,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "8px 12px",
          borderRadius: 999,
          background: "#23273a",
          color: "#fff",
          font: "14px system-ui, sans-serif",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: online ? "#3ddc84" : "#888",
          }}
        />
        {online && onlineCount !== null
          ? `${onlineCount} online`
          : "Connecting..."}
      </div>

      <div
        style={{
          position: "absolute",
          left: "50%",
          bottom: 16,
          transform: "translateX(-50%)",
          zIndex: 2,
          width: "max-content",
          maxWidth: "calc(100% - 32px)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 8,
          color: "#fff",
          font: "14px system-ui, sans-serif",
        }}
      >
        <div role="status">{notice}</div>

        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: 8,
            maxHeight: 96,
            overflowY: "auto",
          }}
        >
          {choices.map((id) => (
            <button
              key={id}
              type="button"
              aria-label={
                BUILTINS.includes(id)
                  ? `Starter sticker ${BUILTINS.indexOf(id) + 1}`
                  : "Uploaded sticker"
              }
              aria-pressed={selected === id}
              style={buttonStyle(selected === id)}
              onClick={() => setSelected(id)}
            >
              <img
                src={stickerUrl(id)}
                alt=""
                style={{
                  width: 28,
                  height: 28,
                  objectFit: "contain",
                  display: "block",
                }}
              />
            </button>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <label
            style={{
              ...buttonStyle(false),
              display: "flex",
              alignItems: "center",
              padding: "0 12px",
              opacity: uploading ? 0.5 : 1,
            }}
          >
            Upload
            <input
              type="file"
              accept="image/*"
              onChange={handleUpload}
              disabled={uploading}
              hidden
            />
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            Size
            <input
              type="range"
              min="0.1"
              max="0.6"
              step="0.05"
              value={size}
              onChange={(e) => setSize(Number(e.target.value))}
            />
          </label>
        </div>

        {isAdminView && (
          <div style={{ display: "flex", gap: 8 }}>
            <input
              type="password"
              placeholder="Admin token"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              style={{
                padding: "0 10px",
                borderRadius: 8,
                border: "1px solid #555a70",
              }}
            />
            <button
              type="button"
              style={{ ...buttonStyle(false), padding: "0 12px" }}
              onClick={handleSnapshot}
            >
              Save snapshot
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
