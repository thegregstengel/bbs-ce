/**
 * Player communications — in-game feedback (console reads + responds) and
 * the admin-mail inbox (the Settings "Communications" card): list, mark
 * read, delete, unread count for the tab-bar dot. Account-scoped: works
 * before, during, and between seasons.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, desc, eq, isNull, sql as dsql } from "drizzle-orm";
import { adminMail, feedback } from "@bbs/db";
import { router } from "@bbs/contracts";
import { playerProcedure } from "./player.js";
import { getActiveEnrollment } from "../repos/players.js";
import { getUser } from "../repos/identity.js";

export const feedbackRouter = router({
  submit: playerProcedure
    .input(
      z.object({
        body: z.string().trim().min(1).max(2000),
        platform: z.string().max(16).optional(),
        appVersion: z.string().max(32).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [enrollment, user] = await Promise.all([getActiveEnrollment(ctx.db, ctx.auth.uid), getUser(ctx.db, ctx.auth.uid)]);
      await ctx.db.insert(feedback).values({
        userId: ctx.auth.uid,
        handle: enrollment?.player.handle ?? user?.displayName ?? null,
        galaxyId: enrollment?.player.galaxyId ?? null,
        body: input.body,
        platform: input.platform ?? null,
        appVersion: input.appVersion ?? null,
      });
      return { ok: true as const };
    }),
});

export const mailRouter = router({
  list: playerProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select()
      .from(adminMail)
      .where(and(eq(adminMail.toUserId, ctx.auth.uid), isNull(adminMail.deletedAt)))
      .orderBy(desc(adminMail.createdAt))
      .limit(50);
    return rows.map((m: (typeof rows)[number]) => ({
      id: m.id,
      subject: m.subject,
      body: m.body,
      isFeedbackReply: m.feedbackId !== null,
      at: m.createdAt.toISOString(),
      readAt: m.readAt?.toISOString() ?? null,
    }));
  }),

  unreadCount: playerProcedure.query(async ({ ctx }) => {
    const [row] = await ctx.db
      .select({ n: dsql<number>`count(*)::int` })
      .from(adminMail)
      .where(and(eq(adminMail.toUserId, ctx.auth.uid), isNull(adminMail.deletedAt), isNull(adminMail.readAt)));
    return { count: row?.n ?? 0 };
  }),

  read: playerProcedure.input(z.object({ mailId: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const [updated] = await ctx.db
      .update(adminMail)
      .set({ readAt: dsql`coalesce(${adminMail.readAt}, now())` })
      .where(and(eq(adminMail.id, input.mailId), eq(adminMail.toUserId, ctx.auth.uid)))
      .returning({ id: adminMail.id });
    if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found" });
    return { ok: true as const };
  }),

  remove: playerProcedure.input(z.object({ mailId: z.string().uuid() })).mutation(async ({ ctx, input }) => {
    const [updated] = await ctx.db
      .update(adminMail)
      .set({ deletedAt: dsql`coalesce(${adminMail.deletedAt}, now())` })
      .where(and(eq(adminMail.id, input.mailId), eq(adminMail.toUserId, ctx.auth.uid)))
      .returning({ id: adminMail.id });
    if (!updated) throw new TRPCError({ code: "NOT_FOUND", message: "Message not found" });
    return { ok: true as const };
  }),
});
