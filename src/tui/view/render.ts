/**
 * `/steward view` 2D canvas renderer.
 *
 * Thin backward-compatible facade re-exporting modular submodules under `./render/`.
 */

export { renderViewLines, renderViewToCanvas } from "./render/canvas-view.js";
export { helpOverlayGeometry } from "./render/chrome.js";
export { drawPrimaryWithMeta, planItemsOf, wrapLogLineDetailed } from "./render/shared.js";
export type { RenderState } from "./render/types.js";
