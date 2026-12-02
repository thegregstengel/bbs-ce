/**
 * Console toast — the one error surface for refused mutations (see main.tsx).
 * Module-level store + useSyncExternalStore: no provider, no page edits.
 */
import { useSyncExternalStore } from "react";

type Toast = { id: number; text: string; tone: "bad" | "warn" };
let current: Toast | null = null;
let seq = 0;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function emit(next: Toast | null) {
  current = next;
  listeners.forEach((l) => l());
}

export function showToast(text: string, tone: Toast["tone"] = "bad", ms = 6000) {
  if (timer) clearTimeout(timer);
  emit({ id: ++seq, text, tone });
  timer = setTimeout(() => emit(null), ms);
}

/** tRPC errors carry `data.code`; a role refusal is FORBIDDEN with the server's own sentence. */
export function reportMutationError(error: unknown) {
  const e = error as { message?: string; data?: { code?: string } } | undefined;
  const code = e?.data?.code;
  const text = e?.message ?? "Request failed";
  showToast(code === "FORBIDDEN" ? `Refused: ${text}` : `${code ?? "ERROR"}: ${text}`, code === "FORBIDDEN" ? "warn" : "bad");
}

export function ToastHost() {
  const toast = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current
  );
  if (!toast) return null;
  return (
    <div className={`toast toast-${toast.tone}`} role="alert" onClick={() => emit(null)}>
      {toast.text}
    </div>
  );
}
