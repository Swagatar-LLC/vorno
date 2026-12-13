/**
 * electron-builder afterPack hook
 *
 * Copies the pre-compiled macOS 26+ Liquid Glass icon (Assets.car) into the
 * app bundle. The Assets.car file is compiled locally using actool with the
 * macOS 26 SDK (not available in CI), then committed to the repo.
 *
 * To regenerate Assets.car after icon changes (see apps/electron/README.md
 * "macOS Liquid Glass Icon" for details and verification):
 *   cd apps/electron
 *   xcrun actool resources/AppIcon.icon --compile resources \
 *     --include-all-app-icons \
 *     --enable-on-demand-resources NO --enable-icon-stack-fallback-generation NO \
 *     --development-region en --target-device mac --platform macosx \
 *     --minimum-deployment-target 26.0
 *
 * The .icon bundle filename defines the compiled asset name and must match
 * CFBundleIconName (AppIcon) in electron-builder.yml.
 *
 * For older macOS versions, the app falls back to icon.icns which is
 * included separately by electron-builder.
 */

const path = require('path');
const fs = require('fs');

/**
 * SUV-0089: fail packaging (before signing and publishing) unless the confined
 * ZIP helper is in the app, alone in its directory, at
 * CRAFT_RESOURCES_BASE/resources/zip-helper, and macOS ships the Bun that runs it.
 * macOS and Linux only.
 */
function verifyZipHelper(context) {
  // Windows has no supported confinement; its build does not ship the helper.
  if (context.electronPlatformName === 'win32') return;
  const resourcesBase = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources', 'app')
    : path.join(context.appOutDir, 'resources', 'app');
  const helperDir = path.join(resourcesBase, 'resources', 'zip-helper');
  const entries = fs.existsSync(helperDir) ? fs.readdirSync(helperDir) : [];
  if (entries.length !== 1 || entries[0] !== 'zip-helper.js') {
    throw new Error(`afterPack: ${helperDir} must contain only zip-helper.js (found: ${entries.join(', ') || 'nothing'})`);
  }
  if (context.electronPlatformName === 'darwin' && !fs.existsSync(path.join(resourcesBase, 'vendor', 'bun', 'bun'))) {
    throw new Error('afterPack: bundled Bun (vendor/bun/bun) is missing; the ZIP helper cannot run');
  }
  console.log(`afterPack: ZIP helper verified at ${helperDir}`);
}

module.exports = async function afterPack(context) {
  verifyZipHelper(context);

  // Only process macOS builds
  if (context.electronPlatformName !== 'darwin') {
    console.log('Skipping Liquid Glass icon (not macOS)');
    return;
  }

  const appPath = context.appOutDir;
  const resourcesDir = path.join(appPath, 'Vorno.app', 'Contents', 'Resources');
  const precompiledAssets = path.join(context.packager.projectDir, 'resources', 'Assets.car');

  console.log(`afterPack: projectDir=${context.packager.projectDir}`);
  console.log(`afterPack: looking for Assets.car at ${precompiledAssets}`);

  // Check if pre-compiled Assets.car exists
  if (!fs.existsSync(precompiledAssets)) {
    console.log('Warning: Pre-compiled Assets.car not found in resources/');
    console.log('The app will use the fallback icon.icns on all macOS versions');
    return;
  }

  // Copy pre-compiled Assets.car to the app bundle
  const destAssetsCar = path.join(resourcesDir, 'Assets.car');
  try {
    fs.copyFileSync(precompiledAssets, destAssetsCar);
    console.log(`Liquid Glass icon copied: ${destAssetsCar}`);
  } catch (err) {
    // Don't fail the build if Assets.car can't be copied - app will use fallback icon.icns
    console.log(`Warning: Could not copy Assets.car: ${err.message}`);
    console.log('The app will use the fallback icon.icns on all macOS versions');
  }
};
