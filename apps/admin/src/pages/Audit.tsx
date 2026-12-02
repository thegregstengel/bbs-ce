/** The audit trail — every admin mutation, no exceptions. */
import { useState } from "react";
import { trpc } from "../trpc.js";

export function Audit() {
  const [action, setAction] = useState("");
  const audit = trpc.admin.audit.list.useQuery({ limit: 100, ...(action ? { action } : {}) });

  return (
    <>
      <h1>Audit log</h1>
      <div style={{ maxWidth: 320, marginBottom: 12 }}>
        <input placeholder="filter by action (e.g. config.set)" value={action} onChange={(e) => setAction(e.target.value)} />
      </div>
      {audit.error && <p className="error">{audit.error.message}</p>}
      <table>
        <thead>
          <tr><th>when</th><th>actor</th><th>action</th><th>target</th></tr>
        </thead>
        <tbody>
          {(audit.data ?? []).map((row, i) => (
            <tr key={i}>
              <td className="dim">{new Date(row.createdAt).toLocaleString()}</td>
              <td>{row.actorUserId}</td>
              <td>{row.action}</td>
              <td className="dim">{row.targetKind}/{row.targetId}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
