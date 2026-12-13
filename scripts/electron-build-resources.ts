/**
 * Cross-platform resources copy script
 */

import { existsSync, cpSync } from "fs";
import { join } from "path";
import { buildZipHelperInto } from "./build-zip-helper";

const ROOT_DIR = join(import.meta.dir, "..");
const ELECTRON_DIR = join(ROOT_DIR, "apps/electron");

const srcDir = join(ELECTRON_DIR, "resources");
const destDir = join(ELECTRON_DIR, "dist/resources");

// SUV-0089: the confined ZIP helper ships at resources/zip-helper/zip-helper.js
// (packaged: Resources/app/resources/zip-helper; dev: apps/electron/resources/zip-helper).
console.log(`Built ZIP helper: ${await buildZipHelperInto(srcDir)}`);

if (existsSync(srcDir)) {
  cpSync(srcDir, destDir, { recursive: true, force: true });
  console.log("📦 Copied resources to dist");
} else {
  console.log("⚠️ No resources directory found");
}
