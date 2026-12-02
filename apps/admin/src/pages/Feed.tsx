/**
 * Feed management — review every feed post (public + private lanes),
 * filter, delete (audited), bulk-delete a spam burst behind a dry run, pin
 * up to three notices to the top of a galaxy's feed, post admin
 * announcements, and QUICK SEND a "version X is live" update players can
 * tap. The v1 dashboard's feed tools on the outbox substrate.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

/** <input type="datetime-local"> → ISO, or undefined for a blank box. */
function toIso(local: string): string | undefined {
  if (!local) return undefined;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function Feed() {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const [eventType, setEventType] = useState("");
  const [filterPlayerId, setFilterPlayerId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [publicOnly, setPublicOnly] = useState(false);
  const [beforeId, setBeforeId] = useState<number | undefined>(undefined);

  // The filter the list PREVIEWS is the filter the bulk delete REMOVES —
  // one object, passed to both, so the count on screen is the truth.
  const uuidish = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(filterPlayerId.trim());
  const filter = {
    ...(galaxyId ? { galaxyId } : {}),
    ...(eventType.trim() ? { eventType: eventType.trim() } : {}),
    ...(uuidish ? { playerId: filterPlayerId.trim() } : {}),
    ...(toIso(from) ? { from: toIso(from)! } : {}),
    ...(toIso(to) ? { to: toIso(to)! } : {}),
    publicOnly,
  };

  const list = trpc.admin.feed.list.useQuery({
    ...filter,
    ...(beforeId ? { beforeId } : {}),
    limit: 100,
  });
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.feed.invalidate();
  const remove = trpc.admin.feed.delete.useMutation({ onSuccess: refresh });
  const bulk = trpc.admin.feed.deleteBulk.useMutation({ onSuccess: refresh });
  const pins = trpc.admin.feed.pins.useQuery({ galaxyId }, { enabled: !!galaxyId });
  const pin = trpc.admin.feed.pin.useMutation({ onSuccess: refresh });
  const unpin = trpc.admin.feed.unpin.useMutation({ onSuccess: refresh });
  const [bulkConfirm, setBulkConfirm] = useState("");
  const [confirmAll, setConfirmAll] = useState(false);
  const post = trpc.admin.feed.post.useMutation({ onSuccess: () => { refresh(); setPostTitle(""); setPostBody(""); } });

  const [postGalaxy, setPostGalaxy] = useState("");
  const [postTitle, setPostTitle] = useState("");
  const [postBody, setPostBody] = useState("");
  const [deleteArm, setDeleteArm] = useState<number | null>(null);

  // Reported player announcements — the review surface for the feed's
  // report button. Keyed by POST, not by report, with the reporter count.
  const [reportTab, setReportTab] = useState<"pending" | "resolved">("pending");
  const [announcementReason, setAnnouncementReason] = useState<Record<number, string>>({});
  const reported = trpc.admin.feed.reportedAnnouncements.useQuery({
    status: reportTab,
    ...(galaxyId ? { galaxyId } : {}),
    limit: 50,
  });
  const removeAnnouncement = trpc.admin.feed.deleteAnnouncement.useMutation({
    onSuccess: () => {
      refresh();
      void utils.admin.audit.invalidate();
    },
  });

  type Row = NonNullable<typeof list.data>["rows"][number];
  const rows: Row[] = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;
  const pinRows = pins.data?.pins ?? [];
  const maxPins = pins.data?.max ?? 3;
  const bulkGalaxy = (galaxies.data ?? []).find((g: NonNullable<typeof galaxies.data>[number]) => g.id === galaxyId);
  const narrowed = !!(filter.eventType || filter.playerId || filter.from || filter.to || publicOnly);
  type ReportedRow = NonNullable<typeof reported.data>[number];
  const reportedRows: ReportedRow[] = reported.data ?? [];
  const galaxyOptions = galaxies.data ?? [];

  return (
    <>
      <h1>Feed</h1>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 16 }}>
        <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, flex: "1 1 320px" }}>
          <strong>Post to feed</strong>
          <div style={{ marginTop: 8 }}>
            <select value={postGalaxy} onChange={(e) => setPostGalaxy(e.target.value)} style={{ display: "block", marginBottom: 8 }}>
              <option value="">— galaxy —</option>
              {galaxyOptions.map((g: (typeof galaxyOptions)[number]) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
            <input style={{ width: "95%", display: "block", marginBottom: 8 }} placeholder="title" value={postTitle} onChange={(e) => setPostTitle(e.target.value)} />
            <textarea style={{ width: "95%", minHeight: 60, display: "block", marginBottom: 8 }} placeholder="body (optional)" value={postBody} onChange={(e) => setPostBody(e.target.value)} />
            <button
              disabled={!postGalaxy || !postTitle.trim() || post.isPending}
              onClick={() => post.mutate({ galaxyId: postGalaxy, title: postTitle.trim(), body: postBody.trim() })}
            >
              post announcement
            </button>
            {post.error && <p className="error">{post.error.message}</p>}
          </div>
        </div>

        {/* The version-update quick send lives on the Broadcast desk because
            it fires a toast rather than a feed post. */}
      </div>

      <h2>Reported player announcements</h2>
      <p className="dim">
        One row per reported POST, newest and most-reported first. The author and body come from the
        report's frozen snapshot, so a case still names its author after the post is gone. Deleting
        takes the post out of every feed and resolves its open reports — audited. Ban the account over on Bans.
      </p>
      <div style={{ marginBottom: 12 }}>
        <button className={reportTab === "pending" ? "" : "ghost"} onClick={() => setReportTab("pending")}>pending</button>{" "}
        <button className={reportTab === "resolved" ? "" : "ghost"} onClick={() => setReportTab("resolved")}>resolved</button>
      </div>
      {reported.error && <p className="error">{reported.error.message}</p>}
      {removeAnnouncement.error && <p className="error">{removeAnnouncement.error.message}</p>}
      {reportedRows.length === 0 && !reported.isLoading && (
        <p className="dim">Nothing reported. The town crier behaves.</p>
      )}
      {reportedRows.map((r) => (
        <div key={r.eventId} style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
          <div className="dim">
            post #{r.eventId} · galaxy {r.galaxyId} · <strong>{r.reportCount} report{r.reportCount === 1 ? "" : "s"}</strong>
            {" · "}{r.stillPosted ? "still posted" : "already deleted"}
            {r.postedAt ? ` · posted ${new Date(r.postedAt).toLocaleString()}` : ""}
          </div>
          <p style={{ margin: "8px 0 4px" }}>
            <strong>{r.authorHandle ?? "unknown"}</strong>
            {r.authorPlayerId ? <span className="dim"> ({r.authorPlayerId})</span> : null}: “{r.body ?? "(no snapshot)"}”
          </p>
          <ul className="dim" style={{ margin: "0 0 8px" }}>
            {r.reasons.map((x: (typeof r.reasons)[number]) => (
              <li key={x.reportId}>#{x.reportId}: {x.reason}</li>
            ))}
          </ul>
          {reportTab === "pending" && r.stillPosted && (
            <div>
              <input
                placeholder="type a delete reason to arm"
                value={announcementReason[r.eventId] ?? ""}
                onChange={(e) => setAnnouncementReason({ ...announcementReason, [r.eventId]: e.target.value })}
              />{" "}
              <button
                className="danger"
                disabled={!(announcementReason[r.eventId] ?? "").trim() || removeAnnouncement.isPending}
                onClick={() => removeAnnouncement.mutate({ eventId: r.eventId, reason: announcementReason[r.eventId]!.trim() })}
              >
                DELETE ANNOUNCEMENT
              </button>
            </div>
          )}
        </div>
      ))}

      <h2>📌 Pinned</h2>
      <p className="dim">
        Up to {maxPins} posts held at the top of a galaxy's feed. Pin from the table below; players see the
        pinned card first on every hydrate, whether or not the post is still in their newest {100} rows.
      </p>
      {!galaxyId && <p className="dim">Pick a galaxy in the filter below to see and manage its pin board.</p>}
      {pin.error && <p className="error">{pin.error.message}</p>}
      {unpin.error && <p className="error">{unpin.error.message}</p>}
      {galaxyId && pinRows.length === 0 && !pins.isLoading && <p className="dim">Nothing pinned in this galaxy.</p>}
      {pinRows.map((p: (typeof pinRows)[number]) => (
        <div key={p.eventId} style={{ border: "1px solid #4a3a12", borderRadius: 8, padding: 12, marginBottom: 8 }}>
          <div className="dim">
            post #{p.eventId} · {p.eventType} · posted {new Date(p.at).toLocaleString()} · pinned{" "}
            {new Date(p.pinnedAt).toLocaleString()} by {p.pinnedBy}
          </div>
          <div className="dim" style={{ margin: "6px 0", overflow: "hidden", textOverflow: "ellipsis" }}>{JSON.stringify(p.payload)}</div>
          {p.note && <p style={{ margin: "0 0 6px" }}>note: {p.note}</p>}
          <button className="ghost" disabled={unpin.isPending} onClick={() => unpin.mutate({ eventId: p.eventId })}>unpin</button>
        </div>
      ))}

      <h2>All posts</h2>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        <select value={galaxyId} onChange={(e) => { setGalaxyId(e.target.value); setBeforeId(undefined); setBulkConfirm(""); }}>
          <option value="">all galaxies</option>
          {galaxyOptions.map((g: (typeof galaxyOptions)[number]) => (
            <option key={g.id} value={g.id}>{g.name}</option>
          ))}
        </select>
        <input style={{ width: 200 }} placeholder="event type (VersionUpdate…)" value={eventType} onChange={(e) => { setEventType(e.target.value); setBeforeId(undefined); }} />
        <input style={{ width: 300 }} placeholder="player id (uuid — private lane)" value={filterPlayerId} onChange={(e) => { setFilterPlayerId(e.target.value); setBeforeId(undefined); }} />
        <label>from <input type="datetime-local" value={from} onChange={(e) => { setFrom(e.target.value); setBeforeId(undefined); }} /></label>
        <label>to <input type="datetime-local" value={to} onChange={(e) => { setTo(e.target.value); setBeforeId(undefined); }} /></label>
        <label>
          <input type="checkbox" checked={publicOnly} onChange={(e) => { setPublicOnly(e.target.checked); setBeforeId(undefined); }} /> public only
        </label>
        {filterPlayerId.trim() && !uuidish && <span className="error">player id must be a uuid — ignoring it</span>}
      </div>
      <p className="dim">
        <strong>{total.toLocaleString()}</strong> post{total === 1 ? "" : "s"} match this filter
        {rows.length < total ? ` · showing ${rows.length}` : ""}
      </p>

      <div style={{ border: "1px solid #402323", borderRadius: 8, padding: 12, marginBottom: 16 }}>
        <strong>🧹 Bulk delete (the filter above)</strong>
        <p className="dim" style={{ marginTop: 4 }}>
          Deletes every post matching the filter, up to 250,000 per call — the tool for a spam burst. Dry run
          first: it counts without touching anything. The real call needs the galaxy NAME typed, and a
          filter narrower than "the whole galaxy" (or the extra confirm-all box). Pending reports against a
          deleted announcement resolve with it. Audited with the filter and the count.
        </p>
        {!galaxyId && <p className="dim">Pick a galaxy first — bulk delete is always galaxy-scoped.</p>}
        {galaxyId && bulkGalaxy && (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button
                disabled={bulk.isPending}
                onClick={() => bulk.mutate({ ...filter, galaxyId, dryRun: true })}
              >
                {bulk.isPending ? "counting…" : "dry run"}
              </button>
              {!narrowed && (
                <label>
                  <input type="checkbox" checked={confirmAll} onChange={(e) => setConfirmAll(e.target.checked)} /> yes, the ENTIRE galaxy feed
                </label>
              )}
              <input
                style={{ width: 220 }}
                placeholder={`type "${bulkGalaxy.name}" to arm`}
                value={bulkConfirm}
                onChange={(e) => setBulkConfirm(e.target.value)}
              />
              <button
                className="danger"
                disabled={bulkConfirm !== bulkGalaxy.name || (!narrowed && !confirmAll) || bulk.isPending}
                onClick={() => {
                  bulk.mutate({ ...filter, galaxyId, dryRun: false, confirmGalaxyName: bulkConfirm, confirmAll });
                  setBulkConfirm("");
                }}
              >
                DELETE MATCHING POSTS
              </button>
            </div>
            {bulk.error && <p className="error">{bulk.error.message}</p>}
            {bulk.data?.dryRun && <p className="dim">dry run: {bulk.data.matchCount.toLocaleString()} post(s) would be deleted.</p>}
            {bulk.data && !bulk.data.dryRun && (
              <p className="ok">
                deleted {bulk.data.deleted.toLocaleString()} post(s){bulk.data.reportsResolved > 0 ? `, resolved ${bulk.data.reportsResolved} report(s)` : ""}
                {bulk.data.capped ? " — capped, run it again to continue." : "."}
              </p>
            )}
          </>
        )}
      </div>

      {list.error && <p className="error">{list.error.message}</p>}
      {remove.error && <p className="error">{remove.error.message}</p>}
      <table>
        <thead>
          <tr><th>when</th><th>galaxy</th><th>type</th><th>lane</th><th>payload</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="dim">{new Date(r.at).toLocaleString()}</td>
              <td className="dim">{r.galaxyId}</td>
              <td>{r.pinned ? "📌 " : ""}{r.eventType}</td>
              <td className="dim">{r.private ? "private" : "public"}</td>
              <td className="dim" style={{ maxWidth: 380, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {JSON.stringify(r.payload)}
              </td>
              <td>
                {/* Only PUBLIC posts can be pinned — a pinned private row would
                    hold a notice at the top of exactly one player's feed. */}
                {!r.private &&
                  (r.pinned ? (
                    <button className="ghost" disabled={unpin.isPending} onClick={() => unpin.mutate({ eventId: r.id })}>unpin</button>
                  ) : (
                    <button className="ghost" disabled={pin.isPending} onClick={() => pin.mutate({ eventId: r.id })}>pin</button>
                  ))}{" "}
                {deleteArm === r.id ? (
                  <>
                    <button className="danger" disabled={remove.isPending} onClick={() => { remove.mutate({ eventId: r.id }); setDeleteArm(null); }}>
                      confirm
                    </button>{" "}
                    <button className="ghost" onClick={() => setDeleteArm(null)}>cancel</button>
                  </>
                ) : (
                  <button className="ghost" onClick={() => setDeleteArm(r.id)}>delete</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 100 && (
        <button style={{ marginTop: 8 }} onClick={() => setBeforeId(rows[rows.length - 1]!.id)}>older →</button>
      )}
      {beforeId && (
        <button className="ghost" style={{ marginTop: 8, marginLeft: 8 }} onClick={() => setBeforeId(undefined)}>⇤ newest</button>
      )}
    </>
  );
}
