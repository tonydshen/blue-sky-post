// Regenerates the Blue Sky Post app icon, Android adaptive-icon layers,
// splash image and favicon.
//
// Usage (from the project root):
//   node scripts/draw-icon.js            # writes into assets/images/
//   node scripts/draw-icon.js <outDir>   # writes elsewhere, e.g. to preview
//
// Draws a white cloud with an upload arrow on a blue-sky gradient. Shapes are
// signed distance functions in a 1024x1024 design space, rendered with 1px
// anti-aliasing at any output size. Uses jimp-compact, which ships with Expo.
// After regenerating, rebuild the app to see the new icon/splash.
// Splash background colours live in app.json (expo-splash-screen plugin).
const fs = require("fs");
const path = require("path");
const projectDir = path.resolve(__dirname, "..");
const outDir = path.resolve(process.argv[2] || path.join(projectDir, "assets", "images"));
fs.mkdirSync(outDir, { recursive: true });
const Jimp = require(path.join(projectDir, "node_modules", "jimp-compact"));

// ---------- colours ----------
const SKY_TOP = [0x0d, 0x5b, 0xd7]; // deep blue
const SKY_BOTTOM = [0x4f, 0xc3, 0xf7]; // light sky blue
const ARROW_TOP = [0x15, 0x65, 0xe0];
const ARROW_BOTTOM = [0x1e, 0x9b, 0xf0];
const WHITE = [255, 255, 255];

// ---------- SDF helpers ----------
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;
const sdRoundBox = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
// Exact SDF of a triangle (Inigo Quilez)
const sdTriangle = (px, py, [ax, ay], [bx, by], [cx, cy]) => {
  const e0 = [bx - ax, by - ay], e1 = [cx - bx, cy - by], e2 = [ax - cx, ay - cy];
  const v0 = [px - ax, py - ay], v1 = [px - bx, py - by], v2 = [px - cx, py - cy];
  const seg = (v, e) => {
    const t = clamp((v[0] * e[0] + v[1] * e[1]) / (e[0] * e[0] + e[1] * e[1]), 0, 1);
    return [v[0] - e[0] * t, v[1] - e[1] * t];
  };
  const pq0 = seg(v0, e0), pq1 = seg(v1, e1), pq2 = seg(v2, e2);
  const s = Math.sign(e0[0] * e2[1] - e0[1] * e2[0]);
  const d = [
    [pq0[0] ** 2 + pq0[1] ** 2, s * (v0[0] * e0[1] - v0[1] * e0[0])],
    [pq1[0] ** 2 + pq1[1] ** 2, s * (v1[0] * e1[1] - v1[1] * e1[0])],
    [pq2[0] ** 2 + pq2[1] ** 2, s * (v2[0] * e2[1] - v2[1] * e2[0])],
  ];
  const dmin = Math.min(d[0][0], d[1][0], d[2][0]);
  const smin = Math.min(d[0][1], d[1][1], d[2][1]);
  return -Math.sqrt(dmin) * Math.sign(smin);
};
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ---------- the artwork (design space 1024, centred on 512,512) ----------
// `s` scales the cloud+arrow about the centre.
// Smooth union: blends shapes with a fillet of size k (no notches at seams)
const smin = (a, b, k) => {
  const h = clamp(0.5 + (0.5 * (b - a)) / k, 0, 1);
  return b + (a - b) * h - k * h * (1 - h);
};
const cloudSd = (x, y) => {
  const base = sdRoundBox(x, y, 512, 615, 266, 85, 85); // flat-bottomed pill
  // Side puffs touch the base's bottom line (y=700) and extend past its
  // rounded ends, so the outline flows into the flat bottom without kinks
  const left = sdCircle(x, y, 334, 600, 100); // small puff
  const top = sdCircle(x, y, 518, 482, 166); // big puff
  const right = sdCircle(x, y, 688, 582, 118); // medium puff
  // Small fillet between puffs softens the seams but keeps the dips. The base
  // is joined with a plain union: its ends sit inside the side puffs and its
  // flat bottom is tangent to them, so a fillet there would only add a wave.
  return Math.min(base, smin(smin(left, top, 10), right, 10));
};
const arrowSd = (x, y) => {
  // Shaft starts well inside the head so there's no seam where they meet
  const shaft = sdRoundBox(x, y, 512, 560, 42, 92, 18);
  const r = 14; // rounded corners on the head
  const head = sdTriangle(x, y, [512, 362 + r * 2], [400 + r * 1.7, 505 - r], [624 - r * 1.7, 505 - r]) - r;
  return Math.min(shaft, head);
};

// Render one layer. mode: "full" | "foreground" | "background" | "mono"
const render = async (size, mode, scale = 1) => {
  const img = new Jimp(size, size, 0x00000000);
  const k = 1024 / size; // design units per output pixel (AA width)
  const data = img.bitmap.data;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      // pixel centre in design space, then undo the artwork scale
      const dx = (px + 0.5) * k, dy = (py + 0.5) * k;
      const x = 512 + (dx - 512) / scale, y = 512 + (dy - 512) / scale;
      const aa = k / scale;

      let col = [0, 0, 0], alpha = 0;
      const over = (c, a) => {
        // "over" compositing of colour c with alpha a onto (col, alpha)
        const outA = a + alpha * (1 - a);
        if (outA > 0) col = col.map((v, i) => (c[i] * a + v * alpha * (1 - a)) / outA);
        alpha = outA;
      };

      if (mode === "full" || mode === "background") {
        // Sky gradient, slightly diagonal, plus a soft glow behind the cloud
        const t = clamp((dy * 0.85 + dx * 0.15) / 1024, 0, 1);
        let sky = mix(SKY_TOP, SKY_BOTTOM, t);
        const glow = 0.18 * (1 - smoothstep(0, 520, Math.hypot(dx - 512, dy - 470)));
        sky = mix(sky, WHITE, glow);
        over(sky, 1);
      }
      if (mode === "background") {
        setPx(data, size, px, py, col, alpha);
        continue;
      }

      const c = cloudSd(x, y);
      const a = arrowSd(x, y);
      if (mode === "mono") {
        // Themed icon: cloud with the arrow cut out, single colour
        const d = Math.max(c, -a);
        over(WHITE, clamp(0.5 - d / aa, 0, 1));
      } else {
        // Soft shadow under the cloud
        const sh = cloudSd(x, y - 18);
        over([10, 50, 120], 0.22 * (1 - smoothstep(-20, 40, sh)));
        // Cloud with a very light vertical shade for depth
        const cloudCol = mix(WHITE, [0xe6, 0xf2, 0xff], smoothstep(420, 700, y));
        over(cloudCol, clamp(0.5 - c / aa, 0, 1));
        // Arrow
        const arrowCol = mix(ARROW_TOP, ARROW_BOTTOM, smoothstep(360, 680, y));
        over(arrowCol, clamp(0.5 - a / aa, 0, 1));
      }
      setPx(data, size, px, py, col, alpha);
    }
  }
  return img;
};

function setPx(data, size, px, py, col, alpha) {
  const i = (py * size + px) * 4;
  data[i] = Math.round(col[0]);
  data[i + 1] = Math.round(col[1]);
  data[i + 2] = Math.round(col[2]);
  data[i + 3] = Math.round(alpha * 255);
}

(async () => {
  const out = (f) => path.join(outDir, f);
  // Main icon (iOS / fallback): artwork a bit larger in the square
  await (await render(1024, "full", 1.18)).writeAsync(out("icon.png"));
  // Android adaptive icon: launchers crop to a ~66% circle, keep art inside it
  await (await render(1024, "foreground", 0.95)).writeAsync(out("adaptive-icon.png"));
  await (await render(1024, "background")).writeAsync(out("adaptive-background.png"));
  await (await render(1024, "mono", 0.95)).writeAsync(out("adaptive-monochrome.png"));
  // Splash screen: cloud on transparent; the solid sky colour comes from
  // app.json. Android 12+ crops the splash icon to a circle (~2/3 of the
  // image), so use the same safe scale as the adaptive icon.
  await (await render(1024, "foreground", 0.95)).writeAsync(out("splash-icon.png"));
  // Web favicon
  await (await render(48, "full", 1.5)).writeAsync(out("favicon.png"));
  console.log("done");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
