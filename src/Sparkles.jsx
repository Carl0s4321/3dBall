// public/sparkle.webp is the sparkle GIF as a strip of 19 frames (70 ms each)
const FRAMES = 19;
const FRAME_W = 150;
const FRAME_H = 174;
const REVEAL_STAGGER_MS = 90;
const POP_IN_MS = 220;
export const SPARKLE_MS = FRAMES * 70 + REVEAL_STAGGER_MS * 3;

const css = `
@keyframes sparkle-run {
  to { background-position: calc(var(--w) * -${FRAMES}) 0; }
}
@keyframes sparkle-pop {
  0% { opacity: 0; transform: scale(0.25); }
  65% { opacity: 1; transform: scale(1.2); }
  100% { opacity: 1; transform: scale(1); }
}`;

// Four sparkles around a point. They play once; the parent removes them afterwards.
export function makeSparkles(x, y) {
  const spin = Math.random() * 90;
  return {
    id: Math.random().toString(36).slice(2),
    x,
    y,
    items: [0, 1, 2, 3].map((i) => {
      const angle = ((spin + i * 90 + (Math.random() - 0.5) * 30) * Math.PI) / 180;
      const distance = 46 + Math.random() * 28;
      return {
        dx: Math.cos(angle) * distance,
        dy: Math.sin(angle) * distance,
        scale: 0.3 + Math.random() * 0.25,
        rotate: (Math.random() - 0.5) * 50,
      };
    }),
  };
}

export default function Sparkles({ burst }) {
  return (
    <div style={{ position: "absolute", left: burst.x, top: burst.y, width: 0, height: 0, pointerEvents: "none", zIndex: 2 }}>
      <style>{css}</style>
      {burst.items.map((s, i) => {
        const w = FRAME_W * s.scale;
        const h = FRAME_H * s.scale;
        return (
          <span
            key={i}
            style={{
              position: "absolute",
              left: s.dx - w / 2,
              top: s.dy - h / 2,
              width: w,
              height: h,
              animation: `sparkle-pop ${POP_IN_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1) both`,
              animationDelay: `${i * REVEAL_STAGGER_MS}ms`,
            }}
          >
            <span
              style={{
                "--w": `${w}px`,
                display: "block",
                width: "100%",
                height: "100%",
                transform: `rotate(${s.rotate}deg)`,
                backgroundImage: "url(/sparkle.webp)",
                backgroundSize: `${w * FRAMES}px ${h}px`,
                backgroundRepeat: "no-repeat",
                // steps(): jump from frame to frame like the GIF. Runs exactly once.
                animation: `sparkle-run ${FRAMES * 70}ms steps(${FRAMES}) 1 forwards`,
                animationDelay: `${i * REVEAL_STAGGER_MS}ms`,
              }}
            />
          </span>
        );
      })}
    </div>
  );
}
