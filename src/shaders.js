// Shader code and settings for the sticker skin and the holographic sheen.
// Plain JavaScript with no imports, so tests can load it directly.

export const HOLO = {
  maskLow: 0.1,   // wrinkle picture brightness below this gets no rainbow
  maskHigh: 0.3,  // brightness above this gets the full rainbow
  strength: 0.4,  // rainbow opacity: 0 = off, 1 = solid color
  tightness: 3,   // higher = smaller highlight
  scaleMin: 0.5,  // how much of the wrinkle picture one sticker covers
  scaleMax: 0.7,
};
const num = (n) => n.toFixed(4);

// The same "random" numbers on every browser for the same sticker number
function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Where and how the wrinkle picture sits on one sticker
export function stickerRandom(seq) {
  const next = mulberry32(Math.imul(seq | 0, 2654435761) ^ 0x9e3779b9);
  next();
  const scale = HOLO.scaleMin + next() * (HOLO.scaleMax - HOLO.scaleMin);
  // keep the rotated square inside the picture, so mirrored copies never show
  const room = Math.max(0, 0.5 - 0.7071 * scale);
  return {
    rotation: next() * Math.PI * 2,
    scale,
    offset: [(next() * 2 - 1) * room, (next() * 2 - 1) * room],
    flip: next() < 0.5 ? -1 : 1,
    phase: next(),
  };
}

export const paintVertex = /* glsl */ `
  varying vec2 vP;
  void main() {
    vP = position.xy;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Shared by the colour pass and the holo pass: where is this texel on the sticker?
const stickerCommon = /* glsl */ `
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

  // Wrap the flat sticker around the sphere (azimuthal equidistant),
  // so there is no pinching at the poles and no seam.
  vec2 stickerUv() {
    vec3 d = normalize(faceDirection(vP));
    vec2 q = vec2(dot(d, right), dot(d, up));
    float len = length(q);
    float angle = atan(len, dot(d, center));
    vec2 offset = len > 1e-6 ? q * (angle / len) : vec2(0.0);
    return offset / (2.0 * halfSize) + 0.5;
  }
`;

export const paintFragment = stickerCommon + /* glsl */ `
  void main() {
    vec2 uv = stickerUv();
    // Sample before discarding so mipmap derivatives stay valid
    vec4 color = texture2D(sticker, uv);
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) discard;
    gl_FragColor = vec4(color.rgb * color.a, color.a); // premultiplied alpha
  }
`;

// Second pass: paints this sticker's own wrinkle pattern into the "holo" map.
// r = wrinkle strength, g = this sticker's rainbow shift, a = sticker shape.
export const holoPaintFragment = stickerCommon + /* glsl */ `
  uniform sampler2D wrinkleMap;
  uniform vec4 wrinkle;  // x = rotation, y = scale, zw = offset in the picture
  uniform vec2 holoRand; // x = mirror (+1 or -1), y = rainbow shift

  void main() {
    vec2 uv = stickerUv();
    vec4 color = texture2D(sticker, uv);

    // Place the wrinkle picture on this sticker: mirror, rotate, scale, shift
    vec2 w = uv - 0.5;
    w.x *= holoRand.x;
    float c = cos(wrinkle.x);
    float s = sin(wrinkle.x);
    w = vec2(c * w.x - s * w.y, s * w.x + c * w.y);
    float brightness = texture2D(wrinkleMap, w * wrinkle.y + 0.5 + wrinkle.zw).r;

    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) discard;
    float mask = smoothstep(${num(HOLO.maskLow)}, ${num(HOLO.maskHigh)}, brightness);
    gl_FragColor = vec4(mask * color.a, holoRand.y * color.a, 0.0, color.a);
  }
`;

export const copyFragment = /* glsl */ `
  uniform sampler2D saved;
  varying vec2 vP;
  void main() {
    gl_FragColor = texture2D(saved, vP * 0.5 + 0.5);
  }
`;

// Glossy, slightly more saturated stickers
export const GLOSS = { saturation: 1.5, roughness: 0, spec: 0.35, power: 50 };

// Replaces <map_fragment>: lays the paint over the base colour, boosting saturation
export const glossPaint = /* glsl */ `
  vec4 paint = textureCube(paintMap, vPaintDir);
  float paintLuma = dot(paint.rgb, vec3(0.299, 0.587, 0.114));
  paint.rgb = clamp(mix(vec3(paintLuma), paint.rgb, ${num(GLOSS.saturation)}), 0.0, paint.a);
  diffuseColor.rgb = diffuseColor.rgb * (1.0 - paint.a) + paint.rgb;
`;

// Added after <roughnessmap_fragment>: smooth, shiny sticker film over the matte ball
export const glossRoughness = /* glsl */ `
  roughnessFactor = mix(roughnessFactor, ${num(GLOSS.roughness)}, paint.a);
`;

export const holoDeclarations = /* glsl */ `
  uniform samplerCube paintMap;
  uniform samplerCube holoMap;
  varying vec3 vPaintDir;
`;

export const holoShine = /* glsl */ `
  #if NUM_DIR_LIGHTS > 0
    vec3 holoView = normalize(vViewPosition);

    // This sticker's own wrinkles (the map holds premultiplied values)
    vec4 holoSample = textureCube(holoMap, vPaintDir);
    float holoA = max(holoSample.a, 0.004);
    float crease = clamp(holoSample.r / holoA, 0.0, 1.0);
    float hue = holoSample.g / holoA;

    for (int i = 0; i < NUM_DIR_LIGHTS; i++) {
      vec3 L = directionalLights[i].direction;
      vec3 H = normalize(L + holoView);
      float NdotH = max(dot(normal, H), 0.0);
      float facing = smoothstep(0.0, 0.25, dot(normal, L));
      vec3 lightColor = directionalLights[i].color;
      float power = clamp(max(lightColor.r, max(lightColor.g, lightColor.b)) * 0.5, 0.0, 1.0);

      // stripes fixed to the skin + hue shift that follows the reflection angle
      float phase = dot(vPaintDir, vec3(2.5, 1.8, 1.2)) + NdotH * 8.0 + crease * 1.5 + hue;
      vec3 rainbow = 0.5 + 0.5 * cos(5.0 * (phase + vec3(0.0, 0.3, 0.1)));
      rainbow = pow(rainbow, vec3(2.2)); // keep colors rich after screen gamma

      // light reflect from sticker
      outgoingLight += lightColor * pow(NdotH, ${num(GLOSS.power)}) * facing * paint.a * ${num(GLOSS.spec)};

      float shine = pow(NdotH, ${num(HOLO.tightness)}) * facing * power * paint.a * crease;
      outgoingLight = mix(outgoingLight, rainbow, ${num(HOLO.strength)} * shine);
    }
  #endif
`;
