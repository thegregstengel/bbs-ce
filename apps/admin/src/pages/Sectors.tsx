/**
 * Sector inspector — pick a galaxy + sector, see everything in it, manage it.
 * Every mutation is audited server-side (S1.8 guardrail); destructive actions
 * are armed by typing, matching the Moderation pattern.
 */
import { useState } from "react";
import { trpc } from "../trpc.js";
import type { LogFilter } from "./Logs.js";

export function Sectors({ onViewLog }: { onViewLog?: (filter: LogFilter) => void }) {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  const [galaxyId, setGalaxyId] = useState("");
  const [sectorInput, setSectorInput] = useState("0");
  const [target, setTarget] = useState<{ galaxyId: string; sectorNumber: number } | null>(null);

  const inspect = trpc.admin.sectors.inspect.useQuery(target!, { enabled: target !== null });
  const utils = trpc.useUtils();
  const refresh = () => void utils.admin.sectors.inspect.invalidate();

  const updateSector = trpc.admin.sectors.updateSector.useMutation({ onSuccess: refresh });
  const updatePort = trpc.admin.sectors.updatePort.useMutation({ onSuccess: refresh });
  const setStock = trpc.admin.sectors.setPortStock.useMutation({ onSuccess: refresh });
  const spawnNpc = trpc.admin.sectors.spawnNpc.useMutation({ onSuccess: refresh });
  const removeNpc = trpc.admin.sectors.removeNpc.useMutation({ onSuccess: refresh });
  const clearDeployables = trpc.admin.sectors.clearDeployables.useMutation({ onSuccess: refresh });
  const movePlayer = trpc.admin.sectors.movePlayer.useMutation({ onSuccess: refresh });
  const clearName = trpc.admin.sectors.clearSectorName.useMutation({ onSuccess: () => { setNameArm(""); refresh(); } });

  const [stockEdits, setStockEdits] = useState<Record<string, string>>({});
  const [npcType, setNpcType] = useState<"PIRATE" | "TRADER" | "PATROL">("PIRATE");
  const [npcTier, setNpcTier] = useState("1");
  const [npcName, setNpcName] = useState("");
  const [moveTargets, setMoveTargets] = useState<Record<string, string>>({});
  const [destroyArm, setDestroyArm] = useState<Record<string, string>>({});
  const [nameArm, setNameArm] = useState("");

  const go = () => {
    const n = Number(sectorInput);
    if (!galaxyId || !Number.isInteger(n) || n < 0) return;
    setTarget({ galaxyId, sectorNumber: n });
  };
  const jump = (n: number) => {
    setSectorInput(String(n));
    if (galaxyId) setTarget({ galaxyId, sectorNumber: n });
  };

  const d = inspect.data;
  type D = NonNullable<typeof inspect.data>;
  const anyError = [updateSector, updatePort, setStock, spawnNpc, removeNpc, clearDeployables, movePlayer, clearName].find((m) => m.error);

  return (
    <>
      <h1>Sectors</h1>
      <p className="dim">
        Everything in one sector, live from the world tables. Edits apply instantly — no deploy, no restock wait — and land in the audit log.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16 }}>
        <select value={galaxyId} onChange={(e) => setGalaxyId(e.target.value)}>
          <option value="">— galaxy —</option>
          {(galaxies.data ?? []).map((g: NonNullable<typeof galaxies.data>[number]) => (
            <option key={g.id} value={g.id}>
              {g.name} ({g.id}) · {g.status}
            </option>
          ))}
        </select>
        <input style={{ width: 90 }} value={sectorInput} onChange={(e) => setSectorInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && go()} placeholder="sector" />
        <button onClick={go} disabled={!galaxyId}>inspect</button>
      </div>

      {inspect.error && <p className="error">{inspect.error.message}</p>}
      {anyError && <p className="error">{anyError.error!.message}</p>}
      {inspect.isLoading && target && <p className="dim">scanning…</p>}

      {d && (
        <>
          <div style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
            <strong>Sector {d.sector.number}</strong>
            <span className="dim"> · region {d.sector.region} · grid ({d.sector.gridX},{d.sector.gridY})</span>
            {d.sector.playerName && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
                <span>
                  named <strong>“{d.sector.playerName}”</strong> <span className="dim">(cartographer's mark — clearing keeps the mark spent)</span>
                </span>
                <input
                  style={{ width: 160 }}
                  placeholder={`type "${d.sector.playerName}" to arm clear`}
                  value={nameArm}
                  onChange={(e) => setNameArm(e.target.value)}
                />
                <button
                  className="danger"
                  disabled={nameArm !== d.sector.playerName || clearName.isPending}
                  onClick={() => clearName.mutate({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number })}
                >
                  clear name
                </button>
              </div>
            )}
            <div style={{ display: "flex", gap: 12, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
              <label>
                territory{" "}
                <select
                  value={d.sector.territory}
                  onChange={(e) =>
                    updateSector.mutate({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number, patch: { territory: e.target.value as "federation" | "pirate" | "unincorporated" } })
                  }
                >
                  <option value="federation">federation</option>
                  <option value="pirate">pirate</option>
                  <option value="unincorporated">unincorporated</option>
                </select>
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={d.sector.safeZone}
                  onChange={(e) => updateSector.mutate({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number, patch: { safeZone: e.target.checked } })}
                />{" "}
                safe zone
              </label>
              <span className="dim">
                neighbors:{" "}
                {d.neighbors.map((n: number, i: number) => (
                  <span key={n}>
                    {i > 0 && ", "}
                    <a onClick={() => jump(n)}>{n}</a>
                  </span>
                ))}
              </span>
              {onViewLog && (
                <button className="ghost" onClick={() => onViewLog({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number })}>
                  sector log
                </button>
              )}
              {d.wormholes.length > 0 && (
                <span className="dim">
                  wormholes: {d.wormholes.map((w: D["wormholes"][number]) => `${w.fromSector}${w.bidirectional ? "↔" : "→"}${w.toSector}`).join(", ")}
                </span>
              )}
            </div>
          </div>

          <h2>Ports ({d.ports.length})</h2>
          {d.ports.map((p: D["ports"][number]) => (
            <div key={p.id} style={{ border: "1px solid #223", borderRadius: 8, padding: 12, marginBottom: 12 }}>
              <strong>{p.name}</strong>
              <span className="dim"> · {p.archetype}</span>
              {p.destroyed && <span className="error"> · DESTROYED</span>}
              {p.ownerCorpId && <span className="dim"> · held by corp {p.ownerCorpId}</span>}
              <span className="dim"> · garrison {p.garrison} (+{p.garrisonShields} shields)</span>
              {p.stock.length > 0 && (
                <table style={{ marginTop: 8 }}>
                  <thead>
                    <tr><th>commodity</th><th>side</th><th>stock / max</th><th>anchor buy/sell</th><th>set stock</th></tr>
                  </thead>
                  <tbody>
                    {p.stock.map((s: D["ports"][number]["stock"][number]) => {
                      const key = `${p.id}:${s.commodity}`;
                      return (
                        <tr key={key}>
                          <td>{s.commodity}</td>
                          <td className="dim">{s.sells ? "buys+sells" : "buys only"}</td>
                          <td>{s.stock.toLocaleString()} / {s.maxStock.toLocaleString()}</td>
                          <td className="dim">{s.anchorBuy} / {s.anchorSell}</td>
                          <td>
                            <input
                              style={{ width: 90 }}
                              placeholder={String(s.stock)}
                              value={stockEdits[key] ?? ""}
                              onChange={(e) => setStockEdits({ ...stockEdits, [key]: e.target.value })}
                            />{" "}
                            <button
                              disabled={setStock.isPending || !(stockEdits[key] ?? "").trim() || !Number.isInteger(Number(stockEdits[key]))}
                              onClick={() => {
                                setStock.mutate({ portId: p.id, commodity: s.commodity, stock: Number(stockEdits[key]) });
                                setStockEdits({ ...stockEdits, [key]: "" });
                              }}
                            >
                              apply
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 8, alignItems: "center", flexWrap: "wrap" }}>
                {onViewLog && (
                  <button className="ghost" onClick={() => onViewLog({ galaxyId: target!.galaxyId, targetKind: "port", targetId: p.id })}>
                    log
                  </button>
                )}
                {p.ownerCorpId && (
                  <button className="ghost" disabled={updatePort.isPending} onClick={() => updatePort.mutate({ portId: p.id, patch: { clearOwner: true } })}>
                    clear corp owner
                  </button>
                )}
                {p.destroyed ? (
                  <button disabled={updatePort.isPending} onClick={() => updatePort.mutate({ portId: p.id, patch: { destroyed: false } })}>
                    restore port
                  </button>
                ) : (
                  <>
                    <input
                      style={{ width: 200 }}
                      placeholder={`type "${p.name}" to arm destroy`}
                      value={destroyArm[p.id] ?? ""}
                      onChange={(e) => setDestroyArm({ ...destroyArm, [p.id]: e.target.value })}
                    />
                    <button
                      className="danger"
                      disabled={destroyArm[p.id] !== p.name || updatePort.isPending}
                      onClick={() => {
                        updatePort.mutate({ portId: p.id, patch: { destroyed: true } });
                        setDestroyArm({ ...destroyArm, [p.id]: "" });
                      }}
                    >
                      DESTROY
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}

          <h2>Planets ({d.planets.length})</h2>
          {d.planets.length > 0 && (
            <table style={{ marginBottom: 12 }}>
              <thead>
                <tr><th>name</th><th>type</th><th>owner</th><th>pop</th><th>garrison</th><th>starbase</th><th></th></tr>
              </thead>
              <tbody>
                {d.planets.map((p: D["planets"][number]) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td className="dim">{p.planetType}</td>
                    <td className="dim">{p.ownerPlayerId ?? "unclaimed"}</td>
                    <td>{p.population.toLocaleString()}</td>
                    <td>{p.garrison}</td>
                    <td>{p.isStarbase ? "★" : ""}</td>
                    <td>{onViewLog && <button className="ghost" onClick={() => onViewLog({ galaxyId: target!.galaxyId, targetKind: "planet", targetId: p.id })}>log</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2>NPCs ({d.npcs.length})</h2>
          {d.npcs.map((n: D["npcs"][number]) => (
            <div key={n.id} style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 6 }}>
              <span>
                {n.name} <span className="dim">· {n.npcType} T{n.tier} · {JSON.stringify(n.stats)}{n.bounty > 0 ? ` · bounty ${n.bounty.toLocaleString()}` : ""}</span>
              </span>
              <button className="danger" disabled={removeNpc.isPending} onClick={() => removeNpc.mutate({ npcId: n.id })}>
                remove
              </button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "8px 0 16px" }}>
            <select value={npcType} onChange={(e) => setNpcType(e.target.value as typeof npcType)}>
              <option value="PIRATE">PIRATE</option>
              <option value="TRADER">TRADER</option>
              <option value="PATROL">PATROL</option>
            </select>
            <select value={npcTier} onChange={(e) => setNpcTier(e.target.value)}>
              {["1", "2", "3", "4", "5"].map((t) => <option key={t} value={t}>tier {t}</option>)}
            </select>
            <input style={{ width: 160 }} placeholder="name (optional)" value={npcName} onChange={(e) => setNpcName(e.target.value)} />
            <button
              disabled={spawnNpc.isPending}
              onClick={() => {
                spawnNpc.mutate({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number, npcType, tier: Number(npcTier), ...(npcName.trim() ? { name: npcName.trim() } : {}) });
                setNpcName("");
              }}
            >
              spawn NPC
            </button>
          </div>

          <h2>Deployables ({d.deployables.length})</h2>
          {d.deployables.length > 0 && (
            <>
              <table style={{ marginBottom: 8 }}>
                <thead>
                  <tr><th>kind</th><th>qty</th><th>owner</th><th>expires</th></tr>
                </thead>
                <tbody>
                  {d.deployables.map((dep: D["deployables"][number]) => (
                    <tr key={dep.id}>
                      <td>{dep.kind}</td>
                      <td>{dep.quantity}</td>
                      <td className="dim">{dep.ownerPlayerId}</td>
                      <td className="dim">{dep.expiresAt ? new Date(dep.expiresAt).toLocaleString() : "never"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button
                className="danger"
                disabled={clearDeployables.isPending}
                onClick={() => clearDeployables.mutate({ galaxyId: target!.galaxyId, sectorNumber: d.sector.number })}
                style={{ marginBottom: 16 }}
              >
                CLEAR ALL DEPLOYABLES
              </button>
            </>
          )}

          {d.stations.length > 0 && (
            <>
              <h2>Stations ({d.stations.length})</h2>
              <p className="dim">{d.stations.map((s: D["stations"][number]) => `${s.stationType} L${s.level} (${s.shields} shields)`).join(" · ")}</p>
            </>
          )}
          {d.landmarks.length > 0 && (
            <>
              <h2>Landmarks</h2>
              <p className="dim">{d.landmarks.map((l: D["landmarks"][number]) => l.name).join(" · ")}</p>
            </>
          )}

          <h2>Players here ({d.players.length})</h2>
          {d.players.map((p: D["players"][number]) => (
            <div key={p.id} style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 6 }}>
              <span>
                {p.handle} <span className="dim">· lvl {p.level} · {p.credits.toLocaleString()} cr · {p.turns} turns{p.corpId ? " · corp" : ""}</span>
              </span>
              <input
                style={{ width: 90 }}
                placeholder="to sector"
                value={moveTargets[p.id] ?? ""}
                onChange={(e) => setMoveTargets({ ...moveTargets, [p.id]: e.target.value })}
              />
              {onViewLog && (
                <button className="ghost" onClick={() => onViewLog({ galaxyId: target!.galaxyId, playerId: p.id })}>
                  log
                </button>
              )}
              <button
                disabled={movePlayer.isPending || !Number.isInteger(Number(moveTargets[p.id])) || !(moveTargets[p.id] ?? "").trim()}
                onClick={() => {
                  movePlayer.mutate({ playerId: p.id, toSector: Number(moveTargets[p.id]) });
                  setMoveTargets({ ...moveTargets, [p.id]: "" });
                }}
              >
                move
              </button>
            </div>
          ))}
        </>
      )}
    </>
  );
}
