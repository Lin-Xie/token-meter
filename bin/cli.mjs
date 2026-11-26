#!/usr/bin/env node
import { runCli } from './install.mjs';

try {
  runCli();
} catch (err) {
  console.error(`[token-meter] ${err?.message || err}`);
  process.exit(1);
}
