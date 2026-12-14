// RIVER CUA 4.4 — Perceptual CIE-Lab K-Means++ Color-Layer Decomposer & Artistic Brushwork Engine
// Zero external npm dependencies · 100% Zero-Hardcode · Supports 4 true full-color artistic painting styles:
//   - "oil":          Curved, structure-tensor contour-following oil/impressionist brush strokes (32->16->8->4->2px)
//   - "watercolor":   Translucent layered washes (40% -> 70% opacity) + crisp dark contour ink accents
//   - "illustration": Flat cel-shaded K-Means region fills + bold Sobel-traced ink outlines
//   - "photoreal":    Curved directional underpainting + pixel-exact 1px residual finish (high SSIM)
//
// Groups all strokes strictly by K-Means color cluster (sorted dark-to-light like classical painters),
// minimizing color-picker switches from thousands down to only K switches per pass!

// ── Perceptual sRGB <-> CIE-Lab Color Math ─────────────────────────────────────
export function rgbToLab(r, g, b) {
  let sr = r / 255;
  let sg = g / 255;
  let sb = b / 255;
  sr = sr <= 0.04045 ? sr / 12.92 : Math.pow((sr + 0.055) / 1.055, 2.4);
  sg = sg <= 0.04045 ? sg / 12.92 : Math.pow((sg + 0.055) / 1.055, 2.4);
  sb = sb <= 0.04045 ? sb / 12.92 : Math.pow((sb + 0.055) / 1.055, 2.4);

  const x = (sr * 0.4124564 + sg * 0.3575761 + sb * 0.1804375) / 0.95047;
  const y = (sr * 0.2126729 + sg * 0.7151522 + sb * 0.0721750) / 1.00000;
  const z = (sr * 0.0193339 + sg * 0.1191920 + sb * 0.9503041) / 1.08883;

  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labDist2(a, b) {
  const dl = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dl * dl + da * da + db * db;
}

export function rgbToHex([r, g, b]) {
  const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`.toUpperCase();
}

// Deterministic PRNG (Mulberry32) so K-Means++ initialization is 100% reproducible across runs/tests
function mulberry32(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── Perceptual CIE-Lab K-Means++ Color-Layer Quantizer ─────────────────────────
// Saturation-weighted sampling ensures vivid accents (red sweaters, neon signs, flowers) always earn
// dedicated palette clusters instead of being averaged out by large low-chroma backgrounds!
export function kmeansPaletteLab(rgb, width, height, k = 24, { maxIter = 14, sampleMax = 12_000, saturationBoost = 1.6, seed = 1337 } = {}) {
  const nPix = width * height;
  const K = Math.max(2, Math.min(128, Math.round(Number(k) || 24), nPix));
  const rand = mulberry32(seed);

  // Build uniformly strided sample + perceptual CIE-Lab + chroma weights
  const step = Math.max(1, Math.floor(nPix / sampleMax));
  const samplesL = [];
  const samplesA = [];
  const samplesB = [];
  const samplesW = [];
  const samplesR = [];
  const samplesG = [];
  const samplesBl = [];

  for (let i = 0; i < nPix; i += step) {
    const o = i * 3;
    const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2];
    const [L, A, B] = rgbToLab(r, g, b);
    const chroma = Math.hypot(A, B);
    const weight = 1.0 + (saturationBoost > 0 ? Math.min(2.5, (chroma / 55.0) * saturationBoost) : 0);
    samplesL.push(L); samplesA.push(A); samplesB.push(B); samplesW.push(weight);
    samplesR.push(r); samplesG.push(g); samplesBl.push(b);
  }
  const S = samplesL.length;

  // K-Means++ initialization in CIE-Lab space
  const centL = new Float64Array(K);
  const centA = new Float64Array(K);
  const centB = new Float64Array(K);
  const first = Math.floor(rand() * S);
  centL[0] = samplesL[first]; centA[0] = samplesA[first]; centB[0] = samplesB[first];

  const minD2 = new Float64Array(S);
  minD2.fill(Infinity);
  for (let c = 1; c < K; c++) {
    const prevL = centL[c - 1], prevA = centA[c - 1], prevB = centB[c - 1];
    let totalW = 0;
    for (let i = 0; i < S; i++) {
      const dl = samplesL[i] - prevL, da = samplesA[i] - prevA, db = samplesB[i] - prevB;
      const d2 = dl * dl + da * da + db * db;
      if (d2 < minD2[i]) minD2[i] = d2;
      totalW += minD2[i] * samplesW[i];
    }
    let pick = Math.floor(rand() * S);
    if (totalW > 1e-9) {
      let target = rand() * totalW;
      for (let i = 0; i < S; i++) {
        target -= minD2[i] * samplesW[i];
        if (target <= 0) { pick = i; break; }
      }
    }
    centL[c] = samplesL[pick]; centA[c] = samplesA[pick]; centB[c] = samplesB[pick];
  }

  // Weighted Lloyd refinement in CIE-Lab space
  const assign = new Uint16Array(S);
  const sumL = new Float64Array(K), sumA = new Float64Array(K), sumB = new Float64Array(K);
  const sumR = new Float64Array(K), sumG = new Float64Array(K), sumBl = new Float64Array(K);
  const sumW = new Float64Array(K);

  for (let it = 0; it < maxIter; it++) {
    sumL.fill(0); sumA.fill(0); sumB.fill(0);
    sumR.fill(0); sumG.fill(0); sumBl.fill(0);
    sumW.fill(0);
    let moved = 0;

    for (let i = 0; i < S; i++) {
      const l = samplesL[i], a = samplesA[i], b = samplesB[i];
      let best = 0, bestD = Infinity;
      for (let c = 0; c < K; c++) {
        const dl = l - centL[c], da = a - centA[c], db = b - centB[c];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) { bestD = d; best = c; }
      }
      if (assign[i] !== best) { assign[i] = best; moved++; }
      const w = samplesW[i];
      sumL[best] += l * w; sumA[best] += a * w; sumB[best] += b * w;
      sumR[best] += samplesR[i] * w; sumG[best] += samplesG[i] * w; sumBl[best] += samplesBl[i] * w;
      sumW[best] += w;
    }

    for (let c = 0; c < K; c++) {
      if (sumW[c] > 0) {
        centL[c] = sumL[c] / sumW[c];
        centA[c] = sumA[c] / sumW[c];
        centB[c] = sumB[c] / sumW[c];
      }
    }
    if (it >= 2 && moved <= Math.max(2, S * 0.002)) break;
  }

  // Final RGB centroids computed directly from weighted RGB sample means (exact sRGB gamut!)
  const rawClusters = [];
  for (let c = 0; c < K; c++) {
    if (sumW[c] <= 0) continue;
    const r = Math.max(0, Math.min(255, Math.round(sumR[c] / sumW[c])));
    const g = Math.max(0, Math.min(255, Math.round(sumG[c] / sumW[c])));
    const b = Math.max(0, Math.min(255, Math.round(sumBl[c] / sumW[c])));
    const lab = rgbToLab(r, g, b);
    rawClusters.push({ rgb: [r, g, b], lab, hex: rgbToHex([r, g, b]), weight: sumW[c], luma: 0.299 * r + 0.587 * g + 0.114 * b });
  }
  // Sort dark-to-light (classical oil underpainting -> highlights order!)
  rawClusters.sort((a, b) => a.luma - b.luma);

  const M = rawClusters.length;
  const palR = new Float32Array(M), palG = new Float32Array(M), palB = new Float32Array(M);
  const palL = new Float32Array(M), palA = new Float32Array(M), palLb = new Float32Array(M);
  for (let c = 0; c < M; c++) {
    palR[c] = rawClusters[c].rgb[0]; palG[c] = rawClusters[c].rgb[1]; palB[c] = rawClusters[c].rgb[2];
    palL[c] = rawClusters[c].lab[0]; palA[c] = rawClusters[c].lab[1]; palLb[c] = rawClusters[c].lab[2];
  }

  // Assign EVERY pixel to its closest cluster in CIE-Lab (using fast quantized 5-bit LUT cache: 32^3 = 32768 entries!)
  const lut = new Int16Array(32768).fill(-1);
  const labels = new Uint16Array(nPix);
  const counts = new Uint32Array(M);
  for (let i = 0; i < nPix; i++) {
    const o = i * 3;
    const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2];
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let best = lut[key];
    if (best < 0) {
      const [L, A, B] = rgbToLab(r, g, b);
      let bestD = Infinity;
      best = 0;
      for (let c = 0; c < M; c++) {
        const dl = L - palL[c], da = A - palA[c], db = B - palLb[c];
        const d = dl * dl + da * da + db * db;
        if (d < bestD) { bestD = d; best = c; }
      }
      lut[key] = best;
    }
    labels[i] = best;
    counts[best]++;
  }

  const palette = rawClusters.map((c, idx) => ({
    index: idx,
    rgb: c.rgb,
    hex: c.hex,
    lab: c.lab.map((v) => Math.round(v * 100) / 100),
    luma: Math.round(c.luma * 10) / 10,
    pixels: counts[idx],
  }));

  return { palette, labels, counts };
}

// ── Structure-Tensor Orientation & Edge Field (Flows brushstrokes along real object contours!) ──
export function computeOrientationField(rgb, width, height) {
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    gray[i] = 0.299 * rgb[o] + 0.587 * rgb[o + 1] + 0.114 * rgb[o + 2];
  }
  const jxx = new Float32Array(n);
  const jxy = new Float32Array(n);
  const jyy = new Float32Array(n);
  const mag = new Float32Array(n);

  for (let y = 1; y < height - 1; y++) {
    const ym = (y - 1) * width, y0 = y * width, yp = (y + 1) * width;
    for (let x = 1; x < width - 1; x++) {
      // Multi-channel RGB structure tensor (captures BOTH luminance AND vivid isoluminant color edges like red vs blue!)
      let gxx = 0, gxy = 0, gyy = 0;
      for (let ch = 0; ch < 3; ch++) {
        const gx = -rgb[(ym + x - 1) * 3 + ch] + rgb[(ym + x + 1) * 3 + ch]
          - 2 * rgb[(y0 + x - 1) * 3 + ch] + 2 * rgb[(y0 + x + 1) * 3 + ch]
          - rgb[(yp + x - 1) * 3 + ch] + rgb[(yp + x + 1) * 3 + ch];
        const gy = -rgb[(ym + x - 1) * 3 + ch] - 2 * rgb[(ym + x) * 3 + ch] - rgb[(ym + x + 1) * 3 + ch]
          + rgb[(yp + x - 1) * 3 + ch] + 2 * rgb[(yp + x) * 3 + ch] + rgb[(yp + x + 1) * 3 + ch];
        gxx += gx * gx;
        gxy += gx * gy;
        gyy += gy * gy;
      }
      const idx = y0 + x;
      jxx[idx] = gxx / 3;
      jxy[idx] = gxy / 3;
      jyy[idx] = gyy / 3;
      mag[idx] = Math.sqrt((gxx + gyy) / 3) * 0.25;
    }
  }

  // Smooth structure tensor (separable 5-tap box average) for fluid painterly brushstroke flow!
  const smooth = (arr) => {
    const tmp = new Float32Array(n);
    const out = new Float32Array(n);
    const r = 2;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let s = 0, c = 0;
        for (let k = -r; k <= r; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < width) { s += arr[row + xx]; c++; }
        }
        tmp[row + x] = s / c;
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let s = 0, c = 0;
        for (let k = -r; k <= r; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < height) { s += tmp[yy * width + x]; c++; }
        }
        out[y * width + x] = s / c;
      }
    }
    return out;
  };

  const sxx = smooth(jxx), sxy = smooth(jxy), syy = smooth(jyy);
  const tangentAngle = new Float32Array(n);
  const coherence = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = sxx[i], b = sxy[i], c = syy[i];
    // Minor eigenvector of structure tensor = contour tangent direction!
    const gradAngle = 0.5 * Math.atan2(2 * b, a - c);
    tangentAngle[i] = gradAngle + Math.PI * 0.5;
    const tr = a + c;
    const disc = Math.hypot(a - c, 2 * b);
    coherence[i] = tr > 1e-3 ? disc / tr : 0;
  }
  return { tangentAngle, mag, coherence };
}

// Fast canvas simulator (paints strokes with alpha blending into simulated RGB canvas so finer passes target ONLY remaining error!)
function simPaintStroke(simRgb, width, height, pts, rgb, radius, alpha = 1.0) {
  const [cr, cg, cb] = rgb;
  const r = Math.max(0.5, radius * 0.5);
  const r2 = r * r;
  const ir = Math.ceil(r);
  const invA = 1 - alpha;
  for (let p = 0; p < pts.length; p++) {
    const x0 = pts[p][0], y0 = pts[p][1];
    const x1 = p + 1 < pts.length ? pts[p + 1][0] : x0;
    const y1 = p + 1 < pts.length ? pts[p + 1][1] : y0;
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, r * 0.65)));
    for (let s = 0; s <= steps; s++) {
      const cx = Math.round(x0 + ((x1 - x0) * s) / steps);
      const cy = Math.round(y0 + ((y1 - y0) * s) / steps);
      const yMin = Math.max(0, cy - ir), yMax = Math.min(height - 1, cy + ir);
      const xMin = Math.max(0, cx - ir), xMax = Math.min(width - 1, cx + ir);
      for (let yy = yMin; yy <= yMax; yy++) {
        const dy = yy - cy;
        const row = yy * width;
        for (let xx = xMin; xx <= xMax; xx++) {
          const dx = xx - cx;
          if (dx * dx + dy * dy <= r2) {
            const o = (row + xx) * 3;
            if (alpha >= 0.99) {
              simRgb[o] = cr; simRgb[o + 1] = cg; simRgb[o + 2] = cb;
            } else {
              simRgb[o] = Math.round(simRgb[o] * invA + cr * alpha);
              simRgb[o + 1] = Math.round(simRgb[o + 1] * invA + cg * alpha);
              simRgb[o + 2] = Math.round(simRgb[o + 2] * invA + cb * alpha);
            }
          }
        }
      }
    }
  }
}

export function computeRgbSsim(a, b, width, height) {
  const n = width * height;
  let mse = 0;
  const la = new Float32Array(n);
  const lb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    const dr = (a[o] - b[o]) / 255, dg = (a[o + 1] - b[o + 1]) / 255, db = (a[o + 2] - b[o + 2]) / 255;
    mse += (dr * dr + dg * dg + db * db) / 3;
    la[i] = (0.299 * a[o] + 0.587 * a[o + 1] + 0.114 * a[o + 2]) / 255;
    lb[i] = (0.299 * b[o] + 0.587 * b[o + 1] + 0.114 * b[o + 2]) / 255;
  }
  mse /= Math.max(1, n);
  const psnr = 10 * Math.log10(1 / Math.max(mse, 1e-10));
  const ts = 16;
  const c1 = 0.0001, c2 = 0.0009;
  let sumSsim = 0, tiles = 0;
  for (let y = 0; y <= height - ts; y += ts) {
    for (let x = 0; x <= width - ts; x += ts) {
      let ma = 0, mb = 0;
      for (let dy = 0; dy < ts; dy++) {
        const row = (y + dy) * width + x;
        for (let dx = 0; dx < ts; dx++) { ma += la[row + dx]; mb += lb[row + dx]; }
      }
      ma /= 256; mb /= 256;
      let va = 0, vb = 0, cov = 0;
      for (let dy = 0; dy < ts; dy++) {
        const row = (y + dy) * width + x;
        for (let dx = 0; dx < ts; dx++) {
          const da = la[row + dx] - ma, db = lb[row + dx] - mb;
          va += da * da; vb += db * db; cov += da * db;
        }
      }
      va /= 256; vb /= 256; cov /= 256;
      sumSsim += ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2));
      tiles++;
    }
  }
  return { ssim: tiles ? sumSsim / tiles : 0, psnr };
}

// Trace ONE curved artistic brushstroke following the structure-tensor tangent field!
function traceCurvedStroke({ sx, sy, rgb, width, height, targetRgb, tangentAngle, brushPx, maxSteps, colorTol, stepLen, isInkEdge = false, edgeMag = null }) {
  const walk = (dir) => {
    const pts = [];
    let x = sx, y = sy;
    let prevDx = Math.cos(tangentAngle[Math.round(sy) * width + Math.round(sx)]) * dir;
    let prevDy = Math.sin(tangentAngle[Math.round(sy) * width + Math.round(sx)]) * dir;
    for (let s = 0; s < maxSteps; s++) {
      const ix = Math.max(0, Math.min(width - 1, Math.round(x)));
      const iy = Math.max(0, Math.min(height - 1, Math.round(y)));
      const idx = iy * width + ix;
      let dx = Math.cos(tangentAngle[idx]);
      let dy = Math.sin(tangentAngle[idx]);
      // Keep orientation continuous (tangent is mod PI)
      if (dx * prevDx + dy * prevDy < 0) { dx = -dx; dy = -dy; }
      // Smooth curvature damping so strokes feel natural & painterly
      dx = 0.65 * dx + 0.35 * prevDx;
      dy = 0.65 * dy + 0.35 * prevDy;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      const nx = x + dx * stepLen;
      const ny = y + dy * stepLen;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) break;
      const nix = Math.round(nx), niy = Math.round(ny);
      const nidx = niy * width + nix;
      if (isInkEdge) {
        if (!edgeMag) break;
        // Sample 3x3 neighborhood max so tracing never falls off a razor-thin 1px contour ridge!
        let localMax = edgeMag[nidx];
        for (let oy = -1; oy <= 1; oy++) {
          const ry = niy + oy;
          if (ry < 0 || ry >= height) continue;
          const row = ry * width;
          for (let ox = -1; ox <= 1; ox++) {
            const rx = nix + ox;
            if (rx >= 0 && rx < width && edgeMag[row + rx] > localMax) localMax = edgeMag[row + rx];
          }
        }
        if (localMax < colorTol) break;
      } else {
        const o = nidx * 3;
        const diff = (Math.abs(targetRgb[o] - rgb[0]) + Math.abs(targetRgb[o + 1] - rgb[1]) + Math.abs(targetRgb[o + 2] - rgb[2])) / 3;
        if (diff > colorTol) break;
      }
      pts.push([nx, ny]);
      x = nx; y = ny; prevDx = dx; prevDy = dy;
    }
    return pts;
  };
  const back = walk(-1).reverse();
  const fwd = walk(+1);
  const full = [...back, [sx, sy], ...fwd];
  if (full.length < 2) {
    // Small curved dab along local angle so tiny highlights still register as crisp brushstrokes!
    const ang = tangentAngle[Math.min(height - 1, Math.max(0, Math.round(sy))) * width + Math.min(width - 1, Math.max(0, Math.round(sx)))];
    const half = Math.max(1.5, brushPx * 0.45);
    return [
      [Math.max(0, Math.min(width - 1, sx - Math.cos(ang) * half)), Math.max(0, Math.min(height - 1, sy - Math.sin(ang) * half))],
      [Math.max(0, Math.min(width - 1, sx + Math.cos(ang) * half)), Math.max(0, Math.min(height - 1, sy + Math.sin(ang) * half))],
    ];
  }
  return full;
}

// Generate curved artistic brushstroke layer strictly grouped by K-Means color cluster!
function generateArtisticLayer({
  targetRgb, simRgb, width, height, labels, palette, orientation,
  brushPx, opacity = 1.0, gridStep, errThresh, colorTol, maxLenSteps, maxStrokes, seedOffset = 0,
}) {
  const rand = mulberry32(9001 + seedOffset);
  const candidates = [];
  const halfStep = Math.max(1, Math.floor(gridStep * 0.5));

  for (let gy = 0; gy < height; gy += gridStep) {
    for (let gx = 0; gx < width; gx += gridStep) {
      // Find peak-error pixel inside cell (or jittered center on initial underpainting)
      let bestX = Math.min(width - 1, gx + Math.floor(rand() * Math.min(gridStep, width - gx)));
      let bestY = Math.min(height - 1, gy + Math.floor(rand() * Math.min(gridStep, height - gy)));
      let bestErr = -1;
      const yEnd = Math.min(height, gy + gridStep);
      const xEnd = Math.min(width, gx + gridStep);
      const subStep = gridStep >= 8 ? 2 : 1;
      for (let yy = gy; yy < yEnd; yy += subStep) {
        const row = yy * width;
        for (let xx = gx; xx < xEnd; xx += subStep) {
          const o = (row + xx) * 3;
          const e = (Math.abs(targetRgb[o] - simRgb[o]) + Math.abs(targetRgb[o + 1] - simRgb[o + 1]) + Math.abs(targetRgb[o + 2] - simRgb[o + 2])) / 3;
          if (e > bestErr) { bestErr = e; bestX = xx; bestY = yy; }
        }
      }
      if (bestErr < errThresh) continue;
      const cid = labels[bestY * width + bestX];
      candidates.push({ err: bestErr, cid, x: bestX, y: bestY });
    }
  }

  // Group strictly by K-Means color cluster BEFORE budget capping so every cluster gets fair coverage
  // and already-covered neighbors never waste budget!
  const byCluster = new Map();
  let totalCandidates = 0;
  for (const c of candidates) {
    let arr = byCluster.get(c.cid);
    if (!arr) { arr = []; byCluster.set(c.cid, arr); }
    arr.push(c);
    totalCandidates++;
  }

  const stepLen = Math.max(1.8, brushPx * 0.65);
  const clusterLayers = [];
  // Iterate dark-to-light (palette is already sorted by luma!)
  for (let cid = 0; cid < palette.length; cid++) {
    const ptsList = byCluster.get(cid);
    if (!ptsList || !ptsList.length) continue;
    // Per-cluster proportional quota (guarantees vivid small facial/accent clusters aren't starved by huge backgrounds!)
    const clusterQuota = totalCandidates > maxStrokes
      ? Math.max(2, Math.round((ptsList.length / totalCandidates) * maxStrokes))
      : ptsList.length;
    if (ptsList.length > clusterQuota * 2) {
      ptsList.sort((a, b) => b.err - a.err);
      ptsList.length = clusterQuota * 2;
    }
    // Spatial serpentine sort within each color cluster for smooth eye-pleasing live painting motion!
    const band = Math.max(16, brushPx * 2);
    ptsList.sort((a, b) => {
      const ba = Math.floor(a.y / band), bb = Math.floor(b.y / band);
      if (ba !== bb) return ba - bb;
      return ba % 2 === 0 ? a.x - b.x : b.x - a.x;
    });
    const colRgb = palette[cid].rgb;
    const strokes = [];
    for (const c of ptsList) {
      if (strokes.length >= clusterQuota) break;
      // Re-check simulated error after prior strokes painted nearby AND verify this color actually improves the pixel!
      const o = (c.y * width + c.x) * 3;
      const curErr = (Math.abs(targetRgb[o] - simRgb[o]) + Math.abs(targetRgb[o + 1] - simRgb[o + 1]) + Math.abs(targetRgb[o + 2] - simRgb[o + 2])) / 3;
      if (errThresh > 0 && curErr < errThresh * 0.72) continue;
      const newErr = (Math.abs(targetRgb[o] - colRgb[0]) + Math.abs(targetRgb[o + 1] - colRgb[1]) + Math.abs(targetRgb[o + 2] - colRgb[2])) / 3;
      if (errThresh > 0 && newErr >= curErr * 0.94) continue;

      const pts = traceCurvedStroke({
        sx: c.x, sy: c.y, rgb: colRgb, width, height, targetRgb,
        tangentAngle: orientation.tangentAngle, brushPx, maxSteps: maxLenSteps,
        colorTol, stepLen,
      });
      // Attach tapered artistic brush pressure (0.55 -> 1.0 -> 0.55)
      const withPressure = pts.map(([px, py], idx) => {
        const u = pts.length > 1 ? idx / (pts.length - 1) : 0.5;
        const pr = Number((0.55 + 0.45 * Math.sin(u * Math.PI)).toFixed(2));
        return [px, py, pr];
      });
      strokes.push(withPressure);
      simPaintStroke(simRgb, width, height, pts, colRgb, brushPx, opacity);
    }
    if (strokes.length) {
      clusterLayers.push({ color_index: cid, rgb: colRgb, hex: palette[cid].hex, brush_px: brushPx, opacity, strokes });
    }
  }
  return clusterLayers;
}

// Generate crisp dark contour ink accent strokes along strong Sobel edges (for watercolor & illustration styles!)
function generateInkEdgeLayer({ targetRgb, simRgb, width, height, orientation, brushPx = 2, opacity = 1.0, edgeThresh = 38, maxStrokes = 450 }) {
  const visited = new Uint8Array(width * height);
  // Adaptive percentile edge floor: ensures busy textured photos only ink true structural contours (top ~6% edges),
  // while crisp graphic borders still pass immediately!
  const mags = [];
  const stride = Math.max(1, Math.floor((width * height) / 8000));
  for (let i = 0; i < orientation.mag.length; i += stride) {
    if (orientation.mag[i] >= edgeThresh) mags.push(orientation.mag[i]);
  }
  let effThresh = edgeThresh;
  if (mags.length > 200) {
    mags.sort((a, b) => a - b);
    const p75 = mags[Math.floor(mags.length * 0.72)];
    effThresh = Math.max(edgeThresh, Math.min(115, p75));
  }

  const seeds = [];
  const step = Math.max(4, brushPx * 3);
  // Scan peak edge pixel inside each step x step cell so razor-thin 1px borders are NEVER skipped!
  for (let gy = 1; gy < height - 1; gy += step) {
    const yEnd = Math.min(height - 1, gy + step);
    for (let gx = 1; gx < width - 1; gx += step) {
      const xEnd = Math.min(width - 1, gx + step);
      let bestM = 0, bestX = gx, bestY = gy;
      for (let yy = gy; yy < yEnd; yy++) {
        const row = yy * width;
        for (let xx = gx; xx < xEnd; xx++) {
          const m = orientation.mag[row + xx];
          if (m > bestM) { bestM = m; bestX = xx; bestY = yy; }
        }
      }
      if (bestM >= effThresh) seeds.push({ m: bestM, x: bestX, y: bestY });
    }
  }
  seeds.sort((a, b) => b.m - a.m);
  const inkRgb = [34, 28, 36];
  const strokes = [];
  for (const s of seeds) {
    if (strokes.length >= maxStrokes) break;
    if (visited[s.y * width + s.x]) continue;
    const pts = traceCurvedStroke({
      sx: s.x, sy: s.y, rgb: inkRgb, width, height, targetRgb,
      tangentAngle: orientation.tangentAngle, brushPx, maxSteps: 5,
      colorTol: effThresh * 0.65, stepLen: Math.max(2.2, brushPx * 1.4),
      isInkEdge: true, edgeMag: orientation.mag,
    });
    if (pts.length < 2) continue;
    for (const [px, py] of pts) {
      const ix = Math.max(0, Math.min(width - 1, Math.round(px)));
      const iy = Math.max(0, Math.min(height - 1, Math.round(py)));
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          const xx = ix + dx, yy = iy + dy;
          if (xx >= 0 && xx < width && yy >= 0 && yy < height) visited[yy * width + xx] = 1;
        }
      }
    }
    const withP = pts.map(([px, py], i) => [px, py, Number((0.45 + 0.55 * Math.sin((i / (pts.length - 1)) * Math.PI)).toFixed(2))]);
    strokes.push(withP);
    simPaintStroke(simRgb, width, height, pts, inkRgb, brushPx, opacity);
  }
  return strokes.length ? [{ color_index: -1, rgb: inkRgb, hex: "#221C24", brush_px: brushPx, opacity, ink_outline: true, strokes }] : [];
}

// Generate 1px precision finish pass (used only by "photoreal" style on top of curved oil underpainting)
function generatePhotorealDetailPass({ targetRgb, simRgb, width, height, labels, palette, errThresh = 7.5, colorTol = 9.0, maxStrokes = 32_000 }) {
  const runs = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      const o = (row + x) * 3;
      const e = (Math.abs(targetRgb[o] - simRgb[o]) + Math.abs(targetRgb[o + 1] - simRgb[o + 1]) + Math.abs(targetRgb[o + 2] - simRgb[o + 2])) / 3;
      if (e < errThresh) { x++; continue; }
      const cid = labels[row + x];
      const [pr, pg, pb] = palette[cid].rgb;
      const x0 = x;
      let esum = e;
      x++;
      while (x < width) {
        const o2 = (row + x) * 3;
        const cd = (Math.abs(targetRgb[o2] - pr) + Math.abs(targetRgb[o2 + 1] - pg) + Math.abs(targetRgb[o2 + 2] - pb)) / 3;
        if (cd > colorTol) break;
        esum += (Math.abs(targetRgb[o2] - simRgb[o2]) + Math.abs(targetRgb[o2 + 1] - simRgb[o2 + 1]) + Math.abs(targetRgb[o2 + 2] - simRgb[o2 + 2])) / 3;
        x++;
      }
      runs.push({ esum, cid, x0, x1: x - 1, y });
    }
  }
  if (runs.length > maxStrokes) {
    runs.sort((a, b) => b.esum - a.esum);
    runs.length = maxStrokes;
  }
  const byCluster = new Map();
  for (const r of runs) {
    let arr = byCluster.get(r.cid);
    if (!arr) { arr = []; byCluster.set(r.cid, arr); }
    arr.push(r);
  }
  const layers = [];
  for (let cid = 0; cid < palette.length; cid++) {
    const arr = byCluster.get(cid);
    if (!arr?.length) continue;
    arr.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x0 - b.x0));
    const colRgb = palette[cid].rgb;
    const strokes = arr.map((r) => [[r.x0 + 0.5, r.y + 0.5, 1.0], [r.x1 + 0.5, r.y + 0.5, 1.0]]);
    for (const r of arr) {
      const row = r.y * width;
      for (let xx = r.x0; xx <= r.x1; xx++) {
        const o = (row + xx) * 3;
        simRgb[o] = colRgb[0]; simRgb[o + 1] = colRgb[1]; simRgb[o + 2] = colRgb[2];
      }
    }
    layers.push({ color_index: cid, rgb: colRgb, hex: palette[cid].hex, brush_px: 1, opacity: 1.0, strokes });
  }
  return layers;
}

export const ARTISTIC_STYLES = ["oil", "watercolor", "illustration", "photoreal"];

// Top-level Decomposer: turns raw RGB image buffer into ordered color-layer brushstrokes in canvas window-local coordinates!
export function compileColorPainting(rgb, width, height, {
  style = "oil",
  colors = 28,
  box = { x: 0, y: 88, w: width, h: height },
  maxStrokes = 26_000,
  saturationBoost = 1.6,
  seed = 1337,
} = {}) {
  const t0 = Date.now();
  const mode = ARTISTIC_STYLES.includes(String(style || "").toLowerCase()) ? String(style).toLowerCase() : "oil";
  const K = Math.max(4, Math.min(96, Number(colors) || (mode === "illustration" ? 18 : mode === "photoreal" ? 64 : 32)));

  const { palette, labels } = kmeansPaletteLab(rgb, width, height, K, { saturationBoost, seed });
  const orientation = computeOrientationField(rgb, width, height);
  const simRgb = new Uint8Array(width * height * 3);
  simRgb.fill(248); // warm off-white canvas paper

  const scaleX = box.w / width;
  const scaleY = box.h / height;
  const allLayers = [];
  const cap = Math.max(400, Math.min(120_000, Number(maxStrokes) || 26_000));
  const minDim = Math.min(width, height);
  const scaleBrush = (px) => (minDim < 280 ? Math.max(1, Math.round(px * (minDim / 360))) : px);

  const runPasses = (passes) => {
    let used = 0;
    for (let idx = 0; idx < passes.length; idx++) {
      const p = passes[idx];
      const remaining = Math.max(120, cap - used);
      const budget = idx === passes.length - 1 ? remaining : Math.min(remaining, Math.max(120, Math.round(cap * p.share)));
      const bpx = scaleBrush(p.brushPx);
      // Translucent washes (opacity < 0.85) need tighter wet-on-wet overlap (~0.52x) so pigment blends cleanly without white paper gaps!
      const stepFactor = p.opacity < 0.85 ? 0.52 : 0.72;
      const gStep = Math.max(1, Math.min(p.gridStep, Math.max(1, Math.round(bpx * stepFactor))));
      const layers = generateArtisticLayer({
        targetRgb: rgb, simRgb, width, height, labels, palette, orientation,
        brushPx: bpx, opacity: p.opacity, gridStep: gStep, errThresh: p.errThresh,
        colorTol: p.colorTol, maxLenSteps: p.maxLenSteps, maxStrokes: budget, seedOffset: idx * 71 + 13,
      });
      for (const l of layers) used += l.strokes.length;
      allLayers.push(...layers);
    }
  };

  if (mode === "oil") {
    // Authentic coarse-to-fine curved oil painting: 100% canvas underpainting -> impasto mid-forms -> crisp curved facial detail!
    runPasses([
      { brushPx: 32, opacity: 1.0, gridStep: 20, errThresh: 0.0,  colorTol: 44, maxLenSteps: 4, share: 0.06 },
      { brushPx: 16, opacity: 1.0, gridStep: 11, errThresh: 8.5,  colorTol: 32, maxLenSteps: 4, share: 0.12 },
      { brushPx: 8,  opacity: 1.0, gridStep: 6,  errThresh: 7.5,  colorTol: 23, maxLenSteps: 4, share: 0.20 },
      { brushPx: 4,  opacity: 1.0, gridStep: 3,  errThresh: 6.0,  colorTol: 16, maxLenSteps: 4, share: 0.27 },
      { brushPx: 2,  opacity: 1.0, gridStep: 2,  errThresh: 4.5,  colorTol: 12, maxLenSteps: 3, share: 0.35 },
    ]);
  } else if (mode === "watercolor") {
    // Translucent wet-on-wet watercolor washes (40% -> 70%) + fine pigment glaze + delicate contour ink pen!
    runPasses([
      { brushPx: 32, opacity: 0.40, gridStep: 15, errThresh: 0.0,  colorTol: 52, maxLenSteps: 4, share: 0.10 },
      { brushPx: 16, opacity: 0.40, gridStep: 9,  errThresh: 9.0,  colorTol: 38, maxLenSteps: 4, share: 0.16 },
      { brushPx: 8,  opacity: 0.70, gridStep: 5,  errThresh: 7.5,  colorTol: 26, maxLenSteps: 4, share: 0.24 },
      { brushPx: 4,  opacity: 0.70, gridStep: 3,  errThresh: 6.0,  colorTol: 16, maxLenSteps: 4, share: 0.26 },
      { brushPx: 2,  opacity: 0.70, gridStep: 2,  errThresh: 4.8,  colorTol: 12, maxLenSteps: 3, share: 0.22 },
    ]);
    allLayers.push(...generateInkEdgeLayer({ targetRgb: rgb, simRgb, width, height, orientation, brushPx: scaleBrush(1), opacity: 0.70, edgeThresh: 42, maxStrokes: Math.min(420, Math.round(cap * 0.025)) }));
  } else if (mode === "illustration") {
    // Bold cel-shaded flat poster layers (100% coverage) + crisp structural comic ink linework!
    runPasses([
      { brushPx: 32, opacity: 1.0, gridStep: 20, errThresh: 0.0,  colorTol: 44, maxLenSteps: 4, share: 0.07 },
      { brushPx: 16, opacity: 1.0, gridStep: 11, errThresh: 8.0,  colorTol: 32, maxLenSteps: 4, share: 0.14 },
      { brushPx: 8,  opacity: 1.0, gridStep: 6,  errThresh: 7.0,  colorTol: 22, maxLenSteps: 4, share: 0.23 },
      { brushPx: 4,  opacity: 1.0, gridStep: 3,  errThresh: 5.5,  colorTol: 15, maxLenSteps: 4, share: 0.28 },
      { brushPx: 2,  opacity: 1.0, gridStep: 2,  errThresh: 4.5,  colorTol: 11, maxLenSteps: 3, share: 0.24 },
    ]);
    allLayers.push(...generateInkEdgeLayer({ targetRgb: rgb, simRgb, width, height, orientation, brushPx: scaleBrush(2), opacity: 1.0, edgeThresh: 38, maxStrokes: Math.min(620, Math.round(cap * 0.04)) }));
  } else {
    // "photoreal": curved directional underpainting (32->16->8->4px) + 1px precision finish!
    runPasses([
      { brushPx: 32, opacity: 1.0, gridStep: 14, errThresh: 0.0,  colorTol: 46, maxLenSteps: 5, share: 0.04 },
      { brushPx: 16, opacity: 1.0, gridStep: 8,  errThresh: 11.0, colorTol: 34, maxLenSteps: 5, share: 0.08 },
      { brushPx: 8,  opacity: 1.0, gridStep: 4,  errThresh: 9.0,  colorTol: 24, maxLenSteps: 5, share: 0.14 },
      { brushPx: 4,  opacity: 1.0, gridStep: 3,  errThresh: 7.5,  colorTol: 18, maxLenSteps: 4, share: 0.18 },
    ]);
    allLayers.push(...generatePhotorealDetailPass({
      targetRgb: rgb, simRgb, width, height, labels, palette,
      errThresh: 6.5, colorTol: 9.0, maxStrokes: Math.max(1000, Math.round(cap * 0.56)),
    }));
  }

  // Transform all stroke coordinates cleanly into target canvas window-local space!
  let totalStrokes = 0;
  let totalPoints = 0;
  const mappedLayers = allLayers.map((layer) => {
    const strokes = layer.strokes.map((st) => {
      totalStrokes++;
      totalPoints += st.length;
      return st.map(([px, py, pr]) => [
        Math.round((box.x + px * scaleX) * 10) / 10,
        Math.round((box.y + py * scaleY) * 10) / 10,
        pr,
      ]);
    });
    return { ...layer, strokes };
  });

  const metrics = computeRgbSsim(rgb, simRgb, width, height);
  return {
    style: mode,
    palette,
    layers: mappedLayers,
    stats: {
      style: mode,
      palette_colors: palette.length,
      layer_batches: mappedLayers.length,
      total_strokes: totalStrokes,
      total_points: totalPoints,
      predicted_ssim: Number(metrics.ssim.toFixed(4)),
      predicted_psnr_db: Number(metrics.psnr.toFixed(2)),
      compile_ms: Date.now() - t0,
    },
  };
}
