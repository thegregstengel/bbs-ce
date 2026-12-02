/**
 * The player desk — support's whole surface in one page (v1→v2 gap #11–#15).
 *
 *  · ROSTER: who is in a galaxy right now, sortable by idle time (the "who's
 *    stuck / who do I contact" list that used to mean psql).
 *  · SEARCH: the handle-prefix lookup, unchanged.
 *  · DOSSIER: one round trip that answers "player says X is broken" — email,
 *    stats, hulls with their upgrades and cargo, planets, head money both
 *    ways, insignia, corp, live bans.
 *  · REMEDIES: force-leave, reset, delete account. All three are destructive,
 *    so each arms with the name-typed confirm the console uses for a nuke,
 *    and every one lands in the audit trail server-side.
 *
 * The insignia inspector still lives here: season flex is earn-only in game,
 * but the console can grant/revoke against the one-copy registry (event
 * make-goods, moderation).
 */
import { useState } from "react";
import { trpc } from "../trpc.js";
import type { LogFilter } from "./Logs.js";

const n = (v: number | null | undefined) => (v ?? 0).toLocaleString();

/** "3h ago" / "12d ago" — idle time is the whole point of the roster. */
function ago(iso: string | null): string {
  if (!iso) return "never";
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function InsigniaPanel({ playerId }: { playerId: string }) {
  const registry = trpc.admin.insignia.registry.useQuery();
  const list = trpc.admin.insignia.list.useQuery({ playerId });
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.insignia.list.invalidate({ playerId });

  const grant = trpc.admin.insignia.grant.useMutation({ onSuccess: refresh });
  const revoke = trpc.admin.insignia.revoke.useMutation({ onSuccess: refresh });

  const [grantKey, setGrantKey] = useState("");
  const [grantLabel, setGrantLabel] = useState("");
  const [revokeArm, setRevokeArm] = useState<string | null>(null);

  const defs = registry.data ?? [];
  const selected = defs.find((d) => d.key === grantKey);
  const held = list.data ?? [];

  return (
    <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, margin: "4px 0 12px" }}>
      {(grant.error || revoke.error) && <p className="error">{(grant.error ?? revoke.error)!.message}</p>}
      {list.isLoading && <p className="dim">loading insignia…</p>}
      {!list.isLoading && held.length === 0 && <p className="dim">No insignia this season.</p>}
      {held.length > 0 && (
        <table>
          <thead>
            <tr><th>label</th><th>slot</th><th>key</th><th>granted</th><th></th></tr>
          </thead>
          <tbody>
            {held.map((i: (typeof held)[number]) => (
              <tr key={i.key}>
                <td>
                  <strong>{i.label}</strong>
                  {defs.find((d) => d.key === i.key)?.permanent && <span style={{ color: "#ffd54a" }}> · 🌠 permanent</span>}
                  {i.spentAt && <span className="dim"> · spent</span>}
                </td>
                <td className="dim">{i.slot}</td>
                <td className="dim">{i.key}</td>
                <td className="dim">{new Date(i.grantedAt).toLocaleDateString()} · {i.grantedBy}</td>
                <td>
                  {revokeArm === i.key ? (
                    <>
                      <button className="danger" disabled={revoke.isPending} onClick={() => { revoke.mutate({ playerId, key: i.key }); setRevokeArm(null); }}>
                        confirm
                      </button>{" "}
                      <button className="ghost" onClick={() => setRevokeArm(null)}>cancel</button>
                    </>
                  ) : (
                    <button className="ghost" onClick={() => setRevokeArm(i.key)}>revoke</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
        <select value={grantKey} onChange={(e) => { setGrantKey(e.target.value); setGrantLabel(""); }}>
          <option value="">— grant insignia —</option>
          {defs.map((d: (typeof defs)[number]) => (
            <option key={d.key} value={d.key}>
              {d.label} · {d.slot}{d.dynamic ? " (dynamic)" : ""}{d.permanent ? " (permanent — every season)" : ""}
            </option>
          ))}
        </select>
        {selected?.dynamic && (
          <input
            style={{ width: 200 }}
            placeholder="resolved label (required)"
            value={grantLabel}
            onChange={(e) => setGrantLabel(e.target.value)}
          />
        )}
        <button
          disabled={!grantKey || (selected?.dynamic ? !grantLabel.trim() : false) || grant.isPending}
          onClick={() => {
            grant.mutate({ playerId, key: grantKey, ...(grantLabel.trim() ? { label: grantLabel.trim() } : {}) });
            setGrantKey("");
            setGrantLabel("");
          }}
        >
          grant
        </button>
        {selected && <span className="dim">{selected.earnedBy}</span>}
      </div>
    </div>
  );
}

/**
 * The three remedies. Each is name-confirmed (the server checks the same
 * thing — the button is a convenience, not the gate) and each spells out
 * what it costs, because between "do nothing" and "ban" an operator should
 * know exactly which door they are opening.
 */
function Remedies({ playerId, handle, active, onDone }: { playerId: string; handle: string; active: boolean; onDone: () => void }) {
  const [open, setOpen] = useState<"leave" | "reset" | "delete" | null>(null);
  const [confirmName, setConfirmName] = useState("");
  const [reason, setReason] = useState("");
  const [force, setForce] = useState(false);

  const close = () => { setOpen(null); setConfirmName(""); setReason(""); setForce(false); onDone(); };
  const forceLeave = trpc.admin.players.forceLeave.useMutation({ onSuccess: close });
  const reset = trpc.admin.players.reset.useMutation({ onSuccess: close });
  const del = trpc.admin.players.deleteAccount.useMutation({ onSuccess: close });
  const pending = forceLeave.isPending || reset.isPending || del.isPending;
  const err = forceLeave.error ?? reset.error ?? del.error;
  const armed = confirmName === handle && (open === "delete" || reason.trim().length > 0);

  const blurb = {
    leave:
      "Ends this enrollment the way the captain would themselves: season counters roll into lifetime stats, corp and fleet memberships detach, the galaxy feed says they left. The account keeps playing and may join the next season.",
    reset:
      "Re-seeds the season in place — starter hull, starting credits, level 1, sector 0. Planets are released, ordnance and beacons are swept, bounties both ways expire, goals and insignia go. Lifetime stats are PRESERVED and deliberately NOT credited with the wiped counters.",
    delete:
      "Removes the login and every PII field we hold, then deletes the Firebase account. Game history survives anonymized and the ban table keeps its uid (ban-evasion integrity). No undo — this is for a player who cannot log in and asked support to remove them.",
  }[open ?? "leave"];

  return (
    <div style={{ border: "1px solid #5c1a1a", borderRadius: 8, padding: 12, margin: "8px 0 12px" }}>
      <strong style={{ color: "var(--bad)" }}>Remedies</strong>
      <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button className={open === "leave" ? "" : "ghost"} disabled={!active} onClick={() => { setOpen(open === "leave" ? null : "leave"); setConfirmName(""); }}>
          force-leave season
        </button>
        <button className={open === "reset" ? "" : "ghost"} disabled={!active} onClick={() => { setOpen(open === "reset" ? null : "reset"); setConfirmName(""); }}>
          reset season state
        </button>
        <button className={open === "delete" ? "" : "ghost"} onClick={() => { setOpen(open === "delete" ? null : "delete"); setConfirmName(""); }}>
          delete account
        </button>
        {!active && <span className="dim">already left the season — only deletion applies</span>}
      </div>

      {open && (
        <div style={{ marginTop: 10 }}>
          <p className="dim" style={{ maxWidth: 660 }}>{blurb}</p>
          <input
            style={{ maxWidth: 420, display: "block", marginBottom: 8 }}
            placeholder={open === "delete" ? "reason (optional — audit trail)" : "reason (recorded in the audit trail)"}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          {open !== "delete" && (
            <label style={{ textTransform: "none", display: "flex", gap: 6, alignItems: "center", margin: "0 0 8px" }}>
              <input type="checkbox" style={{ width: "auto" }} checked={force} onChange={(e) => setForce(e.target.checked)} />
              force — dissolve the corp if this captain leads one with other members
            </label>
          )}
          <input
            style={{ maxWidth: 420, display: "block", marginBottom: 8 }}
            placeholder={`type "${handle}" to arm`}
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
          />
          <button
            className="danger"
            disabled={!armed || pending}
            onClick={() => {
              if (open === "leave") forceLeave.mutate({ playerId, reason: reason.trim(), confirmName, force });
              else if (open === "reset") reset.mutate({ playerId, reason: reason.trim(), confirmName, force });
              else del.mutate({ playerId, confirmName, ...(reason.trim() ? { reason: reason.trim() } : {}) });
            }}
          >
            {open === "leave" ? "FORCE-LEAVE" : open === "reset" ? "RESET" : "DELETE ACCOUNT"}
          </button>
        </div>
      )}
      {err && <p className="error">{err.message}</p>}
    </div>
  );
}

/** Everything we know about one captain — the support view, one round trip. */
function Dossier({ playerId, onViewLog }: { playerId: string; onViewLog?: (filter: LogFilter) => void }) {
  const q = trpc.admin.players.dossier.useQuery({ playerId });
  const utils = trpc.useUtils();
  const [showInsignia, setShowInsignia] = useState(false);

  if (q.error) return <p className="error">{q.error.message}</p>;
  if (!q.data) return <p className="dim">loading dossier…</p>;
  const d = q.data;

  const refresh = () => {
    void utils.admin.players.dossier.invalidate({ playerId });
    void utils.admin.players.roster.invalidate();
    void utils.admin.players.find.invalidate();
  };

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 14, margin: "4px 0 16px" }}>
      <h2 style={{ marginTop: 0 }}>
        {d.player.handle}{" "}
        <span className="dim">· {d.player.galaxyId} · {d.player.active ? "active" : "left the season"}</span>
      </h2>

      {d.bans.length > 0 && (
        <p className="error">
          BANNED —{" "}
          {d.bans
            .map((b: (typeof d.bans)[number]) => `${b.reason} (by ${b.createdBy}, ${b.expiresAt ? `until ${new Date(b.expiresAt).toLocaleDateString()}` : "permanent"})`)
            .join("; ")}
        </p>
      )}

      <div className="cards" style={{ marginBottom: 12 }}>
        <div className="card"><div className="label">credits</div><div className="value">{n(d.player.credits)}</div><div className="dim">bank {n(d.player.bankCredits)}</div></div>
        <div className="card"><div className="label">level</div><div className="value">{d.player.level}</div><div className="dim">{n(d.player.xp)} xp</div></div>
        <div className="card"><div className="label">turns</div><div className="value">{d.player.turns}/{d.player.maxTurns}</div><div className="dim">sector {d.player.sectorNumber}</div></div>
        <div className="card"><div className="label">alignment</div><div className="value">{d.player.alignment}</div><div className="dim">{d.corp ? `${d.corp.name} · ${d.corp.role}` : "no corp"}</div></div>
        <div className="card"><div className="label">last action</div><div className="value" style={{ fontSize: 16 }}>{ago(d.player.lastAction?.at ?? null)}</div><div className="dim">{d.player.lastAction?.action ?? "—"}</div></div>
      </div>

      <table style={{ marginBottom: 12 }}>
        <tbody>
          <tr><th>email</th><td>{d.account.email ?? <span className="dim">— (scrubbed or never set)</span>}</td><th>uid</th><td className="dim">{d.account.userId}</td></tr>
          <tr><th>display name</th><td>{d.account.displayName ?? "—"}</td><th>signed up</th><td className="dim">{d.account.createdAt ? new Date(d.account.createdAt).toLocaleString() : "—"}</td></tr>
          <tr><th>last seen</th><td className="dim">{d.account.lastSeenAt ? new Date(d.account.lastSeenAt).toLocaleString() : "—"}</td><th>client</th><td className="dim">{[d.account.lastPlatform, d.account.lastAppVersion, d.account.geo].filter(Boolean).join(" · ") || "—"}</td></tr>
          <tr><th>joined season</th><td className="dim">{new Date(d.player.joinedAt).toLocaleString()}</td><th>left</th><td className="dim">{d.player.leftAt ? new Date(d.player.leftAt).toLocaleString() : "—"}</td></tr>
        </tbody>
      </table>

      <h2>Ships ({d.ships.length})</h2>
      {d.ships.length === 0 && <p className="dim">No hulls — escape pod, or mid-reset.</p>}
      {d.ships.length > 0 && (
        <table>
          <thead><tr><th>class</th><th>name</th><th>shd/ftr/torp</th><th>hull</th><th>holds</th><th>upgrades + drives</th><th>cargo</th></tr></thead>
          <tbody>
            {d.ships.map((s: (typeof d.ships)[number]) => (
              <tr key={s.id}>
                <td>{s.classKey}{s.active && <span className="ok"> ●</span>}</td>
                <td>{s.name}</td>
                <td className="dim">{s.shields}/{s.fighters}/{s.torps}</td>
                <td className="dim">{s.hull}</td>
                <td className="dim">{s.holds}</td>
                <td className="dim" style={{ maxWidth: 260, wordBreak: "break-all" }}>{JSON.stringify(s.upgrades)}</td>
                <td className="dim">
                  {s.cargo.length === 0
                    ? "empty"
                    : s.cargo.map((c: (typeof s.cargo)[number]) => `${c.commodity}${c.contraband ? "*" : ""} ×${c.units}`).join(", ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Planets ({d.planets.length})</h2>
      {d.planets.length === 0 && <p className="dim">No holdings.</p>}
      {d.planets.length > 0 && (
        <table>
          <thead><tr><th>name</th><th>sector</th><th>type</th><th>pop</th><th>garrison</th><th>vault</th><th>structures</th></tr></thead>
          <tbody>
            {d.planets.map((p: (typeof d.planets)[number]) => (
              <tr key={p.id}>
                <td>{p.name}{p.isStarbase && <span className="dim"> · starbase</span>}</td>
                <td className="dim">{p.sectorNumber}</td>
                <td className="dim">{p.planetType}</td>
                <td className="dim">{n(p.population)}</td>
                <td className="dim">{n(p.garrison)}</td>
                <td className="dim">{n(p.vaultCredits)}</td>
                <td className="dim" style={{ maxWidth: 240, wordBreak: "break-all" }}>{JSON.stringify(p.structures)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Bounties</h2>
      <p className="dim">
        On their head:{" "}
        {d.bounties.onHead.length === 0
          ? "none"
          : d.bounties.onHead.map((b: (typeof d.bounties.onHead)[number]) => `${n(b.amount)} (${b.source}${b.postedBy ? ` via ${b.postedBy}` : ""})`).join(", ")}
        {" · "}posted by them:{" "}
        {d.bounties.posted.length === 0
          ? "none"
          : d.bounties.posted.map((b: (typeof d.bounties.posted)[number]) => `${n(b.amount)} on ${b.target}`).join(", ")}
        {" · "}unredeemed claims: {d.bounties.unredeemedClaims.length}
      </p>

      <h2>Season stats</h2>
      <p className="dim" style={{ wordBreak: "break-all" }}>{JSON.stringify(d.player.stats)}</p>
      <h2>Lifetime (survives a reset)</h2>
      <p className="dim" style={{ wordBreak: "break-all" }}>{JSON.stringify(d.account.lifetimeStats)}</p>

      <div style={{ display: "flex", gap: 8, margin: "12px 0", flexWrap: "wrap" }}>
        <button className={showInsignia ? "" : "ghost"} onClick={() => setShowInsignia(!showInsignia)}>
          insignia ({d.insignia.length})
        </button>
        {onViewLog && <button className="ghost" onClick={() => onViewLog({ playerId, galaxyId: d.player.galaxyId })}>log</button>}
      </div>
      {showInsignia && <InsigniaPanel playerId={playerId} />}

      <Remedies playerId={playerId} handle={d.player.handle} active={d.player.active} onDone={refresh} />
    </div>
  );
}

const SORTS = [
  { value: "idle", label: "most idle first" },
  { value: "lastActive", label: "most recent first" },
  { value: "joined", label: "newest joins" },
  { value: "credits", label: "richest" },
  { value: "level", label: "highest level" },
  { value: "xp", label: "most xp" },
  { value: "handle", label: "name" },
] as const;

const PAGE = 100;

/** Season roster: who is in this galaxy, and who stopped playing. */
function Roster({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const [sort, setSort] = useState<(typeof SORTS)[number]["value"]>("idle");
  const [includeLeft, setIncludeLeft] = useState(false);
  const [cursor, setCursor] = useState(0);

  const roster = trpc.admin.players.roster.useQuery(
    { galaxyId, sort, includeLeft, cursor, limit: PAGE },
    { enabled: galaxyId !== "" }
  );

  const s = roster.data?.season;
  const rows = roster.data?.players ?? [];

  return (
    <>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
        <select style={{ width: "auto" }} value={galaxyId} onChange={(e) => { setGalaxyId(e.target.value); setCursor(0); onSelect(null); }}>
          <option value="">— galaxy —</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>{g.name} · {g.status}</option>
          ))}
        </select>
        <select style={{ width: "auto" }} value={sort} onChange={(e) => { setSort(e.target.value as typeof sort); setCursor(0); }}>
          {SORTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <label style={{ textTransform: "none", display: "flex", gap: 6, alignItems: "center", margin: 0 }}>
          <input type="checkbox" style={{ width: "auto" }} checked={includeLeft} onChange={(e) => { setIncludeLeft(e.target.checked); setCursor(0); }} />
          include departed
        </label>
      </div>

      {roster.error && <p className="error">{roster.error.message}</p>}
      {s && (
        <div className="cards" style={{ marginBottom: 12 }}>
          <div className="card"><div className="label">captains</div><div className="value">{s.playerCount}{s.maxPlayers ? ` / ${s.maxPlayers}` : ""}</div><div className="dim">{s.everJoined} ever joined</div></div>
          <div className="card"><div className="label">season</div><div className="value" style={{ fontSize: 16 }}>{s.name}</div><div className="dim">{s.status ?? s.galaxyStatus}</div></div>
          <div className="card"><div className="label">days remaining</div><div className="value">{s.daysRemaining ?? "—"}</div><div className="dim">{s.endAt ? new Date(s.endAt).toLocaleDateString() : "no end set"}</div></div>
          <div className="card"><div className="label">sectors</div><div className="value">{n(s.sectorCount)}</div></div>
        </div>
      )}

      {galaxyId && rows.length === 0 && !roster.isLoading && <p className="dim">Nobody here.</p>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr><th>handle</th><th>lvl</th><th>xp</th><th>credits</th><th>align</th><th>k/d</th><th>turns</th><th>sector</th><th>corp</th><th>last seen</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((p: (typeof rows)[number]) => (
              <tr key={p.id} className="clickable" onClick={() => onSelect(selected === p.id ? null : p.id)}>
                <td>{p.handle}{!p.active && <span className="dim"> · left</span>}</td>
                <td>{p.level}</td>
                <td className="dim">{n(p.xp)}</td>
                <td>{n(p.credits)}<span className="dim"> +{n(p.bankCredits)}</span></td>
                <td className="dim">{p.alignment}</td>
                <td className="dim">{p.kills}/{p.deaths}</td>
                <td className="dim">{p.turns}/{p.maxTurns}</td>
                <td className="dim">{p.sectorNumber}</td>
                <td className="dim">{p.corpName ?? "—"}</td>
                <td className={p.lastActiveAt && Date.now() - new Date(p.lastActiveAt).getTime() < 86_400_000 ? "ok" : "dim"}>{ago(p.lastActiveAt)}</td>
                <td><button className="ghost" onClick={(e) => { e.stopPropagation(); onSelect(selected === p.id ? null : p.id); }}>dossier</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(cursor > 0 || roster.data?.nextCursor) && (
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button className="ghost" disabled={cursor === 0} onClick={() => setCursor(Math.max(0, cursor - PAGE))}>← previous</button>
          <button className="ghost" disabled={!roster.data?.nextCursor} onClick={() => setCursor(roster.data!.nextCursor!)}>next →</button>
        </div>
      )}
    </>
  );
}

/** Handle-prefix lookup across galaxies — the "a player emailed us" entry point. */
function Search({ selected, onSelect }: { selected: string | null; onSelect: (id: string | null) => void }) {
  const [query, setQuery] = useState("");
  const find = trpc.admin.players.find.useQuery({ query }, { enabled: query.trim().length >= 2 });
  const rows = find.data ?? [];

  return (
    <>
      <div style={{ maxWidth: 320, marginBottom: 12 }}>
        <input placeholder="handle prefix (2+ chars)" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {find.error && <p className="error">{find.error.message}</p>}
      {query.trim().length >= 2 && rows.length === 0 && !find.isLoading && <p className="dim">No captains match.</p>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr><th>handle</th><th>galaxy</th><th>lvl</th><th>credits</th><th>bank</th><th>turns</th><th>sector</th><th>status</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((p: (typeof rows)[number]) => (
              <tr key={p.id} className="clickable" onClick={() => onSelect(selected === p.id ? null : p.id)}>
                <td>{p.handle}</td>
                <td className="dim">{p.galaxyId}</td>
                <td>{p.level}</td>
                <td>{n(p.credits)}</td>
                <td className="dim">{n(p.bankCredits)}</td>
                <td>{p.turns}</td>
                <td className="dim">{p.sectorNumber}</td>
                <td className={p.active ? "ok" : "dim"}>{p.active ? "active" : `left ${p.leftAt ? new Date(p.leftAt).toLocaleDateString() : ""}`}</td>
                <td><button className="ghost" onClick={(e) => { e.stopPropagation(); onSelect(selected === p.id ? null : p.id); }}>dossier</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

export function Players({ onViewLog }: { onViewLog?: (filter: LogFilter) => void }) {
  const [tab, setTab] = useState<"roster" | "search">("roster");
  const [selected, setSelected] = useState<string | null>(null);

  return (
    <>
      <h1>Players</h1>
      <p className="dim">
        The roster answers "who is playing and who went quiet"; the dossier answers "the player says X is broken".
        Force-leave, reset and delete are the three remedies between doing nothing and a ban — each is
        name-confirmed and audited.
      </p>
      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <button className={tab === "roster" ? "" : "ghost"} onClick={() => setTab("roster")}>season roster</button>
        <button className={tab === "search" ? "" : "ghost"} onClick={() => setTab("search")}>search</button>
      </div>

      {selected && <Dossier playerId={selected} {...(onViewLog ? { onViewLog } : {})} />}

      {tab === "roster" ? <Roster selected={selected} onSelect={setSelected} /> : <Search selected={selected} onSelect={setSelected} />}
    </>
  );
}
