const fs = require('node:fs');
const path = require('node:path');

const KEEP_LOCALES = new Set(['zh-CN.pak', 'en-US.pak']);

/**
 * Strip unused Chromium locales (~40 MB) and LICENSES.chromium.html (~11.7 MB)
 * to shrink unpacked disk footprint and accelerate Portable extraction & startup.
 */
exports.default = async function afterPack(context) {
  const appOutDir = context.appOutDir;
  let savedBytes = 0;

  // 1. Prune unused Chromium locale .pak files
  const localesDir = path.join(appOutDir, 'locales');
  if (fs.existsSync(localesDir)) {
    for (const name of fs.readdirSync(localesDir)) {
      if (!KEEP_LOCALES.has(name)) {
        const full = path.join(localesDir, name);
        try {
          const st = fs.statSync(full);
          fs.unlinkSync(full);
          savedBytes += st.size;
        } catch {}
      }
    }
  }

  // 2. Remove redundant large Chromium license dump & unused default_app.asar
  for (const rel of ['LICENSES.chromium.html', path.join('resources', 'default_app.asar')]) {
    const full = path.join(appOutDir, rel);
    if (fs.existsSync(full)) {
      try {
        const st = fs.statSync(full);
        fs.unlinkSync(full);
        savedBytes += st.size;
      } catch {}
    }
  }

  console.log(`[afterPack] Pruned unused Electron assets: saved ${(savedBytes / 1024 / 1024).toFixed(2)} MB`);
};
