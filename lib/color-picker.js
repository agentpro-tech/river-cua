// RIVER CUA 4.4 — Universal Zero-Hardcode Auto Color-Picker & Brush/Opacity Mapper
// NEVER hardcodes any app name! Auto-discovers how an arbitrary desktop canvas app selects colors,
// brush sizes, and opacity via live AX controls, Vision OCR labels, and live RGB pixel sampling (`window_sample_rgb`):
//   Mode A — hex_field:  AXTextField labeled Hex / Color / # (any web/native color inspector panel)
//   Mode B — rgb_bars:   3 horizontal RGB slider bars (AXSlider or R/G/B toolbar bars or explicit generic geometry)
//   Mode C — swatches:   Clickable color swatch buttons / AXColorWell whose true RGB is auto-sampled via river-core-v2!
//   Mode D — none:       Gracefully paints monochrome/active color when target app exposes no color UI.
import { axCall, axReady } from "./ax.js";
import { coreV2Ready, v2WindowOcr, v2WindowSampleRgb } from "./core-v2.js";
import { rgbToLab, labDist2, rgbToHex } from "./color-painter.js";

const NAMED_SWATCH_RGB = {
  black: [20, 20, 22], white: [248, 248, 248], gray: [128, 128, 132], grey: [128, 128, 132],
  red: [224, 48, 48], crimson: [200, 28, 52], orange: [242, 136, 36], yellow: [246, 212, 46],
  green: [46, 174, 88], teal: [36, 168, 168], cyan: [44, 194, 228], blue: [46, 114, 232],
  indigo: [76, 70, 204], purple: [148, 68, 214], magenta: [222, 44, 184], pink: [240, 108, 166],
  brown: [138, 86, 48], beige: [224, 198, 162],
};

// Match any target RGB to the perceptually closest swatch in CIE-Lab space!
export function nearestSwatchLab(targetRgb, swatches = []) {
  if (!swatches.length) return null;
  const tLab = rgbToLab(targetRgb[0], targetRgb[1], targetRgb[2]);
  let best = swatches[0];
  let bestD = Infinity;
  for (const sw of swatches) {
    const lab = sw.lab || rgbToLab(sw.rgb[0], sw.rgb[1], sw.rgb[2]);
    const d = labDist2(tLab, lab);
    if (d < bestD) { bestD = d; best = sw; }
  }
  return best;
}

// Match a desired brush size (px) or opacity (0..1) to the closest available discovered button
export function nearestNumericButton(targetVal, buttons = []) {
  if (!Array.isArray(buttons) || !buttons.length) return null;
  let best = buttons[0], bestDiff = Infinity;
  for (const b of buttons) {
    const d = Math.abs(Number(b.value) - Number(targetVal));
    if (d < bestDiff) { bestDiff = d; best = b; }
  }
  return best;
}

// Convert window-local screen frame to window-local center point
function localCenter(elFrame, winFrame) {
  if (!elFrame || !winFrame) return null;
  return {
    x: Math.round((elFrame.x - winFrame.x) + elFrame.w * 0.5),
    y: Math.round((elFrame.y - winFrame.y) + elFrame.h * 0.5),
    w: Math.round(elFrame.w),
    h: Math.round(elFrame.h),
    lx: Math.round(elFrame.x - winFrame.x),
    ly: Math.round(elFrame.y - winFrame.y),
  };
}

// Normalize caller-supplied explicit picker spec (100% generic geometry, zero app hardcoding!)
function normalizeExplicitPicker(spec) {
  if (!spec || typeof spec !== "object") return null;
  const type = String(spec.type || "none").toLowerCase();
  const out = { type, source: "explicit" };
  if (type === "rgb_bars" && Array.isArray(spec.r) && Array.isArray(spec.g) && Array.isArray(spec.b)) {
    out.r = spec.r.map(Number); // [x1, x2, y] window-local
    out.g = spec.g.map(Number);
    out.b = spec.b.map(Number);
  } else if (type === "swatches" && Array.isArray(spec.swatches)) {
    out.swatches = spec.swatches
      .filter((s) => s && Array.isArray(s.rgb) && s.x !== undefined && s.y !== undefined)
      .map((s) => ({
        x: Number(s.x), y: Number(s.y), rgb: s.rgb.map(Number),
        lab: rgbToLab(Number(s.rgb[0]), Number(s.rgb[1]), Number(s.rgb[2])),
        label: s.label || rgbToHex(s.rgb),
      }));
  } else if (type === "hex_field") {
    out.hex_field = { element_index: spec.element_index, label: spec.label || "Hex", x: spec.x, y: spec.y };
  }
  if (Array.isArray(spec.brush_buttons)) {
    out.brush_buttons = spec.brush_buttons.map((b) => ({ value: Number(b.value ?? b.size), x: Number(b.x), y: Number(b.y) }));
  }
  if (Array.isArray(spec.opacity_buttons)) {
    out.opacity_buttons = spec.opacity_buttons.map((b) => ({ value: Number(b.value ?? b.opacity), x: Number(b.x), y: Number(b.y) }));
  }
  return out;
}

// Pure classifier (exported & unit-tested!) from generic AX controls + OCR items -> discovered picker spec
export function inferPickerFromControls({ elements = [], ocrItems = [], winFrame = null } = {}) {
  const wf = winFrame || { x: 0, y: 0, w: 800, h: 600 };
  const result = { type: "none", source: "auto_discovered", brush_buttons: [], opacity_buttons: [] };

  // 1. Discover numeric brush size buttons (e.g. "1px", "2", "4", "8", "16", "32") & opacity buttons ("40%", "70%", "100%")
  const allLabels = [
    ...elements.map((e) => ({ label: String(e.label || e.value || "").trim(), role: e.role || "", pt: localCenter(e.frame, wf), el: e })),
    ...ocrItems.map((o) => ({ label: String(o.text || "").trim(), role: "AXOCRText", pt: { x: o.cx, y: o.cy, w: o.local_frame?.w || 24, h: o.local_frame?.h || 18, lx: o.local_frame?.x ?? o.cx, ly: o.local_frame?.y ?? o.cy }, el: o })),
  ];
  const seenBrush = new Set();
  const seenOp = new Set();
  for (const item of allLabels) {
    if (!item.pt || !item.label) continue;
    // Only inspect toolbar bands (top 22% or left/right 18% of window) so canvas numbers aren't misread as tool buttons!
    const inToolbar = item.pt.y <= wf.h * 0.22 || item.pt.x <= wf.w * 0.18 || item.pt.x >= wf.w * 0.82;
    if (!inToolbar) continue;
    const opMatch = /^(\d{2,3})\s*%$/.exec(item.label);
    if (opMatch) {
      const pct = Number(opMatch[1]);
      if (pct >= 10 && pct <= 100 && !seenOp.has(pct)) {
        seenOp.add(pct);
        result.opacity_buttons.push({ value: pct / 100, x: item.pt.x, y: item.pt.y, label: item.label });
      }
      continue;
    }
    const szMatch = /^(\d{1,2})\s*(?:px|pt)?$/i.exec(item.label);
    if (szMatch) {
      const sz = Number(szMatch[1]);
      if ([1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64].includes(sz) && !seenBrush.has(sz)) {
        seenBrush.add(sz);
        result.brush_buttons.push({ value: sz, x: item.pt.x, y: item.pt.y, label: item.label });
      }
    }
  }
  result.brush_buttons.sort((a, b) => a.value - b.value);
  result.opacity_buttons.sort((a, b) => a.value - b.value);

  // 2. Mode A: Hex Color Input Field (AXTextField labeled Hex / # / Color Hex)
  const hexField = elements.find((e) =>
    /^(AXTextField|AXComboBox)$/.test(e.role || "")
    && (/(hex|color\s*code|mã\s*màu)/i.test(`${e.label || ""} ${e.placeholder || ""}`) || /^#?[0-9a-f]{6}$/i.test(String(e.value || "").trim()))
  );
  if (hexField) {
    const pt = localCenter(hexField.frame, wf);
    result.type = "hex_field";
    result.hex_field = { element_index: hexField.i, label: hexField.label || "Hex", ...(pt ? { x: pt.x, y: pt.y } : {}) };
    return result;
  }

  // 3. Mode B: Three RGB Sliders (AXSlider labeled R/Red, G/Green, B/Blue)
  const sliders = elements.filter((e) => e.role === "AXSlider" && e.frame && e.frame.w > 30);
  const findChannel = (re) => sliders.find((s) => re.test(String(s.label || "")));
  const rSl = findChannel(/^(r|red|đỏ)\b/i);
  const gSl = findChannel(/^(g|green|xanh\s*lá)\b/i);
  const bSl = findChannel(/^(b|blue|xanh\s*dương)\b/i);
  if (rSl && gSl && bSl) {
    const toBar = (el) => {
      const lx = Math.round(el.frame.x - wf.x);
      const ly = Math.round(el.frame.y - wf.y + el.frame.h * 0.5);
      return [lx + 4, lx + Math.round(el.frame.w) - 4, ly];
    };
    result.type = "rgb_bars";
    result.r = toBar(rSl);
    result.g = toBar(gSl);
    result.b = toBar(bSl);
    return result;
  }

  // 4. Mode C: Clickable Swatch Buttons / AXColorWells in toolbar (named or sampled later via window_sample_rgb!)
  const swatchCandidates = [];
  for (const e of elements) {
    if (!e.frame || !/^(AXColorWell|AXButton|AXRadioButton|AXCheckBox)$/.test(e.role || "")) continue;
    const pt = localCenter(e.frame, wf);
    if (!pt) continue;
    const inChrome = pt.y <= wf.h * 0.25 || pt.y >= wf.h * 0.78 || pt.x <= wf.w * 0.20 || pt.x >= wf.w * 0.80;
    const isSmallSwatch = pt.w >= 10 && pt.w <= 48 && pt.h >= 10 && pt.h <= 48;
    const lbl = String(e.label || "").toLowerCase();
    const namedKey = Object.keys(NAMED_SWATCH_RGB).find((k) => new RegExp(`(^|\\b)${k}(\\b|$)`, "i").test(lbl));
    if (e.role === "AXColorWell" || (inChrome && isSmallSwatch && (namedKey || /color|swatch|màu/i.test(lbl)))) {
      swatchCandidates.push({
        x: pt.x, y: pt.y, label: e.label || "swatch",
        rgb: namedKey ? NAMED_SWATCH_RGB[namedKey] : null,
        needs_sample: !namedKey,
      });
    }
  }
  if (swatchCandidates.length >= 3) {
    result.type = "swatches";
    result.swatches = swatchCandidates.slice(0, 48).map((s) => ({
      ...s,
      ...(s.rgb ? { lab: rgbToLab(s.rgb[0], s.rgb[1], s.rgb[2]) } : {}),
    }));
    return result;
  }

  return result;
}

// Live Auto-Discovery on any running macOS window (AX + OCR + live pixel RGB sampling for unlabeled swatches!)
export async function discoverColorPicker({ pid, wid, winFrame = null, explicitPicker = null } = {}) {
  const explicit = normalizeExplicitPicker(explicitPicker);
  if (explicit) return explicit;

  let elements = [];
  if (pid && wid && (await axReady())) {
    const tr = await axCall("tree", { pid, window_id: wid, max: 320 }, 3_500).catch(() => null);
    if (tr?.ok && Array.isArray(tr.elements)) elements = tr.elements;
  }

  // OCR top toolbar band (top 20% only -> ~45ms) to discover unlabeled brush/opacity/RGB bars on custom canvas apps!
  let ocrItems = [];
  if (wid && (await coreV2Ready())) {
    const o = await v2WindowOcr({ wid, roi: [0, 0, 1, 0.20], accurate: false, includeIcons: false, languages: ["en-US"] }).catch(() => null);
    if (o?.ok && Array.isArray(o.items)) ocrItems = o.items;
  }

  const picker = inferPickerFromControls({ elements, ocrItems, winFrame });

  // Live pixel calibration for any unlabeled swatch buttons via native window_sample_rgb!
  if (picker.type === "swatches" && wid && (await coreV2Ready())) {
    const need = picker.swatches.filter((s) => s.needs_sample || !s.rgb);
    if (need.length) {
      const samp = await v2WindowSampleRgb({ wid, points: need.map((s) => [s.x, s.y]) }).catch(() => null);
      if (samp?.ok && Array.isArray(samp.samples)) {
        need.forEach((sw, idx) => {
          const rgb = samp.samples[idx];
          if (Array.isArray(rgb) && rgb.length === 3) {
            sw.rgb = rgb;
            sw.lab = rgbToLab(rgb[0], rgb[1], rgb[2]);
            sw.needs_sample = false;
          }
        });
      }
    }
    picker.swatches = picker.swatches.filter((s) => Array.isArray(s.rgb) && s.rgb.length === 3);
    if (!picker.swatches.length) picker.type = "none";
  }

  return picker;
}

// Compile full color-layer painting plan + Auto Color-Picker ops into ONE flat stream of stroke_batch ops!
// Minimizes UI clicks by only emitting color/brush/opacity changes when the state actually changes!
export function compilePaintingToOps(compiled, picker = { type: "none" }) {
  const ops = [];
  let curRgb = null;
  let curBrush = null;
  let curOpacity = null;
  let colorSwitches = 0;
  let brushSwitches = 0;
  let hexCallbacks = 0;

  for (const layer of compiled.layers || []) {
    if (!layer.strokes?.length) continue;

    // 1. Brush size switch (only when brush changes and picker exposes brush buttons!)
    if (picker.brush_buttons?.length && layer.brush_px !== curBrush) {
      const btn = nearestNumericButton(layer.brush_px, picker.brush_buttons);
      if (btn && btn.value !== curBrush) {
        ops.push({ type: "click", x: btn.x, y: btn.y, pressure: 1.0 });
        curBrush = btn.value;
        brushSwitches++;
      }
    }

    // 2. Opacity switch (only when opacity changes and picker exposes opacity buttons!)
    if (picker.opacity_buttons?.length && layer.opacity !== curOpacity) {
      const btn = nearestNumericButton(layer.opacity, picker.opacity_buttons);
      if (btn && btn.value !== curOpacity) {
        ops.push({ type: "click", x: btn.x, y: btn.y, pressure: 1.0 });
        curOpacity = btn.value;
      }
    }

    // 3. Color switch (ONLY ONCE per K-Means color cluster!)
    const targetRgb = layer.rgb;
    if (picker.type === "rgb_bars" && picker.r && picker.g && picker.b) {
      const rN = targetRgb[0] / 255, gN = targetRgb[1] / 255, bN = targetRgb[2] / 255;
      let changed = false;
      if (!curRgb || Math.abs(rN - curRgb[0]) > 0.004) {
        ops.push({ type: "click", x: picker.r[0] + rN * (picker.r[1] - picker.r[0]), y: picker.r[2], pressure: 1.0 });
        changed = true;
      }
      if (!curRgb || Math.abs(gN - curRgb[1]) > 0.004) {
        ops.push({ type: "click", x: picker.g[0] + gN * (picker.g[1] - picker.g[0]), y: picker.g[2], pressure: 1.0 });
        changed = true;
      }
      if (!curRgb || Math.abs(bN - curRgb[2]) > 0.004) {
        ops.push({ type: "click", x: picker.b[0] + bN * (picker.b[1] - picker.b[0]), y: picker.b[2], pressure: 1.0 });
        changed = true;
      }
      if (changed) { curRgb = [rN, gN, bN]; colorSwitches++; }
    } else if (picker.type === "swatches" && picker.swatches?.length) {
      const sw = nearestSwatchLab(targetRgb, picker.swatches);
      if (sw && (!curRgb || curRgb[0] !== sw.x || curRgb[1] !== sw.y)) {
        ops.push({ type: "click", x: sw.x, y: sw.y, pressure: 1.0 });
        curRgb = [sw.x, sw.y];
        colorSwitches++;
      }
    } else if (picker.type === "hex_field" && picker.hex_field) {
      const hex = rgbToHex(targetRgb);
      if (curRgb !== hex) {
        ops.push({ type: "hex_pick", hex, hex_field: picker.hex_field });
        curRgb = hex;
        colorSwitches++;
        hexCallbacks++;
      }
    }

    // 4. All strokes belonging to this color cluster!
    for (const st of layer.strokes) {
      ops.push({ type: "stroke", points: st });
    }
  }

  return {
    ops,
    color_switches: colorSwitches,
    brush_switches: brushSwitches,
    has_hex_callbacks: hexCallbacks > 0,
    picker_type: picker.type || "none",
  };
}
