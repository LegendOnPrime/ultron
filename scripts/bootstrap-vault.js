'use strict';

/**
 * ULTRON memory vault bootstrap.
 *
 * Creates the vault directory and the three markdown files ULTRON reads,
 * but ONLY when they are absent. Each file is seeded with nothing more than
 * its H1 title line -- the real content is authored elsewhere and must never
 * be clobbered by this script.
 *
 * Usage:
 *   const { ensureVault } = require('./scripts/bootstrap-vault');
 *   ensureVault(vaultPath);           // -> { path, created: [] }
 *
 *   node scripts/bootstrap-vault.js [vaultPath]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** filename -> seed H1 line (single line each, deliberately minimal). */
const VAULT_FILES = {
  'System_Directives.md': '# System Directives',
  'Self_Improvement_Log.md': '# Self Improvement Log',
  'App_Dictionary.md': '# App Dictionary'
};

const VAULT_FILE_NAMES = Object.keys(VAULT_FILES);

/** The canonical vault location: ~/Documents/ObsidianVault/UltronMemory */
function defaultVaultPath() {
  return path.join(os.homedir(), 'Documents', 'ObsidianVault', 'UltronMemory');
}

/**
 * Ensure the vault directory and its three markdown files exist.
 * @param {string} [vaultPath] defaults to defaultVaultPath()
 * @returns {{ path: string, created: string[] }}
 */
function ensureVault(vaultPath) {
  const target = vaultPath || defaultVaultPath();
  const created = [];

  fs.mkdirSync(target, { recursive: true });

  for (const name of VAULT_FILE_NAMES) {
    const file = path.join(target, name);
    if (fs.existsSync(file)) continue;
    fs.writeFileSync(file, VAULT_FILES[name] + '\n', 'utf8');
    created.push(name);
  }

  return { path: target, created };
}

module.exports = {
  ensureVault,
  defaultVaultPath,
  VAULT_FILES,
  VAULT_FILE_NAMES
};

if (require.main === module) {
  const result = ensureVault(process.argv[2]);
  console.log(`[vault] ${result.path}`);
  if (result.created.length) {
    console.log(`[vault] created: ${result.created.join(', ')}`);
  } else {
    console.log('[vault] all files already present, nothing written');
  }
}
