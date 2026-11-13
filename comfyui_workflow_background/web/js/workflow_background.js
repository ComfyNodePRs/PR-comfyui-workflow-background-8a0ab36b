/**
 * ComfyUI Workflow Background - frontend extension.
 *
 * Per-workflow canvas background images. Stores only the image file
 * reference (never pixel data) in the workflow `extra` block under
 * `extra.canvasBackgroundImage`, so workflows stay small. Each upload
 * gets a unique file in `input/backgrounds`, deleted when replaced
 * or cleared.
 *
 * Rendering: chains onto `canvas.onRenderBackground`. When a workflow
 * background is set we paint it and return true (handled); otherwise we
 * return false so the core background pipeline is untouched.
 *
 * Works on both the legacy LiteGraph canvas (1.x) and Vue canvas (2.x)
 * frontends - only public extension APIs are used:
 * `app.registerExtension`, `getCanvasMenuItems`, `commands`, `settings`.
 */

import { app } from "../../../scripts/app.js";
import { api } from "../../../scripts/api.js";
import { $el, ComfyDialog } from "../../../scripts/ui.js";
import {
  FIT_MODES,
  POSITIONS,
  UPLOAD_SUBFOLDER,
  clampInt,
  normalizeConfig,
  positionFractions,
  screenPixelSize,
  uniqueUploadName,
} from "./wb_utils.js";

// Load the extension stylesheet. ComfyUI serves extension files statically,
// so resolving against this module's URL works regardless of install folder.
const cssLink = document.createElement("link");
cssLink.rel = "stylesheet";
cssLink.type = "text/css";
cssLink.href = new URL("../css/workflow_background.css?v=11", import.meta.url).href;
document.head.appendChild(cssLink);

const EXT_NAME = "ComfyUI.WorkflowBackground";
const EXTRA_KEY = "canvasBackgroundImage";
const DIALOG_MARGIN = 8;

// Kept outside the dialog instance so reopening the picker restores the
// position the user dragged it to.
const dialogOffset = { x: 0, y: 0 };

const POSITION_FRIENDLY = {
  "top-left": "Top-left",
  top: "Top",
  "top-right": "Top-right",
  left: "Left",
  center: "Center",
  right: "Right",
  "bottom-left": "Bottom-left",
  bottom: "Bottom",
  "bottom-right": "Bottom-right",
};

/** Read the stored background config from the active graph, if any. */
function getStoredConfig() {
  try {
    const extra = app.graph?.extra;
    const cfg = extra?.[EXTRA_KEY];
    if (cfg && typeof cfg === "object" && typeof cfg.filename === "string" && cfg.filename) {
      return normalizeConfig(cfg);
    }
  } catch (e) {
    console.warn(`[${EXT_NAME}] Failed to read background config:`, e);
  }
  return null;
}

/** Build a /view URL for an uploaded image. */
function buildViewUrl(cfg) {
  const params = new URLSearchParams({
    filename: cfg.filename,
    type: cfg.type,
  });
  if (cfg.subfolder) params.set("subfolder", cfg.subfolder);
  return `${api.apiURL("/view")}?${params.toString()}`;
}

/** Re-encode any image the browser can decode as PNG (clipboard format). */
async function toPngBlob(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return await new Promise((resolve, reject) => {
    canvas.toBlob((png) => {
      if (png) resolve(png);
      else reject(new Error("Canvas toBlob failed"));
    }, "image/png");
  });
}

/** Put the background image itself on the clipboard as PNG. */
async function copyBackgroundImage(cfg) {
  if (!cfg?.filename) return false;
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    toast("This browser cannot copy images to the clipboard.", "warn");
    return false;
  }
  const resp = await fetch(buildViewUrl(cfg), { cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const blob = await resp.blob();
  const png = blob.type === "image/png" ? blob : await toPngBlob(blob);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  return true;
}

/** Background currently in effect: stored in the workflow, or live. */
function getActiveConfig() {
  const stored = getStoredConfig();
  if (stored?.filename) return stored;
  return renderer?.config?.filename ? renderer.config : null;
}

/** Persist config into graph.extra and mark the graph dirty so Ctrl+S saves it. */
function saveConfig(cfg) {
  const graph = app.graph;
  if (!graph) return;
  graph.extra = graph.extra || {};
  if (cfg) {
    graph.extra[EXTRA_KEY] = { ...cfg };
  } else {
    delete graph.extra[EXTRA_KEY];
  }
  // Tell both the legacy and the new frontend that the workflow changed,
  // so the save button / autosave picks it up.
  try {
    graph.change?.();
  } catch {}
  try {
    graph.setDirtyCanvas?.(true, true);
  } catch {}
  try {
    app.extensionManager?.workflow?.activeWorkflow?.changeTracker?.checkState?.();
  } catch {}
  try {
    app.workflowManager?.activeWorkflow?.changeTracker?.checkState?.();
  } catch {}
}

/** Read an extension setting with fallbacks across frontend versions. */
function getSetting(id, fallback) {
  try {
    const v = app.extensionManager?.setting?.get?.(id);
    if (v !== undefined && v !== null) return v;
  } catch {}
  try {
    const v = app.ui?.settings?.getSettingValue?.(id);
    if (v !== undefined && v !== null) return v;
  } catch {}
  return fallback;
}

function toast(msg, type = "info") {
  try {
    app.extensionManager?.toast?.add?.({
      severity: type === "error" ? "error" : type === "warn" ? "warn" : "info",
      summary: "Workflow Background",
      detail: String(msg),
      life: 3500,
    });
  } catch {}
  if (type === "error") console.error(`[${EXT_NAME}]`, msg);
  else console.log(`[${EXT_NAME}]`, msg);
}
// ---------------------------------------------------------------------------
// Background renderer: draws the image onto the canvas background.
// ---------------------------------------------------------------------------

const renderer = {
  img: null,
  url: "",
  config: null,
  retryTimer: null,
  retryCount: 0,

  /** Retry a failed image load with growing delay (self-heal). */
  scheduleRetry() {
    if (this.retryTimer || !this.url) return;
    // Backoff: 2s, 4s, 8s, ... capped at 30s. The timer always fires on the
    // CURRENT url, so a config change simply supersedes the retry.
    const delay = Math.min(2000 * 2 ** this.retryCount, 30000);
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      // Only retry if there is still a config that failed to paint
      // (img === null means the last load attempt failed).
      if (this.config && this.url && !this.img) {
        this.setConfig(this.config);
        this.retryCount = 0; // setConfig reloaded; restart backoff
      }
    }, delay);
  },

  setConfig(cfg) {
    this.config = cfg ? { ...cfg } : null;
    const url = cfg ? buildViewUrl(cfg) : "";
    // Same URL AND already loaded: nothing to do. If the URL matches but the
    // image is missing (a previous load failed), fall through and reload -
    // this is how the retry timer re-triggers the load.
    if (url === this.url && this.img) {
      try {
        app.canvas?.setDirty?.(true, true);
      } catch {}
      return;
    }
    this.url = url;
    this.img = null;
    this.retryCount = 0;
    if (url) {
      const img = new Image();
      img.onload = () => {
        if (this.url === url) {
          this.img = img;
          this.retryCount = 0; // success: restart the backoff ladder
          try {
            app.canvas?.setDirty?.(true, true);
          } catch {}
        }
      };
      img.onerror = () => {
        if (this.url === url) {
          console.warn(`[${EXT_NAME}] Could not load background image:`, url);
          this.img = null;
          // Self-heal: a one-off load failure (busy server, transient network
          // error) used to blank the background forever, because nothing
          // retried unless the filename changed. Retry with backoff instead.
          this.scheduleRetry();
        }
      };
      img.src = url;
    }
    try {
      app.canvas?.setDirty?.(true, true);
    } catch {}
  },

  /** Paint callback chained onto canvas.onRenderBackground. */
  paint(cvs, ctx) {
    const cfg = this.config;
    if (!cfg || !this.img?.naturalWidth) return false;

    const dpr = window.devicePixelRatio || 1;
    const cw = cvs.width / dpr;
    const ch = cvs.height / dpr;
    const imgW = this.img.naturalWidth;
    const imgH = this.img.naturalHeight;

    // Destination rect in CSS pixels (screen space - fixed, not zooming).
    // Aspect ratio is always preserved: dw/dh are scaled uniformly.
    let dw, dh;
    if (cfg.fit === "contain") {
      const k = Math.min(cw / imgW, ch / imgH);
      dw = imgW * k;
      dh = imgH * k;
    } else {
      // cover
      const k = Math.max(cw / imgW, ch / imgH);
      dw = imgW * k;
      dh = imgH * k;
    }
    // Position: 3x3 grid alignment (see positionFractions in wb_utils.js).
    const { hx, hy } = positionFractions(cfg.position);
    const dx = (cw - dw) * hx;
    const dy = (ch - dh) * hy;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = cfg.opacity / 100;
    if (cfg.fit === "cover") {
      // Clip to the visible canvas so cover overflow does not spill.
      ctx.beginPath();
      ctx.rect(0, 0, cw, ch);
      ctx.clip();
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(this.img, dx, dy, dw, dh);
    ctx.restore();
    return true;
  },
};

/** Re-read config from the graph and update the renderer + CSS override. */
function refreshFromGraph() {
  const cfg = getStoredConfig();
  renderer.setConfig(cfg);
  updateGlobalOverride(!!cfg);
}

/**
 * When a workflow background is active AND a core global background image
 * is set (rendered via the `--bg-img` CSS variable), suppress the global
 * one so the two images do not stack on top of each other.
 * The workflow background wins. If no global image is set, this is a no-op.
 */
function updateGlobalOverride(active) {
  try {
    const root = document.documentElement;
    if (!active) {
      root.classList.remove("wb-workflow-bg-active");
      return;
    }
    // Only suppress when there is actually a global image to suppress.
    const bgImg = getComputedStyle(root).getPropertyValue("--bg-img").trim();
    if (bgImg && bgImg !== "none") {
      root.classList.add("wb-workflow-bg-active");
    } else {
      root.classList.remove("wb-workflow-bg-active");
    }
  } catch {}
}

/** Hook the background paint chain once the canvas exists. */
function hookRenderChain() {
  const canvas = app.canvas;
  if (!canvas || canvas.__wbHooked) return false;
  canvas.__wbHooked = true;

  const prev = canvas.onRenderBackground;
  canvas.onRenderBackground = function (cvs, ctx) {
    if (renderer.paint(cvs, ctx)) return true;
    if (typeof prev === "function") {
      return prev.call(this, cvs, ctx);
    }
    return false;
  };
  return true;
}

/**
 * Watch for graph swaps (workflow open / switch) and re-apply background.
 *
 * Event-driven first: hooks on `app.loadGraphData` (every workflow load)
 * and `graph.configure` refresh immediately. A slow safety-net poll
 * (2s) catches swaps that bypass the hooks, and also re-checks the
 * `--bg-img` variable in case the user sets a global background after
 * the workflow one (otherwise the two images would stack).
 */
function watchGraphChanges() {
  let lastGraph = null;
  let lastExtraJson = "";
  let lastBgImg = null;

  const check = () => {
    const g = app.graph;
    if (!g) return;
    hookRenderChain();
    let json = "";
    try {
      json = JSON.stringify(g.extra?.[EXTRA_KEY] ?? null);
    } catch {
      json = "";
    }
    if (g !== lastGraph || json !== lastExtraJson) {
      lastGraph = g;
      lastExtraJson = json;
      refreshFromGraph();
    }
    try {
      const cur = getComputedStyle(document.documentElement).getPropertyValue("--bg-img").trim();
      if (cur !== lastBgImg) {
        lastBgImg = cur;
        updateGlobalOverride(!!renderer.config);
      }
    } catch {}
  };

  // Refresh right after a workflow is loaded through the app.
  try {
    if (typeof app.loadGraphData === "function" && !app.__wbLoadHooked) {
      app.__wbLoadHooked = true;
      const origLoad = app.loadGraphData.bind(app);
      app.loadGraphData = async (...args) => {
        const r = await origLoad(...args);
        try {
          setTimeout(check, 50);
        } catch {}
        return r;
      };
    }
  } catch {}

  // Also refresh right after a graph is (re)configured, e.g. on load.
  try {
    const graphProto = app.graph?.constructor?.prototype;
    if (graphProto && !graphProto.__wbConfigureHooked) {
      graphProto.__wbConfigureHooked = true;
      const origConfigure = graphProto.configure;
      if (typeof origConfigure === "function") {
        graphProto.configure = function (...args) {
          const r = origConfigure.apply(this, args);
          try {
            setTimeout(check, 50);
          } catch {}
          return r;
        };
      }
    }
  } catch {}

  check();
  setInterval(check, 2000);
}

// ---------------------------------------------------------------------------
// Upload helpers
// ---------------------------------------------------------------------------

const ACCEPTED_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"];
const ACCEPT_ATTR = "image/png,image/jpeg,image/webp,image/gif,image/bmp";

function isAcceptedImage(file) {
  if (!file) return false;
  if (file.type && ACCEPTED_MIME.includes(file.type)) return true;
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || "");
}

/** Upload a File to input/backgrounds, return { filename, subfolder, type }. */
async function uploadImage(file) {
  const formData = new FormData();
  formData.append("image", file, uniqueUploadName(file.name));
  // No "overwrite" flag: every upload gets a unique name, so there is
  // nothing to overwrite. Omitting it also keeps the server-side
  // duplicate-name numbering as a safety net.
  formData.append("type", "input");
  formData.append("subfolder", UPLOAD_SUBFOLDER);

  const resp = await api.fetchApi("/upload/image", { method: "POST", body: formData });
  if (!resp.ok) {
    throw new Error(`Upload failed (HTTP ${resp.status})`);
  }
  const data = await resp.json();
  return {
    filename: data.name,
    subfolder: data.subfolder || UPLOAD_SUBFOLDER,
    type: "input",
  };
}
/** Resolve when an image URL loads (or reject on error / timeout). */
function waitForImage(url, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error("Image load timed out"));
      }
    }, timeoutMs);
    img.onload = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve();
      }
    };
    img.onerror = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(new Error("Image load failed"));
      }
    };
    img.src = url;
  });
}
// ---------------------------------------------------------------------------
// Picker dialog: browse, drag & drop, or paste from clipboard.
// ---------------------------------------------------------------------------

class BackgroundPickerDialog extends ComfyDialog {
  constructor(onSave) {
    super();
    this.onSave = onSave;
    this.element.classList.add("wb-picker-dialog");
    this.uploading = false;
    this.dragState = null;

    // Slim grip in the top padding: drag it to move the dialog.
    this.dragHandle = $el("div.wb-drag-handle", { title: "Drag to move" }, [
      $el("span.wb-drag-grip"),
    ]);
    this.element.appendChild(this.dragHandle);
    this.setupDrag();
  }

  setupDrag() {
    const handle = this.dragHandle;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseX: dialogOffset.x,
        baseY: dialogOffset.y,
      };
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {}
      handle.classList.add("wb-drag-active");
      document.body.classList.add("wb-dialog-dragging");
    });

    handle.addEventListener("pointermove", (e) => {
      const drag = this.dragState;
      if (!drag || e.pointerId !== drag.pointerId) return;
      dialogOffset.x = drag.baseX + (e.clientX - drag.startX);
      dialogOffset.y = drag.baseY + (e.clientY - drag.startY);
      this.applyDialogPosition();
    });

    const endDrag = (e) => {
      const drag = this.dragState;
      if (!drag || e.pointerId !== drag.pointerId) return;
      this.dragState = null;
      handle.classList.remove("wb-drag-active");
      document.body.classList.remove("wb-dialog-dragging");
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {}
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
  }

  /** Move the centered dialog by the stored offset, keeping it on screen. */
  applyDialogPosition() {
    const rect = this.element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const maxX = Math.max(0, (window.innerWidth - rect.width) / 2 - DIALOG_MARGIN);
    const maxY = Math.max(0, (window.innerHeight - rect.height) / 2 - DIALOG_MARGIN);
    dialogOffset.x = Math.max(-maxX, Math.min(maxX, dialogOffset.x));
    dialogOffset.y = Math.max(-maxY, Math.min(maxY, dialogOffset.y));
    this.element.style.transform =
      `translate(-50%, -50%) translate(${dialogOffset.x}px, ${dialogOffset.y}px)`;
  }

  show(current) {
    this.uploading = false;
    this.current = current ? { ...current } : null;

    // New backgrounds start from the user's ComfyUI settings (if set),
    // otherwise the built-in defaults.
    const opacityInit = current?.opacity ?? clampInt(getSetting("Comfy.WorkflowBackground.Opacity", 80), 0, 100, 80);
    const fitSetting = getSetting("Comfy.WorkflowBackground.Fit", "cover");
    const fitInit = FIT_MODES.includes(fitSetting) ? fitSetting : "cover";
    const posSetting = getSetting("Comfy.WorkflowBackground.Position", "center");
    const posInit = POSITIONS.includes(posSetting) ? posSetting : "center";

    this.statusLine = $el("div.wb-status", {
      textContent: "Click to open or drag and drop",
    });

    // Physical resolution of the screen showing this window, so the user
    // can pick a background that is large enough. Re-showing this dialog
    // must not stack resize listeners.
    if (this.onWindowResize) window.removeEventListener("resize", this.onWindowResize);
    this.screenInfo = $el("div.wb-screen-info");
    this.paintScreenInfo();
    this.onWindowResize = () => this.paintScreenInfo();
    window.addEventListener("resize", this.onWindowResize);

    // Clipboard icons in the drop zone's top-right corner: paste an image
    // in, or copy the current background image out.
    this.pasteIcon = $el("span", { className: "icon-[lucide--clipboard-paste]" });
    this.pasteBtn = $el(
      "button.wb-paste-btn",
      { title: "Paste from clipboard" },
      [this.pasteIcon]
    );
    this.pasteBtn.onclick = (e) => {
      e.stopPropagation(); // do not trigger the zone's own click-to-open
      this.pasteFromClipboard();
    };

    this.copyIcon = $el("span", { className: "icon-[lucide--copy]" });
    this.copyBtn = $el(
      "button.wb-paste-btn.wb-copy-btn",
      { title: "Copy background to clipboard" },
      [this.copyIcon]
    );
    this.copyBtn.onclick = async (e) => {
      e.stopPropagation();
      const cfg = this.activeConfig();
      if (!cfg) return;
      this.copyBtn.disabled = true;
      try {
        await copyBackgroundImage(cfg);
        toast("Background copied to the clipboard.");
      } catch (err) {
        console.warn(`[${EXT_NAME}] Copy failed:`, err);
        toast("Could not copy the background image.", "error");
      } finally {
        this.refreshActionBtns();
      }
    };

    const cornerTools = $el("div.wb-corner-tools", [this.pasteBtn, this.copyBtn]);

    // Click anywhere on the zone opens the file browser.
    this.dropZone = $el(
      "div.wb-drop-zone",
      {},
      [this.statusLine, this.screenInfo, cornerTools]
    );
    // $el copies properties, not attributes, so set tabindex explicitly
    // to keep the zone reachable with the keyboard.
    this.dropZone.setAttribute("tabindex", "0");
    this.dropZone.onclick = () => this.pickFile();

    // Opacity slider 0-100
    this.opacityInput = $el("input", {
      type: "range",
      min: "0",
      max: "100",
      step: "1",
      value: String(opacityInit),
    });
    this.opacityLabel = $el("span.wb-value", { textContent: `${opacityInit}%` });
    this.opacityInput.oninput = () => {
      this.opacityLabel.textContent = `${this.opacityInput.value}%`;
      this.applyLiveSettings();
    };

    // Fit mode: segmented 2-button control (Cover / Fit)
    this.fitValue = fitInit;
    this.fitCoverBtn = $el("button.wb-seg", { textContent: "Cover" });
    this.fitFitBtn = $el("button.wb-seg", { textContent: "Fit" });
    this.fitCoverBtn.onclick = () => this.setFit("cover");
    this.fitFitBtn.onclick = () => this.setFit("contain");
    this.paintFitSeg();

    // Position: 3x3 grid of 9 cells (corners, edges, center).
    // Each cell shows a mini position mark (like a picture-position icon):
    // corner block, edge bar, or center square.
    this.posValue = posInit;
    this.posCells = {};
    const posGrid = $el("div.wb-pos-grid");
    for (const pos of POSITIONS) {
      const cell = $el("button.wb-pos-cell", {
        title: POSITION_FRIENDLY[pos],
        dataset: { pos },
      });
      cell.setAttribute("data-pos", pos);
      cell.appendChild($el("span.wb-pos-mark"));
      cell.onclick = () => this.setPosition(pos);
      this.posCells[pos] = cell;
      posGrid.appendChild(cell);
    }
    this.paintPosGrid();

    const content = $el("div.wb-picker", [
      this.dropZone,
      $el("div.wb-row", [$el("label", { textContent: "Opacity" }), this.opacityInput, this.opacityLabel]),
      // Fit + Position side by side (no captions).
      $el("div.wb-row.wb-side", [
        $el("div.wb-group", [
          $el("div.wb-fit-btns", [this.fitCoverBtn, this.fitFitBtn]),
        ]),
        $el("div.wb-group", [
          posGrid,
        ]),
      ]),
    ]);

        super.show(content);

    // Re-sync after show: the stored config may have changed since this
    // dialog was constructed (buttons are created once, in the constructor).
    this.refreshActionBtns();

    // Footer layout: action buttons on the left, Close on the right
    // (space-between). Guarded: show() runs on every open but the buttons
    // persist, so wrapping twice would nest .wb-footer-row divs into each
    // other.
    const footer = this.clearBtn?.parentElement;
    const existingRow = footer?.querySelector(":scope > .wb-footer-row");
    if (footer && this.closeBtn && this.openFolderBtn && !existingRow) {
      this.footerRow = $el("div.wb-footer-row", [
        $el("div.wb-footer-left", [this.clearBtn, this.openFolderBtn]),
        this.closeBtn,
      ]);
      footer.appendChild(this.footerRow);
    }

    // Ctrl+V: capture-phase listener so we get the paste before ComfyUI's
    // own handler (which would drop the image into the workflow as a node).
    this.pasteHandler = (e) => {
      const files = e.clipboardData?.files;
      if (!files?.length) return;
      const img = [...files].find((f) => isAcceptedImage(f));
      if (img) {
        e.preventDefault();
        e.stopImmediatePropagation();
        this.acceptFile(img);
      }
    };
    document.addEventListener("paste", this.pasteHandler, true);

    // Drag & drop onto the drop zone.
    this.onDragOver = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const hasFiles = e.dataTransfer?.types?.includes("Files");
      if (hasFiles) this.dropZone?.classList.add("wb-dragging");
    };
    this.onDragLeave = (e) => {
      e.preventDefault();
      this.dropZone?.classList.remove("wb-dragging");
    };
    this.onDrop = (e) => {
      e.preventDefault();
      e.stopPropagation(); // do not let it hit the workflow drop handler
      this.dropZone?.classList.remove("wb-dragging");
      const file = e.dataTransfer?.files?.[0];
      this.acceptFile(file);
    };
    this.dropZone?.addEventListener("dragover", this.onDragOver);
    this.dropZone?.addEventListener("dragleave", this.onDragLeave);
    this.dropZone?.addEventListener("drop", this.onDrop);

    this.applyDialogPosition();
  }

  /** Read an image from the clipboard via the async Clipboard API. */
  async pasteFromClipboard() {
    // Pulse immediately on click: clipboard.read() can take a while
    // (permission prompt), and without this there is no feedback at all.
    // uploadAndApply() takes over the pulse once the upload starts.
    this.dropZone?.classList.add("wb-uploading");
    try {
      if (!navigator.clipboard?.read) {
        toast("Clipboard read not supported - use Ctrl+V instead.", "warn");
        return;
      }
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) {
          const blob = await item.getType(type);
          const file = new File([blob], "clipboard.png", { type });
          this.acceptFile(file);
          return;
        }
      }
      toast("No image found on the clipboard.", "warn");
    } catch (e) {
      console.warn(`[${EXT_NAME}] Clipboard read failed:`, e);
      toast("Clipboard access denied - use Ctrl+V instead.", "warn");
    } finally {
      // If an upload started, it owns the pulse now (removes it when done).
      if (!this.uploading) this.dropZone?.classList.remove("wb-uploading");
    }
  }

  pickFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ACCEPT_ATTR;
    input.onchange = () => {
      this.acceptFile(input.files?.[0]);
      input.remove();
    };
    input.click();
  }

  acceptFile(file) {
    if (!file) return;
    if (!isAcceptedImage(file)) {
      toast("Only image files are supported (png/jpg/webp/gif/bmp).", "warn");
      return;
    }
    // Live mode: upload immediately and apply to the canvas right away.
    this.uploadAndApply(file);
  }

  setStatus(text) {
    if (this.statusLine) this.statusLine.textContent = text;
  }

  /** Refresh the "Monitor resolution: W × H" line under the drop zone text. */
  paintScreenInfo() {
    if (!this.screenInfo) return;
    const size = screenPixelSize(window.screen, window.devicePixelRatio);
    if (!size) {
      this.screenInfo.hidden = true;
      return;
    }
    this.screenInfo.hidden = false;
    const text = `Monitor resolution: ${size.width} × ${size.height}`;
    if (this.screenInfo.textContent !== text) this.screenInfo.textContent = text;
    this.screenInfo.title =
      "Resolution of the screen showing this window. Pick a background at least this large for a sharp result.";
  }

  async uploadAndApply(file) {
    if (this.uploading) return;
    this.dropZone?.classList.add("wb-uploading");
    this.uploading = true;
    // Remember the previous file so it can be deleted once replaced
    // (otherwise every re-upload would orphan a file on disk).
    const prev = this.current ? { ...this.current } : null;
    try {
      const ref = await uploadImage(file);
      const cfg = normalizeConfig({ ...ref, ...this.currentSettings() });
      saveConfig(cfg);
      refreshFromGraph();
      this.current = { ...cfg };
      // Delete the replaced file - deferred and re-checked, so an undo or a
      // workflow switch that restores the old reference cannot end up
      // pointing at an already-deleted file (best effort, never blocks).
      if (prev?.filename && prev.filename !== cfg.filename) {
        try {
          deleteStoredImageLater(prev);
        } catch {}
      }
      // Keep the frame pulsing until the image is actually loadable
      // (upload done != visible yet). No status text change.
      try {
        await waitForImage(buildViewUrl(cfg), 15000);
      } catch {}
      // Don't overwrite the "Click to open or drag and drop" text;
      // just reset to the default so the drop zone always shows it.
      this.setStatus("Click to open or drag and drop");
      this.refreshActionBtns();
      this.onSave?.(cfg);
    } catch (e) {
      console.error(`[${EXT_NAME}] Upload failed:`, e);
      toast(`Could not upload background: ${e.message || e}`, "error");
      this.setStatus("Upload failed - try again.");
    } finally {
      this.uploading = false;
      this.dropZone?.classList.remove("wb-uploading");
    }
  }

  currentSettings() {
    return {
      opacity: parseInt(this.opacityInput?.value ?? "80", 10),
      fit: this.fitValue ?? "cover",
      position: this.posValue ?? "center",
    };
  }

  setFit(mode) {
    this.fitValue = FIT_MODES.includes(mode) ? mode : "cover";
    this.paintFitSeg();
    this.applyLiveSettings();
  }

  paintFitSeg() {
    this.fitCoverBtn?.classList.toggle("wb-on", this.fitValue === "cover");
    this.fitFitBtn?.classList.toggle("wb-on", this.fitValue === "contain");
  }

  setPosition(pos) {
    this.posValue = POSITIONS.includes(pos) ? pos : "center";
    this.paintPosGrid();
    this.applyLiveSettings();
  }

  paintPosGrid() {
    for (const pos of POSITIONS) {
      this.posCells[pos]?.classList.toggle("wb-on", this.posValue === pos);
    }
  }
  /** Live-apply opacity/fit/position while the dialog is open. */
  applyLiveSettings() {
    const s = this.currentSettings();
    if (renderer.config) {
      renderer.config.opacity = s.opacity;
      renderer.config.fit = s.fit;
      renderer.config.position = s.position;
      // Keep the dialog snapshot in sync so Clear stays enabled while a
      // background exists (this.current would otherwise go stale).
      this.current = { ...renderer.config };
      // Persist slider tweaks too, so closing the dialog keeps them.
      try {
        saveConfig({ ...renderer.config });
      } catch {}
      try {
        app.canvas?.setDirty?.(true, true);
      } catch {}
    }
  }

  createButtons() {
    // Clear button: enabled whenever a background actually exists.
    // The click handler clears unconditionally, so even a stale disabled
    // state can never block clearing a real background.
    this.clearBtn = $el("button.wb-footer-btn.wb-danger", {
      type: "button",
      textContent: "Clear Background",
      onclick: () => {
        clearBackground();
        this.current = null;
        this.setStatus("Click to open or drag and drop");
        this.refreshActionBtns();
      },
    });
    this.refreshActionBtns();

    // Opens input/backgrounds in the file manager of the machine that
    // runs ComfyUI (the browser cannot open a server-side folder itself).
    this.openFolderBtn = $el("button.wb-footer-btn", {
      type: "button",
      textContent: "Open Folder",
      title: "Open the folder where background images are stored",
      onclick: () => openBackgroundsFolder(),
    });

    const btnClose = $el("button.wb-footer-btn.wb-primary", {
      type: "button",
      textContent: "Close",
      onclick: () => this.close(),
    });
    this.closeBtn = btnClose;
    return [this.clearBtn, this.openFolderBtn, btnClose];
  }

  /** Background config currently in effect, preferring the dialog state. */
  activeConfig() {
    if (this.current?.filename) return this.current;
    return getActiveConfig();
  }

  /** Enable Clear / Copy whenever a background actually exists (live check). */
  refreshActionBtns() {
    if (!this.clearBtn) return;
    // Check all live sources, not just the dialog-open snapshot:
    // the snapshot (this.current), the stored workflow extra, and the
    // active renderer. If any of them has a background, both must work.
    let hasBg = !!this.current?.filename;
    if (!hasBg) {
      try {
        hasBg = !!getStoredConfig()?.filename;
      } catch {}
    }
    if (!hasBg) {
      hasBg = !!renderer.config?.filename;
    }
    this.clearBtn.disabled = !hasBg;
    if (this.copyBtn) this.copyBtn.disabled = !hasBg;
  }

  close() {
    this.dragState = null;
    this.dragHandle?.classList.remove("wb-drag-active");
    document.body.classList.remove("wb-dialog-dragging");
    try {
      document.removeEventListener("paste", this.pasteHandler, true);
    } catch {}
    try {
      if (this.onWindowResize) {
        window.removeEventListener("resize", this.onWindowResize);
      }
    } catch {}
    try {
      this.dropZone?.removeEventListener("dragover", this.onDragOver);
      this.dropZone?.removeEventListener("dragleave", this.onDragLeave);
      this.dropZone?.removeEventListener("drop", this.onDrop);
    } catch {}
    super.close();
  }
}

function openPicker() {
  new BackgroundPickerDialog().show(getStoredConfig());
}

/**
 * Delete one background image file from input/backgrounds. Never throws.
 */
async function deleteStoredImage(cfg) {
  if (!cfg?.filename) return false;
  try {
    const resp = await api.fetchApi("/workflow_background/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: cfg.filename,
        subfolder: cfg.subfolder,
        type: cfg.type,
      }),
    });
    return resp.ok;
  } catch (e) {
    console.warn(`[${EXT_NAME}] Delete failed:`, e);
    return false;
  }
}

/** Ask the server to show input/backgrounds in the OS file manager. */
async function openBackgroundsFolder() {
  try {
    const resp = await api.fetchApi("/workflow_background/open_folder", {
      method: "POST",
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    toast("Backgrounds folder opened.");
  } catch (e) {
    console.warn(`[${EXT_NAME}] Open folder failed:`, e);
    toast("Could not open the backgrounds folder.", "error");
  }
}

/**
 * Delete a replaced/cleared background image file, but NOT right away.
 *
 * Deleting immediately used to break backgrounds: if the user then pressed
 * Ctrl+Z (undo) or reopened an unsaved workflow, the workflow's `extra` block
 * went back to the OLD filename, whose file was already gone -> blank
 * background (404). Instead we wait a grace period and re-check the active
 * workflow: if it still does NOT reference the old file, delete it; if undo
 * or a workflow switch brought the old reference back, keep the file.
 */
function deleteStoredImageLater(cfg, graceMs = 60000) {
  if (!cfg?.filename) return;
  setTimeout(async () => {
    try {
      const active = getStoredConfig();
      if (active?.filename === cfg.filename && active?.subfolder === cfg.subfolder) {
        return; // the workflow still uses this file (e.g. undo) - keep it
      }
      await deleteStoredImage(cfg);
    } catch {}
  }, graceMs);
}

async function clearBackground() {
  const cfg = getStoredConfig();
  saveConfig(null);
  refreshFromGraph();
  if (!cfg?.filename) {
    toast("Workflow background cleared.");
    return;
  }
  // Delete the image file from input/backgrounds, deferred and re-checked:
  // an immediate delete used to break the background again if the user
  // pressed Ctrl+Z or reopened an unsaved workflow (the old filename came
  // back in `extra`, but the file was already gone -> 404).
  deleteStoredImageLater(cfg);
  toast("Workflow background cleared.");
}
// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

app.registerExtension({
  name: EXT_NAME,

  settings: [
    {
      id: "Comfy.WorkflowBackground.Opacity",
      name: "Workflow Background default opacity",
      type: "slider",
      defaultValue: 80,
      attrs: { min: 0, max: 100, step: 1 },
    },
    {
      id: "Comfy.WorkflowBackground.Fit",
      name: "Workflow Background fit mode",
      type: "combo",
      defaultValue: "cover",
      options: ["cover", "contain"],
    },
    {
      id: "Comfy.WorkflowBackground.Position",
      name: "Workflow Background position",
      type: "combo",
      defaultValue: "center",
      options: [
        "top-left",
        "top",
        "top-right",
        "left",
        "center",
        "right",
        "bottom-left",
        "bottom",
        "bottom-right",
      ],
    },
  ],

  commands: [
    {
      id: "Comfy.WorkflowBackground.Set",
      label: "Set Workflow Background",
      icon: "pi pi-image",
      function: () => openPicker(),
    },
    {
      id: "Comfy.WorkflowBackground.Clear",
      label: "Clear Workflow Background",
      icon: "pi pi-times",
      function: () => clearBackground(),
    },
  ],

  getCanvasMenuItems() {
    // Always show the same item so the menu position never jumps.
    // The Clear action lives inside the dialog as a button.
    return [
      {
        content: "Change Workflow Background",
        callback: () => openPicker(),
      },
    ];
  },

  async setup() {
    hookRenderChain();
    watchGraphChanges();
    // First apply may happen before the graph exists; retry shortly.
    setTimeout(refreshFromGraph, 1000);
    setTimeout(refreshFromGraph, 3000);
    console.log(`[${EXT_NAME}] loaded`);
  },
});
