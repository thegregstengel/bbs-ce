/** ModerationError → TRPCError, shared by chat.report, hails.report and the admin desk. */
import { TRPCError } from "@trpc/server";
import { ModerationError } from "../repos/moderation.js";

const CODES: Record<ModerationError["code"], ConstructorParameters<typeof TRPCError>[0]["code"]> = {
  NOT_IN_GALAXY: "PRECONDITION_FAILED",
  NO_SUCH_MESSAGE: "NOT_FOUND",
  OWN_POST: "BAD_REQUEST",
  ALREADY_REPORTED: "CONFLICT",
  REPORT_COOLDOWN: "CONFLICT",
  BAD_REASON: "BAD_REQUEST",
  NO_SUCH_PLAYER: "NOT_FOUND",
};

export function rethrowModeration(err: unknown): never {
  if (err instanceof ModerationError) {
    throw new TRPCError({ code: CODES[err.code], message: err.message, cause: Object.assign(new Error(err.message), { gameCode: err.code }) });
  }
  throw err;
}
