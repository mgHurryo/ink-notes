import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  testMatch: ["sticky-webkit.spec.ts", "sticky-layout.spec.ts", "sticky-text-boxes.spec.ts", "pointer-lasso.spec.ts", "scribble-erase.spec.ts", "safari-page-swipe.spec.ts", "page-rail-scroll.spec.ts", "rail-resize-stability.spec.ts", "trackpad-library.spec.ts", "tool-popovers.spec.ts", "pdf-reading-tools.spec.ts", "notebook-surface.spec.ts"],
  use: { ...base.use, channel: undefined, browserName: "webkit", hasTouch: true, deviceScaleFactor: 2 },
});
