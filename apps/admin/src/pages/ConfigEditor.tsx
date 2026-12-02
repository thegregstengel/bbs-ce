/** Config editor — S1.7 underneath: versioned writes, NOTIFY propagation. */
import { useState } from "react";
import { trpc } from "../trpc.js";

export function ConfigEditor() {
  const list = trpc.admin.config.list.useQuery();
  const utils = trpc.useUtils();
  const [selected, setSelected] = useState<{ scope: string; key: string } | null>(null);
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  // Creating a row for a key that has NO row yet. Every loader falls back to
  // its shipped defaults, so an absent row is a valid (and common) state —
  // but a key that ships dark, like `corp_alignment`, can only be switched on
  // by writing its first row. Without this the console could edit config it
  // had no way to create.
  const [newScope, setNewScope] = useState("global");
  const [newKey, setNewKey] = useState("");

  const set = trpc.admin.config.set.useMutation({
    onSuccess: () => {
      void utils.admin.config.list.invalidate();
      setNote("");
    },
  });

  const rows = list.data ?? [];
  return (
    <>
      <h1>Config</h1>
      {list.error && <p className="error">{list.error.message}</p>}
      <p className="dim">
        Global rows are seed-owned (defaults evolve them). Tune per-season with a galaxy:&lt;id&gt; scope —
        overrides win and survive deploys. Writes propagate in NOTIFY latency.
      </p>
      <div style={{ display: "flex", gap: 8, alignItems: "center", margin: "8px 0" }}>
        <input placeholder="scope (global or galaxy:<id>)" value={newScope} onChange={(e) => setNewScope(e.target.value)} />
        <input placeholder="new key (e.g. corp_alignment)" value={newKey} onChange={(e) => setNewKey(e.target.value)} />
        <button
          disabled={!newKey.trim() || !newScope.trim()}
          onClick={() => {
            setSelected({ scope: newScope.trim(), key: newKey.trim() });
            setDraft("{}");
          }}
        >
          new row
        </button>
        <span className="dim">
          Unseeded keys fall back to their shipped defaults — write a row only to override them (see
          tools/config-payloads).
        </span>
      </div>
      <table>
        <thead>
          <tr><th>scope</th><th>key</th><th>v</th><th>updated by</th><th>note</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.scope}/${row.key}`}>
              <td className="dim">{row.scope}</td>
              <td>{row.key}</td>
              <td>{row.version}</td>
              <td className="dim">{row.updatedBy}</td>
              <td className="dim">{row.changeNote ?? ""}</td>
              <td>
                <button
                  onClick={() => {
                    setSelected({ scope: row.scope, key: row.key });
                    setDraft(JSON.stringify(row.value, null, 2));
                  }}
                >
                  edit
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {selected && (
        <>
          <h2>
            edit {selected.scope}/{selected.key}
          </h2>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
          <label>change note</label>
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="why this change" />
          <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
            <button
              disabled={set.isPending}
              onClick={() => {
                try {
                  set.mutate({
                    scope: selected.scope,
                    key: selected.key,
                    value: JSON.parse(draft),
                    ...(note ? { changeNote: note } : {}),
                  });
                } catch {
                  alert("value must be valid JSON");
                }
              }}
            >
              {set.isPending ? "saving…" : "save (version-bump + broadcast)"}
            </button>
            <button onClick={() => setSelected(null)}>close</button>
          </div>
          {set.error && <p className="error">{set.error.message}</p>}
          {set.data && <p className="ok">saved as v{set.data.version}</p>}
          <History scope={selected.scope} configKey={selected.key} onLoad={(value) => setDraft(JSON.stringify(value, null, 2))} />
        </>
      )}
    </>
  );
}

/** Version history for the selected key — load any version into the draft to revert (save = new version). */
function History({ scope, configKey, onLoad }: { scope: string; configKey: string; onLoad: (value: unknown) => void }) {
  const history = trpc.admin.config.history.useQuery({ scope, key: configKey });
  const rows = history.data ?? [];
  if (history.error) return <p className="error">{history.error.message}</p>;
  if (rows.length <= 1) return null;
  return (
    <>
      <h2>history</h2>
      <p className="dim">Loading an old version fills the draft — saving it writes a NEW version (nothing rewrites the past).</p>
      <table>
        <thead>
          <tr><th>v</th><th>when</th><th>by</th><th>note</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((h) => (
            <tr key={h.version}>
              <td>{h.version}</td>
              <td className="dim">{new Date(h.updatedAt).toLocaleString()}</td>
              <td className="dim">{h.updatedBy}</td>
              <td className="dim">{h.changeNote ?? ""}</td>
              <td><button onClick={() => onLoad(h.value)}>load into draft</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
