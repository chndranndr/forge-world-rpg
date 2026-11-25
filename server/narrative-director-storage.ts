import type { DatabaseSync } from "node:sqlite";
import {
  createInitialDirectorState,
  NARRATIVE_DIRECTOR_VERSION,
  parseNarrativeDirectorState,
  type DirectorRunTelemetry,
  type NarrativeDirectorState,
} from "../shared/narrative-director.js";
import type { NarrativeDirectorExport } from "../shared/types.js";

type SqlRow = Record<string, unknown>;

export function ensureNarrativeDirectorStorage(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS narrative_director_state (
      session_id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      state_json TEXT NOT NULL CHECK (json_valid(state_json)),
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS narrative_director_runs (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_request_id TEXT NOT NULL,
      trigger_reason TEXT NOT NULL CHECK (
        trigger_reason IN (
          'quest_transition',
          'major_world_change',
          'stagnation',
          'player_deviation',
          'routine_turn',
          'cooldown'
        )
      ),
      status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'skipped')),
      latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
      cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
      reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
      accepted_count INTEGER NOT NULL CHECK (accepted_count >= 0),
      rejected_count INTEGER NOT NULL CHECK (rejected_count >= 0),
      rejection_reasons_json TEXT NOT NULL CHECK (json_valid(rejection_reasons_json)),
      input_chars INTEGER CHECK (input_chars IS NULL OR input_chars >= 0),
      output_chars INTEGER CHECK (output_chars IS NULL OR output_chars >= 0),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS narrative_director_runs_by_session
      ON narrative_director_runs(session_id, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS narrative_director_runs_by_session_request
      ON narrative_director_runs(session_id, turn_request_id);
  `);
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(narrative_director_runs)").all() as SqlRow[]
    ).map((col) => String(col.name)),
  );
  if (!columns.has("input_chars")) {
    db.exec(
      "ALTER TABLE narrative_director_runs ADD COLUMN input_chars INTEGER CHECK (input_chars IS NULL OR input_chars >= 0)",
    );
  }
  if (!columns.has("output_chars")) {
    db.exec(
      "ALTER TABLE narrative_director_runs ADD COLUMN output_chars INTEGER CHECK (output_chars IS NULL OR output_chars >= 0)",
    );
  }
}

export function getNarrativeDirectorState(
  db: DatabaseSync,
  sessionId: string,
): NarrativeDirectorState {
  const row = db
    .prepare(
      "SELECT state_json FROM narrative_director_state WHERE session_id = ?",
    )
    .get(sessionId) as SqlRow | undefined;
  if (!row) return createInitialDirectorState(sessionId);
  return parseNarrativeDirectorState(
    JSON.parse(String(row.state_json)),
    sessionId,
  );
}

export function saveNarrativeDirectorState(
  db: DatabaseSync,
  state: NarrativeDirectorState,
  updatedAt = new Date().toISOString(),
): void {
  const validated = parseNarrativeDirectorState(state, state.sessionId);
  db.prepare(
    `INSERT INTO narrative_director_state (session_id, state_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       state_json = excluded.state_json,
       updated_at = excluded.updated_at`,
  ).run(validated.sessionId, JSON.stringify(validated), updatedAt);
}

export function recordNarrativeDirectorRun(
  db: DatabaseSync,
  run: DirectorRunTelemetry,
): void {
  db.prepare(
    `INSERT INTO narrative_director_runs (
      id, session_id, turn_request_id, trigger_reason, status, latency_ms,
      input_tokens, output_tokens, total_tokens, cached_input_tokens, reasoning_tokens,
      accepted_count, rejected_count, rejection_reasons_json, input_chars, output_chars, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, turn_request_id) DO NOTHING`,
  ).run(
    run.id,
    run.sessionId,
    run.turnRequestId,
    run.triggerReason,
    run.status,
    Math.max(0, Math.round(run.latencyMs)),
    run.inputTokens ?? null,
    run.outputTokens ?? null,
    run.totalTokens ?? null,
    run.cachedInputTokens ?? null,
    run.reasoningTokens ?? null,
    run.acceptedCount,
    run.rejectedCount,
    JSON.stringify(run.rejectionReasons),
    run.inputChars ?? null,
    run.outputChars ?? null,
    run.createdAt,
  );
}

export function listNarrativeDirectorRuns(
  db: DatabaseSync,
  sessionId: string,
  limit = 50,
): DirectorRunTelemetry[] {
  const rows = db
    .prepare(
      `SELECT * FROM narrative_director_runs
       WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(sessionId, Math.max(1, Math.min(200, limit))) as SqlRow[];
  return rows.map((row) => ({
    id: String(row.id),
    sessionId: String(row.session_id),
    turnRequestId: String(row.turn_request_id),
    triggerReason: String(
      row.trigger_reason,
    ) as DirectorRunTelemetry["triggerReason"],
    status: String(row.status) as DirectorRunTelemetry["status"],
    latencyMs: Number(row.latency_ms),
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
    cachedInputTokens:
      row.cached_input_tokens === null ? null : Number(row.cached_input_tokens),
    reasoningTokens:
      row.reasoning_tokens === null ? null : Number(row.reasoning_tokens),
    acceptedCount: Number(row.accepted_count),
    rejectedCount: Number(row.rejected_count),
    rejectionReasons: JSON.parse(
      String(row.rejection_reasons_json),
    ) as string[],
    ...(row.input_chars === null || row.input_chars === undefined
      ? {}
      : { inputChars: Number(row.input_chars) }),
    ...(row.output_chars === null || row.output_chars === undefined
      ? {}
      : { outputChars: Number(row.output_chars) }),
    createdAt: String(row.created_at),
  }));
}

export function exportNarrativeDirector(
  db: DatabaseSync,
  sessionId: string,
): NarrativeDirectorExport | undefined {
  const row = db
    .prepare(
      "SELECT state_json FROM narrative_director_state WHERE session_id = ?",
    )
    .get(sessionId) as SqlRow | undefined;
  if (!row) return undefined;
  const state = parseNarrativeDirectorState(
    JSON.parse(String(row.state_json)),
    sessionId,
  );
  if (
    state.arcs.length === 0 &&
    state.questCandidates.length === 0 &&
    state.trajectoryNote === undefined &&
    state.rejectedProposalsCount === 0 &&
    state.stagnationTurns === 0 &&
    state.lastEvaluatedTurn === 0 &&
    state.lastDirectorTurn === 0 &&
    state.lastDirectorRevision === 0
  ) {
    return undefined;
  }
  return {
    version: NARRATIVE_DIRECTOR_VERSION,
    state,
  };
}

export function importNarrativeDirector(
  db: DatabaseSync,
  sessionId: string,
  exported: NarrativeDirectorExport,
): void {
  const remapped: NarrativeDirectorState = {
    ...exported.state,
    sessionId,
  };
  saveNarrativeDirectorState(db, remapped);
}
