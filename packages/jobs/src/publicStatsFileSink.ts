/**
 * Public stats to a FOLDER — the self-hosted BBS's sink (plan §6.3).
 *
 * The hosted game publishes `season.json` / `stats.json` to a public bucket
 * (apps/worker publicStatsSink.ts). A self-hosted BBS has no bucket: with
 * `PUBLIC_STATS_DIR` set the worker writes the same two documents into that
 * folder and the BBS's own web server hands them out at `/stats/…`.
 *
 * ATOMIC: each document is written to a temporary file in the SAME folder and
 * then renamed over the real name. A rename within one filesystem is atomic,
 * so a reader sees the old document or the new one, never half of one — also
 * when the process dies mid-write (a stray `.tmp` file is all that is left).
 *
 * `contentType` and `cacheControl` are HTTP properties; a file has neither.
 * The web server in front sets them (PUBLIC_STATS_CACHE_CONTROL is the value).
 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PublicStatsSink } from "./publicStats.js";

/** A document name is a plain file name: no folder parts, nothing hidden. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A sink plus the label the worker's log line calls `bucket`. */
export type LabelledPublicStatsSink = PublicStatsSink & { bucket: string };

export function filePublicStatsSink(dir: string): LabelledPublicStatsSink {
  return {
    bucket: `file:${dir}`,
    async write(name, body) {
      if (!SAFE_NAME.test(name)) throw new Error(`public stats: refusing to write ${JSON.stringify(name)} (not a plain file name)`);
      await mkdir(dir, { recursive: true });
      const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
      try {
        // 0644: the web server runs as another user and has to read it.
        await writeFile(temp, body, { mode: 0o644 });
        await rename(temp, join(dir, name));
      } catch (err) {
        await rm(temp, { force: true });
        throw err;
      }
    },
  };
}

/**
 * Which sink the worker uses. `PUBLIC_STATS_DIR` set → the folder, and `gcs`
 * is NEVER CALLED, so no Google client is built. Unset (or empty) → exactly
 * what `gcs` returns, which is the worker's behaviour before this existed.
 */
export function selectPublicStatsSink(opts: {
  dir: string | undefined;
  gcs: () => LabelledPublicStatsSink | null;
}): LabelledPublicStatsSink | null {
  return opts.dir ? filePublicStatsSink(opts.dir) : opts.gcs();
}
