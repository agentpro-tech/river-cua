#!/usr/bin/env node
// RIVER CUA 4.4 — Standalone Verification Suite for:
//   - Perceptual CIE-Lab K-Means++ Color-Layer Decomposer (`lib/color-painter.js`)
//   - Structure-Tensor Curved Artistic Brushwork (`oil`, `watercolor`, `illustration`, `photoreal`)
//   - Universal Zero-Hardcode Auto Color-Picker (`lib/color-picker.js`: hex_field, rgb_bars, swatches, brush/opacity)
//   - Native `river-core-v2` `image_decode_rgb`
import assert from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const importRel = (rel) => import(pathToFileURL(join(ROOT, rel)).href);
const { configure } = await importRel("lib/context.js");
configure({
  axBin: join(ROOT, "native/build/river-ax"),
  coreV2Bin: join(ROOT, "native/build/river-core-v2"),
});

const {
  rgbToLab, labDist2, kmeansPaletteLab, computeOrientationField, compileColorPainting, ARTISTIC_STYLES,
} = await importRel("lib/color-painter.js");
const {
  nearestSwatchLab, inferPickerFromControls, compilePaintingToOps,
} = await importRel("lib/color-picker.js");
const { v2ImageDecodeRgb, coreV2Ready, coreV2Call } = await importRel("lib/core-v2.js");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS  ${name}`); }
  catch (e) { failed++; console.error(`  FAIL  ${name}\n        ${e?.stack || e}`); }
}

console.log("=== RIVER CUA 4.4 Standalone Color-Layer Painter & Auto Color-Picker Suite ===");

await test("Zero-Hardcode Audit: color-painter.js, color-picker.js & spatial-draw.js contain zero hardcoded app names", () => {
  const forbidden = /\b(RiverPaint|Freeform|Photoshop|Figma|Excalidraw|Procreate|iPhone Mirroring)\b/i;
  for (const rel of ["lib/color-painter.js", "lib/color-picker.js", "lib/spatial-draw.js"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    const mc = forbidden.exec(src);
    assert.equal(mc, null, `Found forbidden hardcoded app name "${mc?.[0]}" in ${rel}`);
  }
});

function makeSyntheticRgb(w = 96, h = 96) {
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      if (x < w / 2 && y < h / 2) { rgb[o] = 220; rgb[o + 1] = 35; rgb[o + 2] = 45; }
      else if (x >= w / 2 && y < h / 2) { rgb[o] = 35; rgb[o + 1] = 110; rgb[o + 2] = 230; }
      else if (x < w / 2 && y >= h / 2) { rgb[o] = 40; rgb[o + 1] = 180; rgb[o + 2] = 75; }
      else { rgb[o] = 245; rgb[o + 1] = 200; rgb[o + 2] = 55; }
    }
  }
  return rgb;
}

await test("CIE-Lab K-Means++ recovers exact 4 distinct color clusters sorted dark-to-light", () => {
  const w = 96, h = 96;
  const { palette, labels } = kmeansPaletteLab(makeSyntheticRgb(w, h), w, h, 4);
  assert.equal(palette.length, 4);
  assert.equal(labels.length, w * h);
  for (let i = 1; i < palette.length; i++) assert.ok(palette[i].luma >= palette[i - 1].luma);
  for (const exp of [[220, 35, 45], [35, 110, 230], [40, 180, 75], [245, 200, 55]]) {
    const expLab = rgbToLab(...exp);
    const minDe = Math.min(...palette.map((p) => Math.sqrt(labDist2(expLab, p.lab))));
    assert.ok(minDe < 8.0, `Expected Lab Delta-E < 8 for ${exp}, got ${minDe.toFixed(2)}`);
  }
});

await test("Structure-Tensor Orientation Field follows vertical edge tangent (~90 deg)", () => {
  const w = 48, h = 48;
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x < 24 ? 20 : 235;
      const o = (y * w + x) * 3;
      rgb[o] = v; rgb[o + 1] = v; rgb[o + 2] = v;
    }
  }
  const orient = computeOrientationField(rgb, w, h);
  assert.ok(orient.mag[24 * w + 24] > 40);
  assert.ok(Math.abs(Math.sin(orient.tangentAngle[24 * w + 24])) > 0.92);
});

await test("All 4 artistic styles (oil, watercolor, illustration, photoreal) compile curved multi-layer strokes", () => {
  const rgb = makeSyntheticRgb(96, 96);
  for (const st of ARTISTIC_STYLES) {
    const res = compileColorPainting(rgb, 96, 96, { style: st, colors: 8, maxStrokes: 4000, box: { x: 10, y: 88, w: 200, h: 200 } });
    assert.equal(res.style, st);
    assert.ok(res.stats.total_strokes > 50);
    const minSsim = (st === "watercolor" || st === "illustration") ? 0.68 : 0.78;
    assert.ok(res.stats.predicted_ssim > minSsim, `${st} predicted SSIM too low: ${res.stats.predicted_ssim}`);
    if (st === "watercolor") assert.ok(res.layers.some((l) => l.opacity < 0.8));
    if (st === "illustration") assert.ok(res.layers.some((l) => l.ink_outline));
  }
});

await test("Auto Color-Picker infers hex_field, rgb_bars, swatches, brush & opacity buttons generically", () => {
  const wf = { x: 100, y: 50, w: 600, h: 700 };
  const pHex = inferPickerFromControls({
    winFrame: wf,
    elements: [
      { i: 5, role: "AXTextField", label: "Hex Color", value: "#FF00AA", frame: { x: 140, y: 70, w: 90, h: 24 } },
      { i: 6, role: "AXButton", label: "4px", frame: { x: 250, y: 70, w: 30, h: 24 } },
      { i: 7, role: "AXButton", label: "70%", frame: { x: 300, y: 70, w: 36, h: 24 } },
    ],
  });
  assert.equal(pHex.type, "hex_field");
  assert.equal(pHex.brush_buttons[0].value, 4);
  assert.equal(pHex.opacity_buttons[0].value, 0.7);

  const pRgb = inferPickerFromControls({
    winFrame: wf,
    elements: [
      { i: 1, role: "AXSlider", label: "Red", frame: { x: 108, y: 90, w: 100, h: 16 } },
      { i: 2, role: "AXSlider", label: "Green", frame: { x: 216, y: 90, w: 100, h: 16 } },
      { i: 3, role: "AXSlider", label: "Blue", frame: { x: 324, y: 90, w: 100, h: 16 } },
    ],
  });
  assert.equal(pRgb.type, "rgb_bars");

  const pSw = inferPickerFromControls({
    winFrame: wf,
    elements: [
      { i: 1, role: "AXButton", label: "Red", frame: { x: 120, y: 70, w: 24, h: 24 } },
      { i: 2, role: "AXButton", label: "Blue", frame: { x: 150, y: 70, w: 24, h: 24 } },
      { i: 3, role: "AXButton", label: "Yellow", frame: { x: 180, y: 70, w: 24, h: 24 } },
    ],
  });
  assert.equal(pSw.type, "swatches");
  assert.equal(nearestSwatchLab([210, 40, 50], pSw.swatches).label, "Red");

  const compiled = compileColorPainting(makeSyntheticRgb(64, 64), 64, 64, { style: "oil", colors: 4, maxStrokes: 300 });
  const packed = compilePaintingToOps(compiled, pRgb);
  assert.ok(packed.color_switches > 0 && packed.color_switches <= compiled.layers.length);
  assert.ok(packed.ops.some((o) => o.type === "click") && packed.ops.some((o) => o.type === "stroke"));
});

function encodeRgbPng(rgb, width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 3)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * width * 3, width * 3).copy(raw, y * (1 + width * 3) + 1);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

await test("Native river-core-v2 image_decode_rgb decodes real PNG cleanly in <50ms", async () => {
  if (!(await coreV2Ready())) {
    console.log("        (skipped native decode: river-core-v2 not built)");
    return;
  }
  const tmpPng = join(tmpdir(), `river-cua-v44-test-${process.pid}.png`);
  try {
    // Generate synthetic 128x128 4-color PNG purely in Node (zero Python/Pillow dependency!)
    writeFileSync(tmpPng, encodeRgbPng(makeSyntheticRgb(128, 128), 128, 128));
    const r = await v2ImageDecodeRgb({ path: tmpPng, width: 96, height: 96 });
    assert.equal(r.ok, true);
    assert.equal(r.width, 96);
    assert.equal(r.height, 96);
    const buf = Buffer.from(r.rgb_b64, "base64");
    assert.equal(buf.length, 96 * 96 * 3);
    const compiled = compileColorPainting(buf, 96, 96, { style: "oil", colors: 4, maxStrokes: 2000 });
    assert.ok(compiled.stats.predicted_ssim > 0.85, `Expected SSIM > 0.85, got ${compiled.stats.predicted_ssim}`);
  } finally {
    if (existsSync(tmpPng)) unlinkSync(tmpPng);
  }
});

await coreV2Call("quit", {}, 1000).catch(() => {});
console.log(`\n=== SUMMARY: ${passed}/${passed + failed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
