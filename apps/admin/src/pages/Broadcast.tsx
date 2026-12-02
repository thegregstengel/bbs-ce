/**
 * Broadcast — the channel that INTERRUPTS.
 *
 * The feed is a quiet ticker and admin mail waits in Settings; a broadcast
 * lands on every captain in the target galaxy as a toast or a blocking modal
 * within a minute, and stays deliverable until it expires or is revoked. It
 * gets its own page (not a card on Feed) because it is a different channel
 * with a different blast radius — and because a send needs an arm step in
 * front of it.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";
// Value imports MUST use the /schemas subpath — the "@bbs/contracts" barrel
// initializes tRPC at module scope, which throws in a browser (the
// 2026-08-17 blank-console incident). noServerImports.test.ts enforces this.
import { BROADCAST_MESSAGE_MAX, BROADCAST_TITLE_MAX, BROADCAST_UPDATE_URL, type BroadcastPriority, type BroadcastStyle } from "@bbs/contracts/schemas";

/** <input type="datetime-local"> → ISO, or undefined for a blank box. */
function toIso(local: string): string | undefined {
  if (!local) return undefined;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const STYLE_HELP: Record<BroadcastStyle, string> = {
  toast: "slides in over the screen, dismissed with a tap — for news",
  modal: "blocks the game until acknowledged — for things they MUST read",
};

export function Broadcast() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.broadcast.invalidate();

  const [galaxyId, setGalaxyId] = useState("");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [style, setStyle] = useState<BroadcastStyle>("toast");
  const [priority, setPriority] = useState<BroadcastPriority>("info");
  const [expires, setExpires] = useState("");
  const [url, setUrl] = useState("");
  const [urlLabel, setUrlLabel] = useState("");
  const [armed, setArmed] = useState(false);
  const [lastSent, setLastSent] = useState<number | null>(null);
  const [filterGalaxy, setFilterGalaxy] = useState("");

  const send = trpc.admin.broadcast.send.useMutation({
    onSuccess: (r) => {
      refresh();
      setTitle("");
      setMessage("");
      setUrl("");
      setUrlLabel("");
      setExpires("");
      setArmed(false);
      setLastSent(r.sent);
    },
  });
  const revoke = trpc.admin.broadcast.revoke.useMutation({ onSuccess: refresh });
  const recent = trpc.admin.broadcast.recent.useQuery({ ...(filterGalaxy ? { galaxyId: filterGalaxy } : {}), limit: 50 });

  // Version-update quick send (lives on Broadcast, not Feed): a pre-filled
  // composer over the same send procedure with toast style, info priority,
  // release-notes link, and 72h expiry. The dupe guard makes a double-fire
  // return CONFLICT instead of a duplicate toast.
  const [qsVersion, setQsVersion] = useState("");
  const [qsNotes, setQsNotes] = useState("");
  const [qsGalaxy, setQsGalaxy] = useState("");
  const [qsArmed, setQsArmed] = useState(false);
  const [qsSent, setQsSent] = useState<number | null>(null);
  const quickSend = trpc.admin.broadcast.send.useMutation({
    onSuccess: (r) => {
      refresh();
      setQsVersion("");
      setQsNotes("");
      setQsArmed(false);
      setQsSent(r.sent);
    },
  });
  const qsEdit = <T,>(set: (v: T) => void) => (v: T) => {
    setQsArmed(false);
    set(v);
  };

  const galaxyOptions = galaxies.data ?? [];
  type Row = NonNullable<typeof recent.data>[number];
  const rows: Row[] = recent.data ?? [];
  const targetName = galaxyId ? (galaxyOptions.find((g: (typeof galaxyOptions)[number]) => g.id === galaxyId)?.name ?? galaxyId) : "EVERY active galaxy";
  const composed = !!title.trim() && !!message.trim();

  // Any edit disarms: the confirm must belong to the text on screen.
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    setArmed(false);
    set(v);
  };

  const live = (r: Row) => !r.revokedAt && (!r.expiresAt || new Date(r.expiresAt).getTime() > Date.now());

  return (
    <>
      <h1>Broadcast</h1>
      <p className="dim">
        The only channel that interrupts play. Every captain in the target galaxy sees this within a
        minute — as a toast, or as a modal they must acknowledge. Dismissal is per account and
        permanent, so a notice is delivered once per captain. Audited on send and on revoke.
      </p>

      <div style={{ border: "1px solid #4a3a12", borderRadius: 8, padding: 12, marginBottom: 20, maxWidth: 640 }}>
        <strong>📣 Compose</strong>
        <div style={{ marginTop: 8 }}>
          <select value={galaxyId} onChange={(e) => edit(setGalaxyId)(e.target.value)} style={{ display: "block", marginBottom: 8 }}>
            <option value="">all ACTIVE galaxies</option>
            {galaxyOptions.map((g: (typeof galaxyOptions)[number]) => (
              <option key={g.id} value={g.id}>{g.name} only</option>
            ))}
          </select>

          <input
            style={{ width: "95%", display: "block", marginBottom: 8 }}
            placeholder={`title (max ${BROADCAST_TITLE_MAX})`}
            maxLength={BROADCAST_TITLE_MAX}
            value={title}
            onChange={(e) => edit(setTitle)(e.target.value)}
          />
          <textarea
            style={{ width: "95%", minHeight: 80, display: "block", marginBottom: 4 }}
            placeholder={`message (max ${BROADCAST_MESSAGE_MAX})`}
            maxLength={BROADCAST_MESSAGE_MAX}
            value={message}
            onChange={(e) => edit(setMessage)(e.target.value)}
          />
          <p className="dim" style={{ marginTop: 0 }}>{message.length}/{BROADCAST_MESSAGE_MAX}</p>

          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 8 }}>
            <label>
              style{" "}
              <select value={style} onChange={(e) => edit(setStyle)(e.target.value as BroadcastStyle)}>
                <option value="toast">toast</option>
                <option value="modal">modal</option>
              </select>
            </label>
            <label>
              priority{" "}
              <select value={priority} onChange={(e) => edit(setPriority)(e.target.value as BroadcastPriority)}>
                <option value="info">info</option>
                <option value="warning">warning</option>
                <option value="critical">critical</option>
              </select>
            </label>
            <label>
              expires <input type="datetime-local" value={expires} onChange={(e) => edit(setExpires)(e.target.value)} />
            </label>
          </div>
          <p className="dim" style={{ marginTop: 0 }}>
            {STYLE_HELP[style]} · no expiry = live until revoked (max 30 days out)
          </p>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <input style={{ flex: "2 1 260px" }} placeholder="link (optional, https://…)" value={url} onChange={(e) => edit(setUrl)(e.target.value)} />
            <input style={{ flex: "1 1 140px" }} placeholder="button label" value={urlLabel} onChange={(e) => edit(setUrlLabel)(e.target.value)} />
          </div>

          {/* Two steps, deliberately: a broadcast fans out to everyone and
              cannot be un-seen. Not a name-typed confirm — this is loud, not
              destructive. */}
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {!armed ? (
              <button disabled={!composed} onClick={() => setArmed(true)}>review &amp; send…</button>
            ) : (
              <>
                <span className="dim">
                  send this {style} to <strong>{targetName}</strong>?
                </span>
                <button
                  disabled={send.isPending}
                  onClick={() =>
                    send.mutate({
                      title: title.trim(),
                      message: message.trim(),
                      style,
                      priority,
                      ...(galaxyId ? { galaxyId } : {}),
                      ...(toIso(expires) ? { expiresAt: toIso(expires)! } : {}),
                      ...(url.trim() ? { url: url.trim() } : {}),
                      ...(urlLabel.trim() ? { urlLabel: urlLabel.trim() } : {}),
                    })
                  }
                >
                  {send.isPending ? "sending…" : "BROADCAST"}
                </button>
                <button className="ghost" onClick={() => setArmed(false)}>cancel</button>
              </>
            )}
          </div>
          {send.error && <p className="error">{send.error.message}</p>}
          {lastSent !== null && <p className="ok">sent to {lastSent} galax{lastSent === 1 ? "y" : "ies"}.</p>}
        </div>
      </div>

      <div style={{ border: "1px solid #234023", borderRadius: 8, padding: 12, marginBottom: 20, maxWidth: 640 }}>
        <strong>⚡ QUICK SEND: VERSION UPDATE</strong>
        <p className="dim" style={{ marginTop: 4 }}>
          Lands as a toast with an Update Now button — web reloads the page, Android opens the
          Play Store. Info priority, expires after 72 hours.
        </p>
        <div style={{ marginTop: 8 }}>
          <input style={{ width: 140, display: "block", marginBottom: 8 }} placeholder="version (2.2.1)" value={qsVersion} onChange={(e) => qsEdit(setQsVersion)(e.target.value)} />
          <input style={{ width: "95%", display: "block", marginBottom: 8 }} placeholder="one-liner (optional — default asks players to update/refresh)" value={qsNotes} onChange={(e) => qsEdit(setQsNotes)(e.target.value)} />
          <select value={qsGalaxy} onChange={(e) => qsEdit(setQsGalaxy)(e.target.value)} style={{ display: "block", marginBottom: 8 }}>
            <option value="">all ACTIVE galaxies</option>
            {galaxyOptions.map((g: (typeof galaxyOptions)[number]) => (
              <option key={g.id} value={g.id}>{g.name} only</option>
            ))}
          </select>
          {/* Same two-step arm as Compose: this fans out to everyone too. */}
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {!qsArmed ? (
              <button disabled={!qsVersion.trim()} onClick={() => setQsArmed(true)}>review &amp; send…</button>
            ) : (
              <>
                <span className="dim">
                  toast "v{qsVersion.trim()} is live" to{" "}
                  <strong>{qsGalaxy ? (galaxyOptions.find((g: (typeof galaxyOptions)[number]) => g.id === qsGalaxy)?.name ?? qsGalaxy) : "EVERY active galaxy"}</strong>?
                </span>
                <button
                  disabled={quickSend.isPending}
                  onClick={() =>
                    quickSend.mutate({
                      title: `Version ${qsVersion.trim()} is live`,
                      message: qsNotes.trim() || "Update the app, or refresh your browser to get the latest.",
                      style: "toast",
                      priority: "info",
                      url: BROADCAST_UPDATE_URL,
                      urlLabel: "Update Now",
                      expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
                      ...(qsGalaxy ? { galaxyId: qsGalaxy } : {}),
                    })
                  }
                >
                  {quickSend.isPending ? "sending…" : "SEND TOAST"}
                </button>
                <button className="ghost" onClick={() => setQsArmed(false)}>cancel</button>
              </>
            )}
          </div>
          {quickSend.error && <p className="error">{quickSend.error.message}</p>}
          {qsSent !== null && <p className="ok">toasted {qsSent} galax{qsSent === 1 ? "y" : "ies"}.</p>}
        </div>
      </div>

      <h2>Recent broadcasts</h2>
      <div style={{ marginBottom: 12 }}>
        <select value={filterGalaxy} onChange={(e) => setFilterGalaxy(e.target.value)}>
          <option value="">all galaxies</option>
          {galaxyOptions.map((g: (typeof galaxyOptions)[number]) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>
      </div>
      {recent.error && <p className="error">{recent.error.message}</p>}
      {revoke.error && <p className="error">{revoke.error.message}</p>}
      {rows.length === 0 && !recent.isLoading && <p className="dim">Nothing broadcast yet.</p>}
      <table>
        <thead>
          <tr><th>when</th><th>galaxy</th><th>notice</th><th>style</th><th>state</th><th>acks</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="dim">{new Date(r.at).toLocaleString()}</td>
              <td className="dim">{r.galaxyId}</td>
              <td>
                <strong>{r.title}</strong>
                <div className="dim" style={{ maxWidth: 420 }}>{r.message}</div>
                {r.url && <div className="dim">🔗 {r.urlLabel ?? "Open Link"} → {r.url}</div>}
              </td>
              <td className="dim">{r.style} · {r.priority}</td>
              <td className={live(r) ? "ok" : "dim"}>
                {r.revokedAt
                  ? `revoked ${new Date(r.revokedAt).toLocaleString()}`
                  : r.expiresAt
                    ? `${live(r) ? "live until" : "expired"} ${new Date(r.expiresAt).toLocaleString()}`
                    : "live"}
              </td>
              <td className="dim">{r.dismissals}</td>
              <td>
                {live(r) && (
                  <button className="ghost" disabled={revoke.isPending} onClick={() => revoke.mutate({ broadcastId: r.id })}>
                    revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
