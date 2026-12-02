/**
 * `bbs` — the entry point of the server-side command (`node dist/cli.js …`;
 * the image exposes it as `bbs`). The commands themselves, and who may run
 * them, are in cli/commands.ts; this file only connects them to a process:
 * arguments from argv, DATABASE_URL from the environment, lines to stdout and
 * stderr, the result as the exit code.
 *
 * It deliberately loads none of the server (no auth.ts, no router): it needs
 * no signing key and no Firebase project, and it runs while the game is down.
 */
import { createDb, type Db } from "@bbs/db";
import { runCli } from "./cli/commands.js";

const opened: { db: Db | null } = { db: null };

let exitCode = 1;
try {
  exitCode = await runCli(process.argv.slice(2), {
    // On first use: `bbs version` and `bbs help` work with no database.
    db: () => (opened.db ??= createDb()),
    env: process.env,
    io: {
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    },
  });
} catch (err) {
  // A database that is down, a missing DATABASE_URL: one line, not a stack.
  process.stderr.write(`bbs: ${err instanceof Error ? err.message : String(err)}\n`);
} finally {
  // Close the pool, or the process would wait on its idle connections.
  await opened.db?.$client.end({ timeout: 5 });
}
process.exitCode = exitCode;
