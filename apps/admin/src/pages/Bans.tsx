/**
 * Bans — the enforcement surface. Writing a row here does two things at once:
 * the game's playerProcedure refuses the account's very next call, and the
 * bans table trigger NOTIFYs `bbs_revocations`, which drops any live WS
 * stream on every instance within a round trip.
 *
 * Permanent bans (no expiry) are destructive and arm with the name-typed
 * confirm the console uses for a nuke; timed bans lapse on their own.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";

const DURATIONS = [
  { label: "permanent", hours: 0 },
  { label: "24 hours", hours: 24 },
  { label: "7 days", hours: 24 * 7 },
  { label: "30 days", hours: 24 * 30 },
] as const;

function expiryFor(hours: number): string | undefined {
  return hours === 0 ? undefined : new Date(Date.now() + hours * 3_600_000).toISOString();
}

/** Ban a captain found by handle — the common case (account scope, uid resolved server-side). */
function BanCaptain({ onDone }: { onDone: () => void }) {
  const [query, setQuery] = useState("");
  const [playerId, setPlayerId] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [hours, setHours] = useState<number>(0);
  const [confirmName, setConfirmName] = useState("");

  const find = trpc.admin.players.find.useQuery({ query }, { enabled: query.trim().length >= 2 });
  const ban = trpc.admin.bans.ban.useMutation({
    onSuccess: () => {
      setPlayerId("");
      setReason("");
      setNotes("");
      setConfirmName("");
      onDone();
    },
  });

  const found = find.data ?? [];
  const target = found.find((p: (typeof found)[number]) => p.id === playerId);
  const permanent = hours === 0;
  const armed = !!target && !!reason.trim() && (!permanent || confirmName === target.handle);

  return (
    <div style={{ border: "1px solid #5c1a1a", borderRadius: 8, padding: 12, flex: "1 1 380px" }}>
      <strong>Ban a captain</strong>
      <div style={{ marginTop: 8 }}>
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder="handle prefix (2+ chars)"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPlayerId("");
          }}
        />
        <select value={playerId} onChange={(e) => { setPlayerId(e.target.value); setConfirmName(""); }} style={{ display: "block", marginBottom: 8 }}>
          <option value="">— captain —</option>
          {found.map((p: (typeof found)[number]) => (
            <option key={p.id} value={p.id}>
              {p.handle} · {p.galaxyId} · lvl {p.level}
              {p.active ? "" : " (left)"}
            </option>
          ))}
        </select>
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder="reason (shown in the audit trail)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder="notes (optional)"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
        <select value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ display: "block", marginBottom: 8 }}>
          {DURATIONS.map((d) => (
            <option key={d.label} value={d.hours}>{d.label}</option>
          ))}
        </select>
        {permanent && target && (
          <input
            style={{ width: "95%", display: "block", marginBottom: 8 }}
            placeholder={`type "${target.handle}" to arm the permanent ban`}
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
          />
        )}
        <button
          className="danger"
          disabled={!armed || ban.isPending}
          onClick={() =>
            ban.mutate({
              playerId,
              scope: "account",
              reason: reason.trim(),
              ...(notes.trim() ? { notes: notes.trim() } : {}),
              ...(permanent ? { confirmName } : { expiresAt: expiryFor(hours)! }),
            })
          }
        >
          {permanent ? "BAN PERMANENTLY" : "ban"}
        </button>
        {ban.error && <p className="error">{ban.error.message}</p>}
        {ban.isSuccess && <p className="ok">Ban written — streams dropped, next call refused.</p>}
      </div>
    </div>
  );
}

/** Raw ban by uid / CIDR / device key — accounts that never joined a season, and machine scopes. */
function BanRaw({ onDone }: { onDone: () => void }) {
  const [scope, setScope] = useState<"account" | "ip" | "device">("ip");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [hours, setHours] = useState<number>(24 * 7);
  const [confirmName, setConfirmName] = useState("");

  const ban = trpc.admin.bans.ban.useMutation({
    onSuccess: () => {
      setValue("");
      setReason("");
      setConfirmName("");
      onDone();
    },
  });

  const permanent = hours === 0;
  const armed = !!value.trim() && !!reason.trim() && (!permanent || confirmName === value.trim());

  return (
    <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, flex: "1 1 320px" }}>
      <strong>Ban by value</strong>
      <p className="dim" style={{ margin: "4px 0 8px" }}>
        account = Firebase uid · ip = CIDR · device = device key. Only account bans cut live streams —
        ip/device name a machine, not a session.
      </p>
      <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)} style={{ display: "block", marginBottom: 8 }}>
        <option value="account">account (uid)</option>
        <option value="ip">ip (CIDR)</option>
        <option value="device">device (key)</option>
      </select>
      <input
        style={{ width: "95%", display: "block", marginBottom: 8 }}
        placeholder={scope === "account" ? "firebase uid" : scope === "ip" ? "203.0.113.4/32" : "device key"}
        value={value}
        onChange={(e) => { setValue(e.target.value); setConfirmName(""); }}
      />
      <input
        style={{ width: "95%", display: "block", marginBottom: 8 }}
        placeholder="reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <select value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ display: "block", marginBottom: 8 }}>
        {DURATIONS.map((d) => (
          <option key={d.label} value={d.hours}>{d.label}</option>
        ))}
      </select>
      {permanent && (
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder="retype the value to arm the permanent ban"
          value={confirmName}
          onChange={(e) => setConfirmName(e.target.value)}
        />
      )}
      <button
        className="danger"
        disabled={!armed || ban.isPending}
        onClick={() =>
          ban.mutate({
            scope,
            ...(scope === "account" ? { userId: value.trim() } : { value: value.trim() }),
            reason: reason.trim(),
            ...(permanent ? { confirmName } : { expiresAt: expiryFor(hours)! }),
          })
        }
      >
        {permanent ? "BAN PERMANENTLY" : "ban"}
      </button>
      {ban.error && <p className="error">{ban.error.message}</p>}
    </div>
  );
}

/**
 * Cohort ban — one uid per line, one reason, one audit row (2026-08-30,
 * born from the name.number@gmail signup-bot sweep). Permanent batches arm
 * with the COUNT-typed confirm (the bulk translation of the name-typed
 * doctrine); per-uid failures skip-and-report so one typo can't sink ten
 * good bans.
 */
function BanBulk({ onDone }: { onDone: () => void }) {
  const [uidText, setUidText] = useState("");
  const [reason, setReason] = useState("");
  const [hours, setHours] = useState<number>(0);
  const [confirmCount, setConfirmCount] = useState("");

  const bulk = trpc.admin.bans.banBulk.useMutation({ onSuccess: onDone });

  const uids = [...new Set(uidText.split(/\s+/).map((s) => s.trim()).filter(Boolean))];
  const permanent = hours === 0;
  const armed = uids.length > 0 && !!reason.trim() && (!permanent || Number(confirmCount) === uids.length);

  return (
    <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, flex: "1 1 320px" }}>
      <strong>Bulk ban (account uids)</strong>
      <p className="dim" style={{ margin: "4px 0 8px" }}>
        One uid per line — a bot cohort in one paste. Unknown / already-banned / self rows are
        skipped and reported, the rest are banned with one shared reason and one audit row.
      </p>
      <textarea
        style={{ width: "95%", minHeight: 100, display: "block", marginBottom: 8, fontFamily: "monospace" }}
        placeholder={"uid\nuid\nuid…"}
        value={uidText}
        onChange={(e) => { setUidText(e.target.value); setConfirmCount(""); }}
      />
      <p className="dim" style={{ marginTop: 0 }}>{uids.length} unique uid{uids.length === 1 ? "" : "s"}</p>
      <input
        style={{ width: "95%", display: "block", marginBottom: 8 }}
        placeholder="reason (shared by the whole batch)"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <select value={hours} onChange={(e) => setHours(Number(e.target.value))} style={{ display: "block", marginBottom: 8 }}>
        {DURATIONS.map((d) => (
          <option key={d.label} value={d.hours}>{d.label}</option>
        ))}
      </select>
      {permanent && (
        <input
          style={{ width: "95%", display: "block", marginBottom: 8 }}
          placeholder={`type ${uids.length || "the count"} to arm the permanent batch`}
          value={confirmCount}
          onChange={(e) => setConfirmCount(e.target.value)}
        />
      )}
      <button
        className="danger"
        disabled={!armed || bulk.isPending}
        onClick={() =>
          bulk.mutate({
            userIds: uids,
            reason: reason.trim(),
            ...(permanent ? { confirmCount: Number(confirmCount) } : { expiresAt: expiryFor(hours)! }),
          })
        }
      >
        {bulk.isPending ? "banning…" : permanent ? `BAN ${uids.length} PERMANENTLY` : `ban ${uids.length}`}
      </button>
      {bulk.error && <p className="error">{bulk.error.message}</p>}
      {bulk.data && (
        <div style={{ marginTop: 8 }}>
          <p className="ok">
            banned {bulk.data.banned.length} · skipped {bulk.data.skipped.length}
          </p>
          {bulk.data.skipped.map((s) => (
            <p key={s.value} className="dim" style={{ margin: 0, fontFamily: "monospace", fontSize: 12 }}>
              {s.value} — {s.reason.replaceAll("_", " ")}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

export function Bans() {
  const [status, setStatus] = useState<"active" | "inactive" | "all">("active");
  const [scope, setScope] = useState("");
  const [search, setSearch] = useState("");
  const [revokeArm, setRevokeArm] = useState<string | null>(null);

  const list = trpc.admin.bans.list.useQuery({
    status,
    ...(scope ? { scope: scope as "account" | "ip" | "device" } : {}),
    ...(search.trim() ? { value: search.trim() } : {}),
    limit: 200,
  });
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.bans.list.invalidate();
  const revoke = trpc.admin.bans.revoke.useMutation({ onSuccess: refresh });

  type Row = NonNullable<typeof list.data>[number];
  const rows: Row[] = list.data ?? [];

  return (
    <>
      <h1>Bans</h1>
      <p className="dim">
        A ban is enforced twice over: the API refuses the account's next call, and the table's revocation
        trigger drops every live subscription it holds. Revoking restores access on the next call.
        Every write here lands in the audit trail.
      </p>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 16 }}>
        <BanCaptain onDone={refresh} />
        <BanRaw onDone={refresh} />
        <BanBulk onDone={refresh} />
      </div>

      <div style={{ marginBottom: 12, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        {(["active", "inactive", "all"] as const).map((s) => (
          <button key={s} className={status === s ? "" : "ghost"} onClick={() => setStatus(s)}>{s}</button>
        ))}
        <select value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="">all scopes</option>
          <option value="account">account</option>
          <option value="ip">ip</option>
          <option value="device">device</option>
        </select>
        <input placeholder="value prefix" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {list.error && <p className="error">{list.error.message}</p>}
      {revoke.error && <p className="error">{revoke.error.message}</p>}
      {rows.length === 0 && !list.isLoading && <p className="dim">No bans match. The galaxy behaves.</p>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr><th>target</th><th>scope</th><th>reason</th><th>banned</th><th>expires</th><th>status</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td>
                  <strong>{b.displayName ?? b.value}</strong>
                  {b.displayName && <div className="dim">{b.value}</div>}
                </td>
                <td className="dim">{b.scope}</td>
                <td>
                  {b.reason}
                  {b.notes && <div className="dim">{b.notes}</div>}
                </td>
                <td className="dim">{new Date(b.createdAt).toLocaleString()} · {b.createdBy}</td>
                <td className="dim">{b.expiresAt ? new Date(b.expiresAt).toLocaleString() : "never"}</td>
                <td className={b.active ? "error" : "dim"}>
                  {b.active ? "ACTIVE" : b.revokedAt ? `revoked ${new Date(b.revokedAt).toLocaleDateString()}` : "expired"}
                </td>
                <td>
                  {b.active && (revokeArm === b.id ? (
                    <>
                      <button disabled={revoke.isPending} onClick={() => { revoke.mutate({ banId: b.id }); setRevokeArm(null); }}>
                        confirm lift
                      </button>{" "}
                      <button className="ghost" onClick={() => setRevokeArm(null)}>cancel</button>
                    </>
                  ) : (
                    <button className="ghost" onClick={() => setRevokeArm(b.id)}>revoke</button>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
