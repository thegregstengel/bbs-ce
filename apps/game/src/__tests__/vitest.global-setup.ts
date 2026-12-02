/**
 * Local-DB hygiene (2026-08-23): every integration test creates an ACTIVE
 * galaxy and nothing cleaned them up, so the shared local Postgres crossed
 * 10k leftovers twice and the every-active-galaxy suites (broadcast,
 * season-countdown) started timing out — a documented "prune before blaming
 * code" chore. Prune here instead, once per run. CI's fresh DB makes this a
 * no-op, and an unreachable DB is only warned about — the tests themselves
 * will say so louder.
 *
 * 15 minutes: a full run lasts ~6, so anything older is a leftover, and
 * back-to-back runs (~800 new galaxies each) stay pruned instead of
 * snowballing inside a longer window. The vacuum matters as much as the
 * delete — thousands of dead galaxy tuples left the scan-all suites timing
 * out at LIVE counts far below the old 10k threshold.
 */
import postgres from "postgres";

const STALE = "created_at < now() - interval '15 minutes'";

export default async function globalSetup(): Promise<void> {
  const url = process.env.DATABASE_URL ?? "postgres://bbs:bbs@localhost:5432/bbs";
  const sql = postgres(url, { max: 1, connect_timeout: 5 });
  try {
    // FK order: season_summaries → seasons → galaxies (the rest cascades).
    const pruned = await sql.begin(async (tx) => {
      await tx.unsafe(
        `delete from season_summaries where season_id in (select id from seasons where galaxy_id in (select id from galaxies where ${STALE}))`
      );
      await tx.unsafe(`delete from seasons where galaxy_id in (select id from galaxies where ${STALE})`);
      const gone = await tx.unsafe(`delete from galaxies where ${STALE} returning id`);
      return gone.length;
    });
    if (pruned > 0) {
      // Dead tuples are what actually slow the scan-all suites; reclaim them.
      for (const table of ["galaxies", "seasons", "season_summaries"]) {
        await sql.unsafe(`vacuum analyze ${table}`);
      }
      console.log(`[global-setup] pruned ${pruned} stale test galaxies (+vacuum)`);
    }
  } catch (err) {
    console.warn(`[global-setup] stale-galaxy prune skipped: ${err instanceof Error ? err.message : err}`);
  } finally {
    await sql.end();
  }
}
