// RIVER CUA 4.0 (P0) — Deterministic Hybrid Capability Router
// Inspects target app + window AX surface + goal intent in <20ms and picks the optimal execution lane
// in CODE (never relying solely on soft LLM prompt instructions):
//   - "canvas_spatial" : Drawing / sketching / canvas apps (Freeform, Krita, Figma, Excalidraw, Preview) -> ui_draw (P2)
//   - "stream_scroll"  : Continuous infinite-scroll + deduplicated extraction + batch CRUD -> ui_stream (P1)
//   - "swarm_parallel" : Multi-window parallel jobs (docs, chats, canvases, feeds) -> ui_swarm (P1)
//   - "ax_ui"          : Interactive AX UI (native, Electron, WebKit, Chromium) -> System 1 -> System 1.5 (cua_do)

const CANVAS_APPS_RE = /(?<![\p{L}\p{N}_])(freeform|krita|procreate|photoshop|illustrator|sketch|figma|blender|pixelmator|affinity|excalidraw|tldraw|paint|whiteboard|canvas|draw)(?![\p{L}\p{N}_])/iu;
const DRAW_INTENT_RE = /(?<![\p{L}\p{N}_])(vẽ|ve\s+hinh|phác\s*thảo|sketch|draw|paint|doodle|stroke|canvas|polyline|nét\s*bút|bức\s*tranh)(?![\p{L}\p{N}_])/iu;
const STREAM_INTENT_RE = /(?<![\p{L}\p{N}_])(cuộn\s*(liên\s*tục|cả|hết|feed|xem)|scroll\s*(continuously|feed|all|and\s*collect|and\s*extract)|xu\s*hướng|trend|crawl|scrape|thu\s*thập|gom\s*comment|đọc\s*(hết|nhiều|toàn\s*bộ)\s*comment|crud\s*liên\s*tục)(?![\p{L}\p{N}_])/iu;
const SWARM_INTENT_RE = /(?<![\p{L}\p{N}_])(\d+\s*(cửa\s*sổ|tab|màn\s*hình|windows?|tabs?|rooms?|docs?)|cùng\s*lúc|đồng\s*thời|song\s*song|parallel|simultaneous|swarm)(?![\p{L}\p{N}_])/iu;

const INTERACTIVE_ROLES = new Set([
  "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox",
  "AXCheckBox", "AXRadioButton", "AXLink", "AXMenuItem", "AXPopUpButton", "AXRow", "AXCell",
]);

export function classifySurface({ app = "", title = "", goal = "", observe = null, jobs = null } = {}) {
  const g = String(goal || "").trim();
  const a = String(app || "").trim();

  // 1. Explicit multi-job / multi-window swarm
  if (Array.isArray(jobs) && jobs.length > 1) {
    return { lane: "swarm_parallel", confidence: 1.0, reason: `${jobs.length} explicit parallel jobs provided` };
  }
  if (SWARM_INTENT_RE.test(g) && /(?<![\p{L}\p{N}_])([2-9]|[1-9]\d+)\s*(cửa\s*sổ|tab|màn\s*hình|windows?|tabs?|docs?|rooms?)(?![\p{L}\p{N}_])/iu.test(g)) {
    return { lane: "swarm_parallel", confidence: 0.9, reason: "goal specifies multiple concurrent windows/tabs" };
  }

  // 2. Spatial / Drawing intent on canvas app
  const isCanvasApp = CANVAS_APPS_RE.test(a) || CANVAS_APPS_RE.test(title);
  const isDrawGoal = DRAW_INTENT_RE.test(g);
  if (isDrawGoal && (isCanvasApp || !observe)) {
    return { lane: "canvas_spatial", confidence: 0.95, reason: `drawing intent on ${a || "canvas surface"}` };
  }

  // 3. Continuous Scroll-Extract-CRUD stream intent
  if (STREAM_INTENT_RE.test(g)) {
    return { lane: "stream_scroll", confidence: 0.92, reason: "continuous scroll / feed extraction / bulk CRUD intent" };
  }

  // 4. Empirical AX surface probe (catches blind canvas apps even if app name is unfamiliar)
  if (observe && Array.isArray(observe.elements)) {
    const els = observe.elements;
    const interactive = els.filter((e) => INTERACTIVE_ROLES.has(e.role)).length;
    const hasWebArea = els.some((e) => e.role === "AXWebArea");
    const hasTextInputs = els.some((e) => /^(AXTextField|AXTextArea|AXSearchField)$/.test(e.role || ""));
    if (isDrawGoal && interactive < 25) {
      return { lane: "canvas_spatial", confidence: 0.9, reason: `drawing goal with sparse AX tree (${interactive} interactive controls)` };
    }
    if (isCanvasApp && !hasTextInputs && interactive < 18 && !/(?<![\p{L}\p{N}_])(export|save|rename|new\s+board|tạo\s+bảng|đổi\s+tên|lưu)(?![\p{L}\p{N}_])/iu.test(g)) {
      return { lane: "canvas_spatial", confidence: 0.85, reason: `canvas app "${a}" with sparse AX tree (${interactive} controls)` };
    }
    if (els.length <= 6 && !hasWebArea) {
      return { lane: "vision_fallback", confidence: 0.8, reason: `opaque window (${els.length} AX nodes total) — needs vision + SkyLight` };
    }
  }

  return { lane: "ax_ui", confidence: 0.9, reason: "standard interactive AX/Web/Electron UI -> System 1 / System 1.5" };
}
