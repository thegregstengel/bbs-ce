/** Galaxy browser — click through to inspection + World Patches. */
import { trpc } from "../trpc.js";

export function Galaxies({ onOpen }: { onOpen: (id: string) => void }) {
  const galaxies = trpc.admin.galaxies.list.useQuery();
  if (galaxies.error) return <p className="error">{galaxies.error.message}</p>;

  return (
    <>
      <h1>Galaxies</h1>
      <table>
        <thead>
          <tr><th>id</th><th>name</th><th>status</th><th>sectors</th><th>season</th><th>players</th></tr>
        </thead>
        <tbody>
          {(galaxies.data ?? []).map((g) => (
            <tr key={g.id} className="clickable" onClick={() => onOpen(g.id)}>
              <td className="dim">{g.id}</td>
              <td>{g.name}</td>
              <td><span className={`badge ${g.status}`}>{g.status}</span></td>
              <td>{g.sectorCount}</td>
              <td>
                {g.seasonStatus ?? "—"}
                {g.seasonEndAt && <span className="dim"> · ends {new Date(g.seasonEndAt).toLocaleDateString()}</span>}
              </td>
              <td>{g.activePlayers}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
