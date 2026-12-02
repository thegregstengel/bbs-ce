/**
 * Mail badge — a tiny pub/sub for the unread admin-mail count so the
 * HeaderBar identity row can show its dot (3.0 E6b: Mail lives on the
 * Captain page it opens) without threading a context through the whole
 * tree. The Captain page's MailPanel (and the App-level poll) publish; the
 * HeaderBar subscribes.
 */
import { trpc } from "./backend";

let unread = 0;
const listeners = new Set<(count: number) => void>();

export function setUnreadMail(count: number): void {
  if (count === unread) return;
  unread = count;
  listeners.forEach((l) => l(count));
}

export function getUnreadMail(): number {
  return unread;
}

export function onUnreadMail(listener: (count: number) => void): () => void {
  listeners.add(listener);
  listener(unread);
  return () => {
    listeners.delete(listener);
  };
}

/** Poll the backend once (App calls this on sign-in and every few minutes). */
export async function refreshUnreadMail(): Promise<void> {
  try {
    const r = (await trpc.mail.unreadCount.query()) as { count: number };
    setUnreadMail(r.count);
  } catch {
    // Signed out or unreachable — keep the last known value.
  }
}
