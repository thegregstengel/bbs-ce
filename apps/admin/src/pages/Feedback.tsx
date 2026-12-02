/**
 * Feedback + Communications — read what players wrote in-game and answer
 * them by admin mail; compose direct/galaxy/everyone blasts; watch read
 * receipts. The v1 dashboard's feedback screen, grown a reply button.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

export function Feedback() {
  const [tab, setTab] = useState<"new" | "responded" | "archived">("new");
  const list = trpc.admin.feedback.list.useQuery({ status: tab, limit: 100 });
  const sent = trpc.admin.mail.sent.useQuery({ limit: 50 });
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const utils = trpc.useUtils();
  const refresh = () => {
    void utils.admin.feedback.invalidate();
    void utils.admin.mail.invalidate();
  };

  const respond = trpc.admin.feedback.respond.useMutation({ onSuccess: refresh });
  const setStatus = trpc.admin.feedback.setStatus.useMutation({ onSuccess: refresh });
  const send = trpc.admin.mail.send.useMutation({
    onSuccess: (r) => {
      refresh();
      setComposeSubject("");
      setComposeBody("");
      setLastSent(r.sent);
    },
  });

  const [replies, setReplies] = useState<Record<string, string>>({});
  const [audience, setAudience] = useState<"all" | "galaxy" | "captain">("all");
  const [audienceGalaxy, setAudienceGalaxy] = useState("");
  const [captainQuery, setCaptainQuery] = useState("");
  const [captainUserId, setCaptainUserId] = useState("");
  const [captainHandle, setCaptainHandle] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [lastSent, setLastSent] = useState<number | null>(null);

  const captains = trpc.admin.players.find.useQuery({ query: captainQuery }, { enabled: audience === "captain" && captainQuery.trim().length >= 2 });
  const captainRows = captains.data ?? [];

  type Item = NonNullable<typeof list.data>[number];
  const rows: Item[] = list.data ?? [];
  const canSend =
    composeSubject.trim() &&
    composeBody.trim() &&
    (audience === "all" || (audience === "galaxy" && audienceGalaxy) || (audience === "captain" && captainUserId));

  return (
    <>
      <h1>Feedback &amp; Communications</h1>

      <h2>Player feedback</h2>
      <div style={{ marginBottom: 12 }}>
        {(["new", "responded", "archived"] as const).map((t) => (
          <button key={t} className={tab === t ? "" : "ghost"} onClick={() => setTab(t)} style={{ marginRight: 8 }}>
            {t}
          </button>
        ))}
      </div>
      {list.error && <p className="error">{list.error.message}</p>}
      {rows.length === 0 && !list.isLoading && <p className="dim">No {tab} feedback. {tab === "new" ? "The players are content (or quiet)." : ""}</p>}
      {rows.map((f) => (
        <div key={f.id} style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
          <div className="dim">
            <strong style={{ color: "inherit" }}>{f.handle ?? f.userId.slice(0, 8)}</strong> · {new Date(f.at).toLocaleString()}
            {f.galaxyId ? ` · galaxy ${f.galaxyId}` : ""} {f.platform ? ` · ${f.platform} ${f.appVersion ?? ""}` : ""}
          </div>
          <p style={{ margin: "8px 0" }}>“{f.body}”</p>
          {tab === "new" && (
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
              <textarea
                style={{ width: 420, minHeight: 60 }}
                placeholder="reply — lands in their Communications inbox"
                value={replies[f.id] ?? ""}
                onChange={(e) => setReplies({ ...replies, [f.id]: e.target.value })}
              />
              <button
                disabled={!(replies[f.id] ?? "").trim() || respond.isPending}
                onClick={() => respond.mutate({ feedbackId: f.id, body: replies[f.id]!.trim() })}
              >
                send reply
              </button>
              <button className="ghost" disabled={setStatus.isPending} onClick={() => setStatus.mutate({ feedbackId: f.id, status: "archived" })}>
                archive
              </button>
            </div>
          )}
          {tab !== "new" && (
            <p className="dim">
              {f.status}{f.respondedBy ? ` by ${f.respondedBy.slice(0, 8)}` : ""} ·{" "}
              <a onClick={() => setStatus.mutate({ feedbackId: f.id, status: "new" })}>reopen</a>
            </p>
          )}
        </div>
      ))}

      <h2>Send mail</h2>
      <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
          <select value={audience} onChange={(e) => setAudience(e.target.value as typeof audience)}>
            <option value="all">everyone</option>
            <option value="galaxy">a galaxy's active players</option>
            <option value="captain">one captain</option>
          </select>
          {audience === "galaxy" && (
            <select value={audienceGalaxy} onChange={(e) => setAudienceGalaxy(e.target.value)}>
              <option value="">— galaxy —</option>
              {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
                <option key={g.id} value={g.id}>{g.name} ({g.activePlayers} active)</option>
              ))}
            </select>
          )}
          {audience === "captain" && !captainUserId && (
            <>
              <input style={{ width: 180 }} placeholder="find captain (2+ chars)" value={captainQuery} onChange={(e) => setCaptainQuery(e.target.value)} />
              {captainRows.slice(0, 5).map((p: (typeof captainRows)[number]) => (
                <button
                  key={p.id}
                  className="ghost"
                  onClick={() => {
                    setCaptainUserId(p.userId);
                    setCaptainHandle(p.handle);
                    setCaptainQuery("");
                  }}
                >
                  {p.handle} <span className="dim">({p.galaxyId ?? "no galaxy"})</span>
                </button>
              ))}
              {captainQuery.trim().length >= 2 && captainRows.length === 0 && !captains.isLoading && (
                <span className="dim">no captains match</span>
              )}
            </>
          )}
          {audience === "captain" && captainUserId && (
            <span>
              ✉ sending to <strong>{captainHandle}</strong>{" "}
              <button className="ghost" onClick={() => { setCaptainUserId(""); setCaptainHandle(""); }}>change</button>
            </span>
          )}
        </div>
        <input style={{ width: 420, display: "block", marginBottom: 8 }} placeholder="subject" value={composeSubject} onChange={(e) => setComposeSubject(e.target.value)} />
        <textarea style={{ width: 420, minHeight: 80, display: "block", marginBottom: 8 }} placeholder="message" value={composeBody} onChange={(e) => setComposeBody(e.target.value)} />
        <button disabled={!canSend || send.isPending} onClick={() => send.mutate({
          subject: composeSubject.trim(),
          body: composeBody.trim(),
          ...(audience === "galaxy" ? { galaxyId: audienceGalaxy } : {}),
          ...(audience === "captain" ? { toUserId: captainUserId } : {}),
        })}>
          {send.isPending ? "sending…" : "send"}
        </button>
        {send.error && <p className="error">{send.error.message}</p>}
        {lastSent !== null && <p className="dim">delivered to {lastSent} inbox{lastSent === 1 ? "" : "es"}.</p>}
      </div>

      <h2>Sent — read receipts</h2>
      <table>
        <thead>
          <tr><th>when</th><th>subject</th><th>audience</th><th>read</th><th>deleted</th></tr>
        </thead>
        <tbody>
          {(sent.data ?? []).map((m: NonNullable<typeof sent.data>[number]) => (
            <tr key={m.key}>
              <td className="dim">{new Date(m.at).toLocaleString()}</td>
              <td>{m.feedbackReply ? "↩ " : ""}{m.subject}</td>
              <td className="dim">{m.recipients === 1 ? "1 captain" : `${m.recipients} captains`}</td>
              <td className={m.reads === m.recipients ? "ok" : ""}>{m.reads}/{m.recipients}</td>
              <td className="dim">{m.deletes || ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
