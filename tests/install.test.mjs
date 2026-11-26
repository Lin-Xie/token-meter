import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getDefaultTargetDir,
  getNodeCommand,
  installPlugin,
  PACKAGE_ROOT,
  parseArgs,
  uninstallPlugin,
} from '../bin/install.mjs';

const tempDirs = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tm-inst-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('bin/install.mjs', () => {
  it('installs plugin files cleanly and excludes repo-only files', () => {
    const targetDir = join(makeTempDir(), 'token-meter');
    const res = installPlugin({ targetDir });

    assert.equal(res.status, 'installed');
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);
    assert.equal(existsSync(join(targetDir, 'assets', 'logo.svg')), true);
    assert.equal(existsSync(join(targetDir, 'sidecars', 'token_panel', 'sidecar.json')), true);
    assert.equal(existsSync(join(targetDir, 'README.md')), true);
    assert.equal(existsSync(join(targetDir, 'LICENSE')), true);

    assert.equal(existsSync(join(targetDir, '.git')), false);
    assert.equal(existsSync(join(targetDir, 'tests')), false);
    assert.equal(existsSync(join(targetDir, 'bin')), false);
    assert.equal(existsSync(join(targetDir, 'package.json')), false);
  });

  it('updates sidecars in-place while preserving directory inode and removing stale files', () => {
    const targetDir = join(makeTempDir(), 'token-meter');
    installPlugin({ targetDir });

    const panelDir = join(targetDir, 'sidecars', 'token_panel');
    const beforeIno = statSync(panelDir).ino;
    const appJsPath = join(panelDir, 'app.js');
    const staleSidecarFile = join(targetDir, 'sidecars', 'obsolete.txt');
    const stalePanelFile = join(panelDir, 'obsolete-panel.js');

    writeFileSync(appJsPath, 'old', 'utf-8');
    writeFileSync(staleSidecarFile, 'stale', 'utf-8');
    writeFileSync(stalePanelFile, 'stale', 'utf-8');

    installPlugin({ targetDir });

    assert.equal(statSync(panelDir).ino, beforeIno);
    assert.notEqual(readFileSync(appJsPath, 'utf-8'), 'old');
    assert.equal(existsSync(staleSidecarFile), false);
    assert.equal(existsSync(stalePanelFile), false);
    assert.equal(existsSync(join(panelDir, 'main.mjs')), true);
  });

  it('guards against overwriting or deleting the source repository itself', () => {
    const res = installPlugin({ sourceDir: PACKAGE_ROOT, targetDir: PACKAGE_ROOT });
    assert.equal(res.status, 'noop');
    assert.equal(res.reason, 'source-equals-target');

    assert.throws(
      () => uninstallPlugin({ sourceDir: PACKAGE_ROOT, targetDir: PACKAGE_ROOT }),
      /Refusing to uninstall source repository/,
    );
  });

  it('uninstalls cleanly and refuses to remove directories without plugin.json', () => {
    const parent = makeTempDir();
    const missing = join(parent, 'missing');
    assert.equal(uninstallPlugin({ targetDir: missing }).status, 'not-found');

    const unrelated = join(parent, 'unrelated');
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, 'keep.txt'), 'important', 'utf-8');
    assert.throws(
      () => uninstallPlugin({ targetDir: unrelated }),
      /missing plugin\.json/,
    );
    assert.equal(existsSync(join(unrelated, 'keep.txt')), true);

    const installed = join(parent, 'token-meter');
    installPlugin({ targetDir: installed });
    assert.equal(uninstallPlugin({ targetDir: installed }).status, 'uninstalled');
    assert.equal(existsSync(installed), false);
  });

  it('parses CLI arguments and resolves ANTIGRAVITY_PLUGINS_DIR', () => {
    assert.deepEqual(parseArgs([]), { action: 'install', target: null, help: false });
    assert.deepEqual(parseArgs(['uninstall', '--target', '/tmp/tm']), {
      action: 'uninstall',
      target: '/tmp/tm',
      help: false,
    });
    assert.deepEqual(parseArgs(['--uninstall', '--target=/tmp/tm']), {
      action: 'uninstall',
      target: '/tmp/tm',
      help: false,
    });
    assert.deepEqual(parseArgs(['-h']), { action: 'install', target: null, help: true });
    assert.throws(() => parseArgs(['--unknown']), /Unknown argument/);

    assert.equal(
      getDefaultTargetDir({ ANTIGRAVITY_PLUGINS_DIR: '/custom/plugins' }),
      join('/custom/plugins', 'token-meter'),
    );
  });

  it('configures node.exe on win32 and node on posix inside installed sidecar.json', () => {
    assert.equal(getNodeCommand('win32'), 'node.exe');
    assert.equal(getNodeCommand('darwin'), 'node');
    assert.equal(getNodeCommand('linux'), 'node');

    const winDir = join(makeTempDir(), 'win-tm');
    const winRes = installPlugin({ targetDir: winDir, platform: 'win32' });
    assert.equal(winRes.command, 'node.exe');
    const winSidecar = JSON.parse(readFileSync(join(winDir, 'sidecars', 'token_panel', 'sidecar.json'), 'utf-8'));
    assert.equal(winSidecar.command, 'node.exe');

    const macDir = join(makeTempDir(), 'mac-tm');
    const macRes = installPlugin({ targetDir: macDir, platform: 'darwin' });
    assert.equal(macRes.command, 'node');
    const macSidecar = JSON.parse(readFileSync(join(macDir, 'sidecars', 'token_panel', 'sidecar.json'), 'utf-8'));
    assert.equal(macSidecar.command, 'node');
  });

  it('supports end-to-end CLI install and uninstall execution', () => {
    const scriptPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'install.mjs');
    const targetDir = join(makeTempDir(), 'token-meter');

    const installOut = execFileSync(process.execPath, [scriptPath, '--target', targetDir], {
      encoding: 'utf-8',
    });
    assert.match(installOut, /Installed to/);
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);

    const uninstallOut = execFileSync(process.execPath, [scriptPath, 'uninstall', '--target', targetDir], {
      encoding: 'utf-8',
    });
    assert.match(uninstallOut, /Uninstalled from/);
    assert.equal(existsSync(targetDir), false);
  });

  it('exposes LF-only bin/cli.mjs as package bin entrypoint and works end-to-end', () => {
    const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
    const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf-8'));
    assert.equal(pkg.bin['token-meter'], './bin/cli.mjs');

    const cliPath = join(rootDir, 'bin', 'cli.mjs');
    const cliRaw = readFileSync(cliPath, 'utf-8');
    assert.equal(cliRaw.startsWith('#!/usr/bin/env node\n'), true);
    assert.equal(cliRaw.includes('\r'), false);

    const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf-8' });
    assert.match(helpOut, /npx\.cmd --yes github:Lin-Xie\/token-meter/);

    const targetDir = join(makeTempDir(), 'token-meter');
    const installOut = execFileSync(process.execPath, [cliPath, '--target', targetDir], { encoding: 'utf-8' });
    assert.match(installOut, /Installed to/);
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);

    const uninstallOut = execFileSync(process.execPath, [cliPath, 'uninstall', '--target', targetDir], {
      encoding: 'utf-8',
    });
    assert.match(uninstallOut, /Uninstalled from/);
    assert.equal(existsSync(targetDir), false);
  });
});
