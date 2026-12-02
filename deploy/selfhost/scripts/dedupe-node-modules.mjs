#!/usr/bin/env node
/**
 * Deduplicate identical files across deployed Node trees (/out/game and
 * /out/worker) using hardlinks. Docker preserves hardlinks within a single
 * COPY layer, saving ~150 MB without altering either service's resolution.
 */
import { createHash } from "node:crypto";
import { linkSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";

const [primaryRoot, secondaryRoot] = process.argv.slice(2);
if (!primaryRoot || !secondaryRoot) {
  console.error("usage: dedupe-node-modules.mjs <primary-dir> <secondary-dir>");
  process.exit(2);
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

let linked = 0;
let savedBytes = 0;

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const secondaryPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walk(secondaryPath);
      continue;
    }
    if (!entry.isFile()) continue;

    const rel = relative(secondaryRoot, secondaryPath);
    const primaryPath = join(primaryRoot, rel);
    let primaryStat;
    try {
      primaryStat = lstatSync(primaryPath);
    } catch {
      continue;
    }
    if (!primaryStat.isFile()) continue;

    const secondaryStat = statSync(secondaryPath);
    if (primaryStat.size !== secondaryStat.size) continue;
    if (primaryStat.ino === secondaryStat.ino && primaryStat.dev === secondaryStat.dev) continue;
    if (sha256(primaryPath) !== sha256(secondaryPath)) continue;

    unlinkSync(secondaryPath);
    linkSync(primaryPath, secondaryPath);
    linked++;
    savedBytes += primaryStat.size;
  }
}

walk(secondaryRoot);
const savedMb = (savedBytes / (1024 * 1024)).toFixed(1);
console.log(`dedupe-node-modules: hardlinked ${linked} files (${savedMb} MiB saved)`);
