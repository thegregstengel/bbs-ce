/**
 * Wire error shape (v2.0.8 hardening) — the regression net for the pilot's
 * HIGH finding: with Cloud SQL down, drizzle's `Failed query: select … from
 * "bans" … params: account,<uid>` reached any authed caller in error.message.
 *
 * Two halves, both asserted here:
 *   1. INTERNAL_SERVER_ERROR is scrubbed on the way out (message + stack) and
 *      carries a correlation ref, while the FULL detail hits `onError`.
 *   2. Intentional TRPCErrors keep their message verbatim — those strings are
 *      the game UX, and dozens of integration tests assert on them.
 *
 * Drives the real fetch adapter (not createCaller) because errorFormatter only
 * runs at the serialization boundary — the leak lived exactly there.
 */
import { describe, expect, it } from "vitest";
import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import {
  INTERNAL_ERROR_MESSAGE,
  clientSafeInternalError,
  internalErrorRef,
  publicProcedure,
  router,
  type RequestContext,
} from "@bbs/contracts";

/** Verbatim shape of what postgres-js/drizzle throws when the DB is gone. */
const RAW_DB_ERROR =
  'Failed query: select "id", "account_uid" from "bans" where "bans"."scope" = $1 and "bans"."subject" = $2\nparams: account,jBlVxfTYYXbEPuTzvtMtK4toX112';

const testRouter = router({
  boom: publicProcedure.query(() => {
    // A raw non-TRPCError from a repo — tRPC wraps it as INTERNAL_SERVER_ERROR.
    throw new Error(RAW_DB_ERROR);
  }),
  refused: publicProcedure.query(() => {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "You can only warp to sectors you have visited" });
  }),
  halfDeleted: publicProcedure.query(() => {
    // The account-deletion case: a 500 whose message IS the player's next step.
    throw clientSafeInternalError({ message: "Your data was removed, but deleting your sign-in failed. Please retry — repeating deletion is safe." });
  }),
  denied: publicProcedure.query(() => {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Federation capital ports refuse to dock you",
      cause: Object.assign(new Error("dock denied"), { gameCode: "DOCK_DENIED", details: { alignment: -400 } }),
    });
  }),
});

type Logged = { message: string; code: string; ref: string; path: string | null };

async function call(proc: string) {
  const logged: Logged[] = [];
  const res = await fetchRequestHandler({
    endpoint: "/trpc",
    req: new Request(`http://test.local/trpc/${proc}`),
    router: testRouter,
    createContext: () => ({}) as unknown as RequestContext,
    // Mirrors the service's real hook (apps/game/src/index.ts trpcOptions.onError).
    onError({ error, path }) {
      logged.push({ message: error.message, code: error.code, ref: internalErrorRef(error), path: path ?? null });
    },
  });
  const body = (await res.json()) as { error: { message: string; data: Record<string, unknown> } };
  return { status: res.status, body, logged };
}

describe("tRPC error shape", () => {
  it("scrubs a raw thrown Error — no SQL, no params, no stack reaches the client", async () => {
    const { status, body, logged } = await call("boom");

    expect(status).toBe(500);
    // The whole point: nothing about the query survives to the caller.
    expect(body.error.message).not.toContain("Failed query");
    expect(body.error.message).not.toContain("bans");
    expect(body.error.message).not.toContain("jBlVxfTYYXbEPuTzvtMtK4toX112");
    expect(body.error.message).not.toContain("select");
    expect(JSON.stringify(body)).not.toContain("Failed query");
    expect(body.error.data.stack).toBeUndefined();

    expect(body.error.message).toContain(INTERNAL_ERROR_MESSAGE);
    expect(body.error.data.code).toBe("INTERNAL_SERVER_ERROR");

    // …and it names an incident support can grep for.
    const ref = body.error.data.errorRef as string;
    expect(ref).toMatch(/^[a-z0-9]+-[a-z0-9]+$/);
    expect(body.error.message).toContain(ref);

    // The detail is not lost — it went to the server-side hook, with the SAME ref.
    expect(logged).toHaveLength(1);
    expect(logged[0]!.message).toContain("Failed query");
    expect(logged[0]!.code).toBe("INTERNAL_SERVER_ERROR");
    expect(logged[0]!.path).toBe("boom");
    // Same incident, both sides — that's what makes the ref worth printing.
    expect(logged[0]!.ref).toBe(ref);
  });

  it("leaves intentional TRPCError messages verbatim — those are the UX", async () => {
    const { status, body } = await call("refused");
    expect(status).toBe(412);
    expect(body.error.message).toBe("You can only warp to sectors you have visited");
    expect(body.error.data.errorRef).toBeUndefined();
  });

  it("honours the explicit opt-out for 500s whose message is the player's instruction", async () => {
    const { status, body } = await call("halfDeleted");
    expect(status).toBe(500);
    expect(body.error.message).toBe(
      "Your data was removed, but deleting your sign-in failed. Please retry — repeating deletion is safe.",
    );
  });

  it("still forwards gameCode/details on machine-readable denials", async () => {
    const { body } = await call("denied");
    expect(body.error.message).toBe("Federation capital ports refuse to dock you");
    expect(body.error.data.gameCode).toBe("DOCK_DENIED");
    expect(body.error.data.details).toEqual({ alignment: -400 });
  });
});
