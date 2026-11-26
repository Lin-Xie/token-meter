#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_NAME = 'token-meter';
export const INSTALL_ITEMS = ['plugin.json', 'assets', 'sidecars', 'README.md', 'LICENSE'];
export const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function samePath(a, b, platform = process.platform) {
  const ra = resolve(a);
  const rb = resolve(b);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Resolve the target plugin directory (`~/.gemini/config/plugins/token-meter` by default).
 */
export function getDefaultTargetDir(env = process.env) {
  const base = typeof env.ANTIGRAVITY_PLUGINS_DIR === 'string' ? env.ANTIGRAVITY_PLUGINS_DIR.trim() : '';
  return base ? join(base, PLUGIN_NAME) : join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME);
}

/**
 * Resolve the sidecar Node executable name for the target OS.
 */
export function getNodeCommand(platform = process.platform) {
  return platform === 'win32' ? 'node.exe' : 'node';
}

function syncPath(srcPath, dstPath) {
  const srcStat = lstatSync(srcPath);
  if (srcStat.isDirectory()) {
    if (existsSync(dstPath)) {
      const dstStat = lstatSync(dstPath);
      if (!dstStat.isDirectory()) {
        rmSync(dstPath, { recursive: true, force: true });
      }
    }
    mkdirSync(dstPath, { recursive: true });
    const srcEntries = readdirSync(srcPath);
    const srcSet = new Set(srcEntries);
    for (const name of srcEntries) {
      syncPath(join(srcPath, name), join(dstPath, name));
    }
    for (const name of readdirSync(dstPath)) {
      if (!srcSet.has(name)) {
        rmSync(join(dstPath, name), { recursive: true, force: true });
      }
    }
    return;
  }

  if (existsSync(dstPath)) {
    const dstStat = lstatSync(dstPath);
    if (dstStat.isDirectory() || dstStat.isSymbolicLink()) {
      rmSync(dstPath, { recursive: true, force: true });
    }
  }
  cpSync(srcPath, dstPath, { force: true });
}

/**
 * Install or update the Token Meter plugin into `targetDir`.
 */
export function installPlugin({
  sourceDir = PACKAGE_ROOT,
  targetDir = getDefaultTargetDir(),
  platform = process.platform,
} = {}) {
  const src = resolve(sourceDir);
  const dst = resolve(targetDir);

  if (samePath(src, dst, platform)) {
    return { status: 'noop', targetDir: dst, reason: 'source-equals-target' };
  }
  if (!existsSync(join(src, 'plugin.json'))) {
    throw new Error(`Invalid plugin source: missing plugin.json in ${src}`);
  }

  mkdirSync(dst, { recursive: true });
  const copied = [];
  for (const item of INSTALL_ITEMS) {
    const srcItem = join(src, item);
    if (!existsSync(srcItem)) continue;
    const dstItem = join(dst, item);
    syncPath(srcItem, dstItem);
    copied.push(item);
  }

  const command = getNodeCommand(platform);
  const sidecarJsonPath = join(dst, 'sidecars', 'token_panel', 'sidecar.json');
  if (existsSync(sidecarJsonPath)) {
    const sidecar = JSON.parse(readFileSync(sidecarJsonPath, 'utf-8'));
    sidecar.command = command;
    writeFileSync(sidecarJsonPath, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf-8');
  }

  return { status: 'installed', targetDir: dst, items: copied, command };
}

/**
 * Uninstall Token Meter from `targetDir` after verifying `plugin.json` exists.
 */
export function uninstallPlugin({ sourceDir = PACKAGE_ROOT, targetDir = getDefaultTargetDir() } = {}) {
  const src = resolve(sourceDir);
  const dst = resolve(targetDir);

  if (samePath(src, dst)) {
    throw new Error(`Refusing to uninstall source repository directory: ${dst}`);
  }
  if (!existsSync(dst)) {
    return { status: 'not-found', targetDir: dst };
  }
  if (!existsSync(join(dst, 'plugin.json'))) {
    throw new Error(`Refusing to remove ${dst}: missing plugin.json (not a Token Meter plugin directory)`);
  }

  rmSync(dst, { recursive: true, force: true });
  return { status: 'uninstalled', targetDir: dst };
}

/**
 * Parse CLI arguments for `install`, `uninstall`, `--target`, and `--help`.
 */
export function parseArgs(argv = []) {
  let action = 'install';
  let actionExplicit = false;
  let target = null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--uninstall') {
      action = 'uninstall';
      actionExplicit = true;
    } else if (arg === '--target') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing path after --target');
      }
      target = val;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      const val = arg.slice('--target='.length);
      if (!val) throw new Error('Missing path after --target=');
      target = val;
    } else if (!arg.startsWith('-') && !actionExplicit && (arg === 'install' || arg === 'uninstall' || arg === 'remove')) {
      action = arg === 'remove' ? 'uninstall' : arg;
      actionExplicit = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { action, target, help };
}

function printHelp() {
  console.log(`Token Meter installer for Antigravity

Usage:
  npx --yes github:Lin-Xie/token-meter [install|uninstall] [--target <dir>]
  npx.cmd --yes github:Lin-Xie/token-meter [install|uninstall] [--target <dir>]   (Windows PowerShell / CMD)

Options:
  install             Install or update Token Meter (default)
  uninstall, remove   Remove installed Token Meter plugin
  --uninstall         Same as uninstall
  --target <dir>      Override target plugin directory
  -h, --help          Show this help message`);
}

/**
 * Run the installer CLI.
 */
export function runCli(argv = process.argv.slice(2), env = process.env) {
  const { action, target, help } = parseArgs(argv);
  if (help) {
    printHelp();
    return { status: 'help' };
  }

  const targetDir = target || getDefaultTargetDir(env);
  if (action === 'uninstall') {
    const res = uninstallPlugin({ targetDir });
    if (res.status === 'not-found') {
      console.log(`[token-meter] Not installed at ${res.targetDir}`);
    } else {
      console.log(`[token-meter] Uninstalled from ${res.targetDir}`);
    }
    return res;
  }

  const res = installPlugin({ targetDir });
  if (res.status === 'noop') {
    console.log(`[token-meter] Source and target are identical: ${res.targetDir}`);
  } else {
    console.log(`[token-meter] Installed to ${res.targetDir}`);
    console.log('[token-meter] Open the "+" menu in Antigravity\'s side pane and select "Token Meter".');
  }
  return res;
}

function canonicalPath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = canonicalPath(fileURLToPath(import.meta.url));
    const entryPath = canonicalPath(resolve(process.argv[1]));
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    runCli();
  } catch (err) {
    console.error(`[token-meter] ${err?.message || err}`);
    process.exit(1);
  }
}
