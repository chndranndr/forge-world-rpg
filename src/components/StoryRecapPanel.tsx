import { useCallback, useEffect, useRef, useState } from "react";
import {
  getSessionDevTelemetry,
  getSessionRecap,
  type DevTelemetryEntry,
  type SessionRecap,
} from "../api";

interface StoryRecapPanelProps {
  sessionId: string;
  /** Revision of the loaded session; the recap reloads when it changes. */
  revision: number | null;
}

const DECISION_LABELS: Record<
  SessionRecap["decisions"][number]["kind"],
  string
> = {
  accepted: "Menerima",
  completed: "Menyelesaikan",
  failed: "Gagal dalam",
  abandoned: "Meninggalkan",
};

function formatTokens(value: number | null): string {
  return value === null ? "tidak diketahui" : value.toLocaleString("id-ID");
}

export default function StoryRecapPanel({
  sessionId,
  revision,
}: StoryRecapPanelProps) {
  const [recap, setRecap] = useState<SessionRecap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [telemetry, setTelemetry] = useState<DevTelemetryEntry[] | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const [loaded, devTelemetry] = await Promise.all([
        getSessionRecap(sessionId),
        getSessionDevTelemetry(sessionId).catch(() => null),
      ]);
      if (request !== requestRef.current) return;
      setRecap(loaded);
      setTelemetry(devTelemetry);
    } catch (cause) {
      if (request !== requestRef.current) return;
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : "Rekap cerita gagal dimuat.",
      );
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (revision === null) return;
    void load();
    return () => {
      requestRef.current++;
    };
  }, [load, revision]);

  const stale =
    recap !== null && revision !== null && recap.revision !== revision;

  return (
    <section className="notes-category" aria-label="Rekap cerita">
      <h3>Rekap</h3>
      {loading && <p role="status">Memuat rekap…</p>}
      {error && (
        <>
          <p className="error" role="alert">
            {error}
          </p>
          <button type="button" onClick={() => void load()}>
            Muat ulang rekap
          </button>
        </>
      )}
      {stale && !loading && (
        <>
          <p className="hint" role="status">
            Rekap belum sesuai dengan revisi sesi.
          </p>
          <button type="button" onClick={() => void load()}>
            Muat ulang rekap
          </button>
        </>
      )}
      {recap && !stale && (
        <>
          <h4>Ringkasan cerita</h4>
          {recap.summaries.length === 0 ? (
            <p className="hint">Belum ada ringkasan cerita.</p>
          ) : (
            <ol className="fact-list" aria-label="Ringkasan cerita">
              {recap.summaries.map((entry) => (
                <li
                  key={`${entry.fromSequence}-${entry.toSequence}`}
                  className="fact-row"
                >
                  {entry.summary}
                </li>
              ))}
            </ol>
          )}
          <h4>Keputusan penting</h4>
          {recap.decisions.length === 0 ? (
            <p className="hint">Belum ada keputusan misi.</p>
          ) : (
            <ol className="fact-list" aria-label="Keputusan penting">
              {recap.decisions.map((decision) => (
                <li
                  key={`${decision.sequence}-${decision.kind}-${decision.questId}`}
                  className="fact-row"
                >
                  {DECISION_LABELS[decision.kind]} misi{" "}
                  <strong>{decision.questTitle}</strong>
                </li>
              ))}
            </ol>
          )}
          <h4>Belum selesai</h4>
          {recap.unresolved.length === 0 ? (
            <p className="hint">Tidak ada objektif misi yang terbuka.</p>
          ) : (
            <ul className="fact-list" aria-label="Objektif terbuka">
              {recap.unresolved.map((thread, index) => (
                <li key={`${thread.questId}-${index}`} className="fact-row">
                  <strong>{thread.questTitle}</strong>: {thread.objective}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {telemetry && (
        <details className="dev-telemetry">
          <summary>Telemetri developer</summary>
          {telemetry.length === 0 ? (
            <p className="hint">Belum ada telemetri konteks.</p>
          ) : (
            <ul className="fact-list" aria-label="Telemetri konteks">
              {telemetry.map((entry) => (
                <li key={entry.requestId} className="fact-row">
                  <p>
                    <strong>{entry.requestId}</strong>:{" "}
                    {entry.contextChars.toLocaleString("id-ID")} karakter, ±
                    {entry.approximateTokens.toLocaleString("id-ID")} token (
                    {entry.tokenEstimateMethod}), {entry.toolCalls} tool,{" "}
                    {entry.repairs} repair, {entry.selectedLoreCount} lore
                  </p>
                  <p>
                    Model: {entry.usage.requests} request ({entry.usage.failed}{" "}
                    gagal, {entry.usage.repairs} repair), input{" "}
                    {formatTokens(entry.usage.inputTokens)}, output{" "}
                    {formatTokens(entry.usage.outputTokens)}, cached{" "}
                    {formatTokens(entry.usage.cachedInputTokens)}, reasoning{" "}
                    {formatTokens(entry.usage.reasoningTokens)}
                  </p>
                  {entry.omissions.length > 0 && (
                    <p className="hint">
                      Dipangkas: {entry.omissions.join(", ")}
                    </p>
                  )}
                  <table>
                    <caption>Ukuran section</caption>
                    <thead>
                      <tr>
                        <th scope="col">Section</th>
                        <th scope="col">Karakter</th>
                        <th scope="col">Item</th>
                        <th scope="col">Dipangkas</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(entry.sections).map(([name, section]) => (
                        <tr key={name}>
                          <th scope="row">{name}</th>
                          <td>{section.chars}</td>
                          <td>{section.count}</td>
                          <td>{section.omitted}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
    </section>
  );
}
