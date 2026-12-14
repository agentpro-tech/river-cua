// Programmatic library entry point for RIVER CUA.
// For standalone CLI / MCP usage across Claude, Codex, Cursor, Windsurf, Gemini CLI, and Antigravity,
// invoke `river-cua mcp` (bin/river-cua.js) directly.
//
//   import { configure, loadCua } from "river-cua";
//   configure({ agentDir, templateDir, slots, approval, axBin, coreV2Bin, winCoreBin });
//   const cua = await loadCua();
export { configure, fill, approvalFor, TIERS } from "./lib/context.js";

export async function loadCua() {
  const ui = await import("./lib/ui-driver.js");
  const coreV2 = await import("./lib/core-v2.js");
  const mac = await import("./lib/mac.js");
  const policy = await import("./lib/policy.js");
  const effects = await import("./lib/effects.js");
  const fastPlanner = await import("./lib/fast-planner.js");
  const skillCache = await import("./lib/skill-cache.js");
  const draw = await import("./lib/spatial-draw.js");
  const colorPainter = await import("./lib/color-painter.js");
  const colorPicker = await import("./lib/color-picker.js");
  const winCua = await import("./lib/windows-cua.js");
  return {
    observe: ui.uiInspect, look: ui.uiLook, click: ui.uiClick, type: ui.uiType, key: ui.uiKey, menu: ui.uiMenu, scroll: ui.uiScroll, drag: ui.uiDrag,
    zoom: ui.uiZoom, fileDialog: ui.uiFileDialog, deepLink: ui.uiDeepLink, androidDevices: ui.uiAndroidDevices,
    winTargets: ui.uiWinTargets, winLaunch: ui.uiWinLaunch, winControl: ui.uiWinControl,
    isWindowsTarget: winCua.isWindowsTarget, parseWindowsTarget: winCua.parseWindowsTarget,
    vdisplay: ui.uiVDisplay, steps: ui.uiSteps,
    draw: draw.uiDraw, compileColorPainting: colorPainter.compileColorPainting, kmeansPaletteLab: colorPainter.kmeansPaletteLab, ARTISTIC_STYLES: colorPainter.ARTISTIC_STYLES,
    discoverColorPicker: colorPicker.discoverColorPicker, compilePaintingToOps: colorPicker.compilePaintingToOps,
    batch: ui.uiBatch, interleave: ui.uiInterleave, autoPace: ui.uiAutoPace, verifyRoi: ui.uiVerifyRoi, reflex: ui.uiReflex, record: ui.uiRecord,
    imageDecodeRgb: coreV2.v2ImageDecodeRgb, windowSampleRgb: coreV2.v2WindowSampleRgb,
    createFastPlanner: fastPlanner.createFastPlanner, skillCache,
    coreV2Status: coreV2.coreV2Status, mountCoreV2: coreV2.mountCoreV2,
    setEffectGate: ui.setEffectGate,   // Register a custom consequence approval gate for embedded hosts
    classify: effects.classify, effectsData: effects.effectsData, mustApprove: effects.mustApprove,
    macData: mac.macData, policyData: policy.policyData, checkCall: policy.checkCall,
  };
}
