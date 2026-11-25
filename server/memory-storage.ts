import type { DatabaseSync } from "node:sqlite";
import {
  buildMemoryScopeKey,
  computeMemoryDigest,
  detectSupersededWorldNoteTarget,
  deterministicTreeNodeId,
  OPTMEM_SCHEMA_VERSION,
  OPTMEM_SUMMARY_VERSION,
  selectOptMemWakeCover,
  type EpisodicMemoryExport,
  type EpisodicMemoryNote,
  type MemoryCompressionSummary,
  type MemoryTreeNode,
  type MemoryWakeEntry,
  type MemoryZoomResult,
} from "../shared/optmem.js";

type SqlRow = Record<string, unknown>;

export interface MemoryCompressionRunRecord {
  id: string;
  sessionId: string;
  scopeKey: string;
  mode: "deterministic" | "llm";
  nodesMerged: number;
  inputChars: number;
  outputChars: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  latencyMs: number;
  status: "succeeded" | "failed";
  createdAt: string;
}

export interface MemoryRecallHit extends MemoryWakeEntry {
  score: number;
  superseded?: boolean;
}

export function ensureMemoryStorage(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_notes (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
      known_by_json TEXT NOT NULL CHECK (json_valid(known_by_json)),
      note_seq INTEGER NOT NULL CHECK (note_seq > 0),
      source_kind TEXT NOT NULL CHECK (
        source_kind IN ('quest_event', 'world_event', 'fact', 'message_turn', 'manual')
      ),
      source_event_id TEXT,
      source_from_seq INTEGER NOT NULL CHECK (source_from_seq >= 0),
      source_to_seq INTEGER NOT NULL CHECK (source_to_seq >= source_from_seq),
      source_message_ids_json TEXT NOT NULL CHECK (json_valid(source_message_ids_json)),
      salience INTEGER NOT NULL CHECK (salience >= 1 AND salience <= 10),
      category TEXT NOT NULL CHECK (
        category IN ('quest', 'decision', 'promise', 'reveal', 'relationship', 'world_change', 'fact', 'event')
      ),
      entity_ids_json TEXT NOT NULL CHECK (json_valid(entity_ids_json)),
      content TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      schema_version INTEGER NOT NULL CHECK (schema_version = 1),
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, id),
      UNIQUE (session_id, scope_key, note_seq),
      UNIQUE (session_id, scope_key, content_digest)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_notes_by_scope
      ON memory_notes(session_id, scope_key, note_seq);
    CREATE INDEX IF NOT EXISTS memory_notes_by_source_seq
      ON memory_notes(session_id, source_to_seq DESC, note_seq DESC);
    CREATE TRIGGER IF NOT EXISTS memory_notes_no_update
      BEFORE UPDATE ON memory_notes BEGIN
        SELECT RAISE(ABORT, 'memory notes are append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS memory_notes_no_delete
      BEFORE DELETE ON memory_notes
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id) BEGIN
        SELECT RAISE(ABORT, 'memory notes cannot be pruned');
      END;
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_notes_fts USING fts5(
      content,
      entity_ids_json,
      content='memory_notes',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS memory_notes_ai AFTER INSERT ON memory_notes BEGIN
      INSERT INTO memory_notes_fts(rowid, content, entity_ids_json)
      VALUES (new.rowid, new.content, new.entity_ids_json);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_notes_ad AFTER DELETE ON memory_notes BEGIN
      INSERT INTO memory_notes_fts(memory_notes_fts, rowid, content, entity_ids_json)
      VALUES ('delete', old.rowid, old.content, old.entity_ids_json);
    END;

    CREATE TABLE IF NOT EXISTS memory_note_supersessions (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      note_id TEXT NOT NULL,
      superseded_by_note_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, note_id, superseded_by_note_id),
      FOREIGN KEY (session_id, note_id)
        REFERENCES memory_notes(session_id, id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS memory_tree_nodes (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
      known_by_json TEXT NOT NULL CHECK (json_valid(known_by_json)),
      level INTEGER NOT NULL CHECK (level >= 0),
      from_note_seq INTEGER NOT NULL CHECK (from_note_seq > 0),
      to_note_seq INTEGER NOT NULL CHECK (to_note_seq >= from_note_seq),
      source_from_seq INTEGER NOT NULL CHECK (source_from_seq >= 0),
      source_to_seq INTEGER NOT NULL CHECK (source_to_seq >= source_from_seq),
      left_child_id TEXT,
      right_child_id TEXT,
      leaf_note_id TEXT,
      summary TEXT NOT NULL,
      entity_ids_json TEXT NOT NULL CHECK (json_valid(entity_ids_json)),
      source_digest TEXT NOT NULL,
      summary_version INTEGER NOT NULL CHECK (summary_version = 1),
      compression_mode TEXT NOT NULL CHECK (compression_mode IN ('leaf', 'deterministic', 'llm')),
      invalidated INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1)),
      created_at TEXT NOT NULL,
      PRIMARY KEY (session_id, id),
      UNIQUE (session_id, scope_key, level, from_note_seq, to_note_seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_tree_nodes_by_scope
      ON memory_tree_nodes(session_id, scope_key, level, from_note_seq);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_tree_nodes_fts USING fts5(
      summary,
      entity_ids_json,
      content='memory_tree_nodes',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS memory_tree_nodes_ai AFTER INSERT ON memory_tree_nodes BEGIN
      INSERT INTO memory_tree_nodes_fts(rowid, summary, entity_ids_json)
      VALUES (new.rowid, new.summary, new.entity_ids_json);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_tree_nodes_ad AFTER DELETE ON memory_tree_nodes BEGIN
      INSERT INTO memory_tree_nodes_fts(memory_tree_nodes_fts, rowid, summary, entity_ids_json)
      VALUES ('delete', old.rowid, old.summary, old.entity_ids_json);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_tree_nodes_au AFTER UPDATE OF summary, entity_ids_json ON memory_tree_nodes BEGIN
      INSERT INTO memory_tree_nodes_fts(memory_tree_nodes_fts, rowid, summary, entity_ids_json)
      VALUES ('delete', old.rowid, old.summary, old.entity_ids_json);
      INSERT INTO memory_tree_nodes_fts(rowid, summary, entity_ids_json)
      VALUES (new.rowid, new.summary, new.entity_ids_json);
    END;

    CREATE TABLE IF NOT EXISTS memory_compression_outbox (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'idle', 'failed')),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      last_error TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_id, scope_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS memory_compression_runs (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('deterministic', 'llm')),
      nodes_merged INTEGER NOT NULL CHECK (nodes_merged >= 0),
      input_chars INTEGER NOT NULL CHECK (input_chars >= 0),
      output_chars INTEGER NOT NULL CHECK (output_chars >= 0),
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
      latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
      status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed')),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_compression_runs_by_session
      ON memory_compression_runs(session_id, created_at DESC);
  `);
}

function rowToMemoryNote(row: SqlRow): EpisodicMemoryNote {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    scopeKey: String(row.scope_key),
    visibility: String(row.visibility) as EpisodicMemoryNote["visibility"],
    knownBy: JSON.parse(String(row.known_by_json)) as string[],
    noteSeq: Number(row.note_seq),
    sourceKind: String(row.source_kind) as EpisodicMemoryNote["sourceKind"],
    ...(row.source_event_id === null
      ? {}
      : { sourceEventId: String(row.source_event_id) }),
    sourceFromSeq: Number(row.source_from_seq),
    sourceToSeq: Number(row.source_to_seq),
    sourceMessageIds: JSON.parse(
      String(row.source_message_ids_json),
    ) as string[],
    salience: Number(row.salience),
    category: String(row.category) as EpisodicMemoryNote["category"],
    entityIds: JSON.parse(String(row.entity_ids_json)) as string[],
    content: String(row.content),
    contentDigest: String(row.content_digest),
    schemaVersion: OPTMEM_SCHEMA_VERSION,
    createdAt: String(row.created_at),
  };
}

function rowToTreeNode(row: SqlRow): MemoryTreeNode {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    scopeKey: String(row.scope_key),
    visibility: String(row.visibility) as MemoryTreeNode["visibility"],
    knownBy: JSON.parse(String(row.known_by_json)) as string[],
    level: Number(row.level),
    fromNoteSeq: Number(row.from_note_seq),
    toNoteSeq: Number(row.to_note_seq),
    sourceFromSeq: Number(row.source_from_seq),
    sourceToSeq: Number(row.source_to_seq),
    ...(row.left_child_id === null
      ? {}
      : { leftChildId: String(row.left_child_id) }),
    ...(row.right_child_id === null
      ? {}
      : { rightChildId: String(row.right_child_id) }),
    ...(row.leaf_note_id === null
      ? {}
      : { leafNoteId: String(row.leaf_note_id) }),
    summary: String(row.summary),
    entityIds: JSON.parse(String(row.entity_ids_json)) as string[],
    sourceDigest: String(row.source_digest),
    summaryVersion: OPTMEM_SUMMARY_VERSION,
    compressionMode: String(
      row.compression_mode,
    ) as MemoryTreeNode["compressionMode"],
    invalidated: Number(row.invalidated) === 1,
    createdAt: String(row.created_at),
  };
}

function makeFtsQueryFromTokens(query: string): string {
  const tokens =
    query
      .normalize("NFKC")
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const unique = [...new Set(tokens.filter((t) => t.length > 1))].slice(0, 10);
  return unique.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

/** Appends inside caller's transaction; never opens or commits its own transaction. */
export function appendMemoryNotes(
  db: DatabaseSync,
  sessionId: string,
  notes: ReadonlyArray<Omit<EpisodicMemoryNote, "noteSeq">>,
): EpisodicMemoryNote[] {
  if (notes.length === 0) return [];

  const nextSeqStmt = db.prepare(
    "SELECT COALESCE(MAX(note_seq), 0) AS max_seq FROM memory_notes WHERE session_id = ? AND scope_key = ?",
  );
  const existsDigestStmt = db.prepare(
    "SELECT id FROM memory_notes WHERE session_id = ? AND scope_key = ? AND content_digest = ?",
  );
  const insertNoteStmt = db.prepare(`
    INSERT INTO memory_notes (
      session_id, id, scope_key, visibility, known_by_json, note_seq,
      source_kind, source_event_id, source_from_seq, source_to_seq,
      source_message_ids_json, salience, category, entity_ids_json,
      content, content_digest, schema_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertOutboxStmt = db.prepare(`
    INSERT INTO memory_compression_outbox (
      session_id, scope_key, status, attempts, last_error, updated_at
    ) VALUES (?, ?, 'pending', 0, NULL, ?)
    ON CONFLICT(session_id, scope_key) DO UPDATE SET
      status = 'pending',
      updated_at = excluded.updated_at
  `);

  const nextSeqByScope = new Map<string, number>();
  const inserted: EpisodicMemoryNote[] = [];
  const touchedScopes = new Set<string>();
  const updatedAt = new Date().toISOString();

  for (const note of notes) {
    if (note.sessionId !== sessionId) {
      throw new Error("Memory note belongs to a different session.");
    }
    const scope = buildMemoryScopeKey(note.visibility, note.knownBy);
    if (scope.scopeKey !== note.scopeKey) {
      throw new Error(
        "Memory note scopeKey does not match visibility/knownBy.",
      );
    }
    const existing = existsDigestStmt.get(
      sessionId,
      scope.scopeKey,
      note.contentDigest,
    ) as SqlRow | undefined;
    if (existing) continue;

    let seq = nextSeqByScope.get(scope.scopeKey);
    if (seq === undefined) {
      const row = nextSeqStmt.get(sessionId, scope.scopeKey) as SqlRow;
      seq = Number(row.max_seq);
    }
    seq += 1;
    nextSeqByScope.set(scope.scopeKey, seq);

    const record: EpisodicMemoryNote = {
      ...note,
      scopeKey: scope.scopeKey,
      visibility: scope.visibility,
      knownBy: scope.knownBy,
      noteSeq: seq,
    };

    insertNoteStmt.run(
      record.sessionId,
      record.id,
      record.scopeKey,
      record.visibility,
      JSON.stringify(record.knownBy),
      record.noteSeq,
      record.sourceKind,
      record.sourceEventId ?? null,
      record.sourceFromSeq,
      record.sourceToSeq,
      JSON.stringify(record.sourceMessageIds),
      record.salience,
      record.category,
      JSON.stringify(record.entityIds),
      record.content,
      record.contentDigest,
      record.schemaVersion,
      record.createdAt,
    );
    inserted.push(record);
    touchedScopes.add(scope.scopeKey);
  }

  for (const scopeKey of touchedScopes) {
    upsertOutboxStmt.run(sessionId, scopeKey, updatedAt);
  }

  return inserted;
}

export function supersedeMemoryNote(
  db: DatabaseSync,
  sessionId: string,
  noteId: string,
  supersededByNoteId: string,
  reason: string,
  createdAt = new Date().toISOString(),
): void {
  const noteRow = db
    .prepare(
      "SELECT scope_key, note_seq FROM memory_notes WHERE session_id = ? AND id = ?",
    )
    .get(sessionId, noteId) as SqlRow | undefined;
  if (!noteRow) {
    throw new Error(
      `Memory note "${noteId}" not found in session "${sessionId}".`,
    );
  }
  const scopeKey = String(noteRow.scope_key);
  const noteSeq = Number(noteRow.note_seq);

  db.prepare(
    `INSERT OR IGNORE INTO memory_note_supersessions (
      session_id, note_id, superseded_by_note_id, reason, created_at
    ) VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, noteId, supersededByNoteId, reason, createdAt);

  db.prepare(
    `UPDATE memory_tree_nodes
     SET invalidated = 1
     WHERE session_id = ? AND scope_key = ?
       AND from_note_seq <= ? AND to_note_seq >= ?`,
  ).run(sessionId, scopeKey, noteSeq, noteSeq);

  db.prepare(
    `INSERT INTO memory_compression_outbox (
      session_id, scope_key, status, attempts, last_error, updated_at
    ) VALUES (?, ?, 'pending', 0, NULL, ?)
    ON CONFLICT(session_id, scope_key) DO UPDATE SET
      status = 'pending',
      updated_at = excluded.updated_at`,
  ).run(sessionId, scopeKey, createdAt);
}

/** Auto-supersedes older world_change notes for the same flag/NPC inside the caller's transaction. */
export function supersedeConflictingWorldNotes(
  db: DatabaseSync,
  sessionId: string,
  newNotes: readonly EpisodicMemoryNote[],
): number {
  let count = 0;
  const candidateStmt = db.prepare(
    `SELECT n.id, n.entity_ids_json, n.content
     FROM memory_notes n
     LEFT JOIN memory_note_supersessions s
       ON s.session_id = n.session_id AND s.note_id = n.id
     WHERE n.session_id = ?
       AND n.scope_key = ?
       AND n.category = 'world_change'
       AND n.note_seq < ?
       AND s.note_id IS NULL`,
  );
  for (const nextNote of newNotes) {
    const target = detectSupersededWorldNoteTarget(nextNote);
    if (!target) continue;
    const olderRows = candidateStmt.all(
      sessionId,
      nextNote.scopeKey,
      nextNote.noteSeq,
    ) as SqlRow[];
    for (const row of olderRows) {
      const entityIds = JSON.parse(String(row.entity_ids_json)) as string[];
      const oldTarget = detectSupersededWorldNoteTarget({
        category: "world_change",
        entityIds,
        content: String(row.content),
      });
      if (
        oldTarget &&
        oldTarget.kind === target.kind &&
        oldTarget.entityId === target.entityId
      ) {
        supersedeMemoryNote(
          db,
          sessionId,
          String(row.id),
          nextNote.id,
          target.reason,
          nextNote.createdAt,
        );
        count += 1;
      }
    }
  }
  return count;
}

export function wakeMemory(
  db: DatabaseSync,
  sessionId: string,
  options: {
    audienceId: string;
    maxNodes?: number;
    maxChars?: number;
  },
): MemoryWakeEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM memory_tree_nodes
       WHERE session_id = ?
         AND (visibility = 'public' OR (
           visibility = 'private' AND EXISTS (
             SELECT 1 FROM json_each(known_by_json) known
             WHERE known.value = ?
           )
         ))
       ORDER BY scope_key ASC, level ASC, from_note_seq ASC`,
    )
    .all(sessionId, options.audienceId) as SqlRow[];
  const treeNodes = rows.map(rowToTreeNode);

  // Include any uncommitted-to-tree raw notes so pending compression never hides recent turns
  const coveredMaxByScope = new Map<string, number>();
  for (const node of treeNodes) {
    const prev = coveredMaxByScope.get(node.scopeKey) ?? 0;
    if (node.toNoteSeq > prev)
      coveredMaxByScope.set(node.scopeKey, node.toNoteSeq);
  }

  const rawRows = db
    .prepare(
      `SELECT * FROM memory_notes
       WHERE session_id = ?
         AND (visibility = 'public' OR (
           visibility = 'private' AND EXISTS (
             SELECT 1 FROM json_each(known_by_json) known
             WHERE known.value = ?
           )
         ))
       ORDER BY scope_key ASC, note_seq ASC`,
    )
    .all(sessionId, options.audienceId) as SqlRow[];

  const supersessionSet = new Set(
    (
      db
        .prepare(
          "SELECT note_id FROM memory_note_supersessions WHERE session_id = ?",
        )
        .all(sessionId) as SqlRow[]
    ).map((r) => String(r.note_id)),
  );

  for (const rawRow of rawRows) {
    const note = rowToMemoryNote(rawRow);
    if (supersessionSet.has(note.id)) continue;
    const coveredMax = coveredMaxByScope.get(note.scopeKey) ?? 0;
    if (note.noteSeq <= coveredMax) continue;
    treeNodes.push({
      id: deterministicTreeNodeId(
        note.scopeKey,
        0,
        note.noteSeq,
        note.noteSeq,
        note.id,
      ),
      sessionId: note.sessionId,
      scopeKey: note.scopeKey,
      visibility: note.visibility,
      knownBy: note.knownBy,
      level: 0,
      fromNoteSeq: note.noteSeq,
      toNoteSeq: note.noteSeq,
      sourceFromSeq: note.sourceFromSeq,
      sourceToSeq: note.sourceToSeq,
      leafNoteId: note.id,
      summary: note.content,
      entityIds: note.entityIds,
      sourceDigest: note.contentDigest,
      summaryVersion: OPTMEM_SUMMARY_VERSION,
      compressionMode: "leaf",
      invalidated: false,
      createdAt: note.createdAt,
    });
  }

  return selectOptMemWakeCover(treeNodes, {
    ...(options.maxNodes === undefined ? {} : { maxNodes: options.maxNodes }),
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
  });
}

export function recallMemory(
  db: DatabaseSync,
  sessionId: string,
  options: {
    audienceId: string;
    query: string;
    entityIds?: readonly string[];
    limit?: number;
    maxChars?: number;
  },
): MemoryRecallHit[] {
  const limit = Math.max(1, Math.min(50, options.limit ?? 8));
  const maxChars = Math.max(100, options.maxChars ?? 3_200);
  const ftsQuery = makeFtsQueryFromTokens(options.query);
  const queryTerms =
    options.query
      .normalize("NFKC")
      .toLocaleLowerCase()
      .match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const entitySet = new Set(options.entityIds ?? []);
  const supersessionSet = new Set(
    (
      db
        .prepare(
          "SELECT note_id FROM memory_note_supersessions WHERE session_id = ?",
        )
        .all(sessionId) as SqlRow[]
    ).map((r) => String(r.note_id)),
  );

  const hits: MemoryRecallHit[] = [];
  const seenKeys = new Set<string>();

  // 1. Search raw memory notes via FTS5 first for exact recall of older events (e.g., turn 50 at turn 500)
  if (ftsQuery) {
    const noteRows = db
      .prepare(
        `SELECT n.*, bm25(memory_notes_fts) AS rank
         FROM memory_notes_fts
         JOIN memory_notes n ON n.rowid = memory_notes_fts.rowid
         WHERE memory_notes_fts MATCH ?
           AND n.session_id = ?
           AND (n.visibility = 'public' OR (
             n.visibility = 'private' AND EXISTS (
               SELECT 1 FROM json_each(n.known_by_json) known
               WHERE known.value = ?
             )
           ))
         ORDER BY rank ASC, n.salience DESC, n.note_seq DESC
         LIMIT ?`,
      )
      .all(ftsQuery, sessionId, options.audienceId, limit * 3) as SqlRow[];

    // Find matching leaf node id if already built
    const leafNodeStmt = db.prepare(
      "SELECT id FROM memory_tree_nodes WHERE session_id = ? AND scope_key = ? AND level = 0 AND leaf_note_id = ?",
    );

    for (const row of noteRows) {
      const note = rowToMemoryNote(row);
      const leafRow = leafNodeStmt.get(sessionId, note.scopeKey, note.id) as
        SqlRow | undefined;
      const nodeId = leafRow
        ? String(leafRow.id)
        : deterministicTreeNodeId(
            note.scopeKey,
            0,
            note.noteSeq,
            note.noteSeq,
            note.id,
          );
      const key = `${note.scopeKey}:0:${note.noteSeq}:${note.noteSeq}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const isSuperseded = supersessionSet.has(note.id);
      const entityOverlap = note.entityIds.filter((id) =>
        entitySet.has(id),
      ).length;
      const rankScore = Math.max(0.1, -Number(row.rank ?? 0));
      const score =
        (rankScore + note.salience * 0.5 + entityOverlap * 2) *
        (isSuperseded ? 0.1 : 1);
      hits.push({
        nodeId,
        level: 0,
        fromNoteSeq: note.noteSeq,
        toNoteSeq: note.noteSeq,
        sourceFromSeq: note.sourceFromSeq,
        sourceToSeq: note.sourceToSeq,
        summary: note.content,
        entityIds: note.entityIds,
        canZoom: false,
        visibility: note.visibility,
        score,
        ...(isSuperseded ? { superseded: true } : {}),
      });
    }

    // 2. Also search compressed summary tree nodes via FTS5
    const nodeRows = db
      .prepare(
        `SELECT t.*, bm25(memory_tree_nodes_fts) AS rank
         FROM memory_tree_nodes_fts
         JOIN memory_tree_nodes t ON t.rowid = memory_tree_nodes_fts.rowid
         WHERE memory_tree_nodes_fts MATCH ?
           AND t.session_id = ?
           AND t.invalidated = 0
           AND t.level > 0
           AND (t.visibility = 'public' OR (
             t.visibility = 'private' AND EXISTS (
               SELECT 1 FROM json_each(t.known_by_json) known
               WHERE known.value = ?
             )
           ))
         ORDER BY rank ASC, t.level ASC, t.to_note_seq DESC
         LIMIT ?`,
      )
      .all(ftsQuery, sessionId, options.audienceId, limit * 2) as SqlRow[];

    for (const row of nodeRows) {
      const node = rowToTreeNode(row);
      const key = `${node.scopeKey}:${node.level}:${node.fromNoteSeq}:${node.toNoteSeq}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const entityOverlap = node.entityIds.filter((id) =>
        entitySet.has(id),
      ).length;
      const rankScore = Math.max(0.1, -Number(row.rank ?? 0));
      const isSupersededNode = node.summary.includes("[Superseded:");
      hits.push({
        nodeId: node.id,
        level: node.level,
        fromNoteSeq: node.fromNoteSeq,
        toNoteSeq: node.toNoteSeq,
        sourceFromSeq: node.sourceFromSeq,
        sourceToSeq: node.sourceToSeq,
        summary: node.summary,
        entityIds: node.entityIds,
        canZoom: node.level > 0,
        visibility: node.visibility,
        score: (rankScore + entityOverlap * 1.5) * (isSupersededNode ? 0.1 : 1),
        ...(isSupersededNode ? { superseded: true } : {}),
      });
    }
  }

  // Fallback substring scan for entity IDs or partial tokens if FTS returned < limit
  if (hits.length < limit && (entitySet.size > 0 || queryTerms.length > 0)) {
    const candidateRows = db
      .prepare(
        `SELECT * FROM memory_notes
         WHERE session_id = ?
           AND (visibility = 'public' OR (
             visibility = 'private' AND EXISTS (
               SELECT 1 FROM json_each(known_by_json) known
               WHERE known.value = ?
             )
           ))
         ORDER BY salience DESC, note_seq DESC
         LIMIT 200`,
      )
      .all(sessionId, options.audienceId) as SqlRow[];
    for (const row of candidateRows) {
      const note = rowToMemoryNote(row);
      const key = `${note.scopeKey}:0:${note.noteSeq}:${note.noteSeq}`;
      if (seenKeys.has(key)) continue;
      const lower = note.content.toLocaleLowerCase();
      const termMatches = queryTerms.filter((t) => lower.includes(t)).length;
      const entityMatches = note.entityIds.filter((e) =>
        entitySet.has(e),
      ).length;
      if (termMatches === 0 && entityMatches === 0) continue;
      seenKeys.add(key);
      const isSuperseded = supersessionSet.has(note.id);
      hits.push({
        nodeId: deterministicTreeNodeId(
          note.scopeKey,
          0,
          note.noteSeq,
          note.noteSeq,
          note.id,
        ),
        level: 0,
        fromNoteSeq: note.noteSeq,
        toNoteSeq: note.noteSeq,
        sourceFromSeq: note.sourceFromSeq,
        sourceToSeq: note.sourceToSeq,
        summary: note.content,
        entityIds: note.entityIds,
        canZoom: false,
        visibility: note.visibility,
        score:
          (termMatches + entityMatches * 2 + note.salience * 0.25) *
          (isSuperseded ? 0.1 : 1),
        ...(isSuperseded ? { superseded: true } : {}),
      });
    }
  }

  hits.sort((a, b) => {
    const aSup = a.superseded ? 1 : 0;
    const bSup = b.superseded ? 1 : 0;
    if (aSup !== bSup) return aSup - bSup;
    return b.score - a.score || b.sourceToSeq - a.sourceToSeq;
  });

  const bounded: MemoryRecallHit[] = [];
  let usedChars = 0;
  for (const hit of hits) {
    if (bounded.length >= limit) break;
    const cost = hit.summary.length + 32;
    if (bounded.length > 0 && usedChars + cost > maxChars) continue;
    bounded.push(hit);
    usedChars += cost;
  }
  return bounded;
}

export function zoomMemory(
  db: DatabaseSync,
  sessionId: string,
  options: {
    audienceId: string;
    nodeId: string;
    depth?: number;
  },
): MemoryZoomResult | null {
  const row = db
    .prepare(
      `SELECT * FROM memory_tree_nodes
       WHERE session_id = ? AND id = ?
         AND (visibility = 'public' OR (
           visibility = 'private' AND EXISTS (
             SELECT 1 FROM json_each(known_by_json) known
             WHERE known.value = ?
           )
         ))`,
    )
    .get(sessionId, options.nodeId, options.audienceId) as SqlRow | undefined;
  if (!row) return null;

  const node = rowToTreeNode(row);
  const depth = Math.max(1, Math.min(4, options.depth ?? 1));
  const children: MemoryTreeNode[] = [];
  const queue: Array<{ node: MemoryTreeNode; levelLeft: number }> = [
    { node, levelLeft: depth },
  ];
  const visitedIds = new Set<string>([node.id]);

  const childByIdStmt = db.prepare(
    `SELECT * FROM memory_tree_nodes
     WHERE session_id = ? AND id = ? AND scope_key = ?`,
  );

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.levelLeft <= 0) continue;
    for (const childId of [
      current.node.leftChildId,
      current.node.rightChildId,
    ]) {
      if (!childId || visitedIds.has(childId)) continue;
      const childRow = childByIdStmt.get(sessionId, childId, node.scopeKey) as
        SqlRow | undefined;
      if (!childRow) continue;
      const child = rowToTreeNode(childRow);
      visitedIds.add(child.id);
      children.push(child);
      if (current.levelLeft > 1) {
        queue.push({ node: child, levelLeft: current.levelLeft - 1 });
      }
    }
  }

  const leafRows = db
    .prepare(
      `SELECT * FROM memory_notes
       WHERE session_id = ? AND scope_key = ?
         AND note_seq >= ? AND note_seq <= ?
       ORDER BY note_seq ASC
       LIMIT 32`,
    )
    .all(
      sessionId,
      node.scopeKey,
      node.fromNoteSeq,
      node.toNoteSeq,
    ) as SqlRow[];

  const supersessionSet = new Set(
    (
      db
        .prepare(
          "SELECT note_id FROM memory_note_supersessions WHERE session_id = ?",
        )
        .all(sessionId) as SqlRow[]
    ).map((r) => String(r.note_id)),
  );

  return {
    node,
    children: children.sort(
      (a, b) => a.level - b.level || a.fromNoteSeq - b.fromNoteSeq,
    ),
    leaves: leafRows.map((row) => {
      const note = rowToMemoryNote(row);
      return supersessionSet.has(note.id)
        ? { ...note, superseded: true }
        : note;
    }),
  };
}

export function getMemoryCompressionSummary(
  db: DatabaseSync,
  sessionId: string,
  audienceId = "player",
): MemoryCompressionSummary {
  const noteAgg = db
    .prepare(
      `SELECT COUNT(*) AS raw_count, COALESCE(SUM(LENGTH(content)), 0) AS raw_chars
       FROM memory_notes WHERE session_id = ?`,
    )
    .get(sessionId) as SqlRow;
  const runAgg = db
    .prepare(
      `SELECT COUNT(*) AS total_runs,
              COALESCE(SUM(nodes_merged), 0) AS nodes_merged,
              COALESCE(SUM(latency_ms), 0) AS latency_ms,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(total_tokens) AS total_tokens
       FROM memory_compression_runs WHERE session_id = ?`,
    )
    .get(sessionId) as SqlRow;
  const wake = wakeMemory(db, sessionId, { audienceId });
  const rawNotesCount = Number(noteAgg.raw_count ?? 0);
  const rawNotesChars = Number(noteAgg.raw_chars ?? 0);
  const wakeCoverNodes = wake.length;
  const wakeCoverChars = wake.reduce(
    (sum, entry) => sum + entry.summary.length,
    0,
  );
  return {
    rawNotesCount,
    rawNotesChars,
    wakeCoverNodes,
    wakeCoverChars,
    compressionRatio:
      rawNotesChars > 0
        ? Number((wakeCoverChars / rawNotesChars).toFixed(4))
        : null,
    totalRuns: Number(runAgg.total_runs ?? 0),
    totalNodesMerged: Number(runAgg.nodes_merged ?? 0),
    totalLatencyMs: Number(runAgg.latency_ms ?? 0),
    totalInputTokens:
      runAgg.input_tokens === null || runAgg.input_tokens === undefined
        ? null
        : Number(runAgg.input_tokens),
    totalOutputTokens:
      runAgg.output_tokens === null || runAgg.output_tokens === undefined
        ? null
        : Number(runAgg.output_tokens),
    totalTokens:
      runAgg.total_tokens === null || runAgg.total_tokens === undefined
        ? null
        : Number(runAgg.total_tokens),
  };
}

export function listMemoryCompressionRuns(
  db: DatabaseSync,
  sessionId: string,
  limit = 50,
): MemoryCompressionRunRecord[] {
  const rows = db
    .prepare(
      `SELECT * FROM memory_compression_runs
       WHERE session_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(sessionId, Math.max(1, Math.min(200, limit))) as SqlRow[];
  return rows.map((row) => ({
    id: String(row.id),
    sessionId: String(row.session_id),
    scopeKey: String(row.scope_key),
    mode: String(row.mode) as MemoryCompressionRunRecord["mode"],
    nodesMerged: Number(row.nodes_merged),
    inputChars: Number(row.input_chars),
    outputChars: Number(row.output_chars),
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
    latencyMs: Number(row.latency_ms),
    status: String(row.status) as MemoryCompressionRunRecord["status"],
    createdAt: String(row.created_at),
  }));
}

export function exportEpisodicMemory(
  db: DatabaseSync,
  sessionId: string,
): EpisodicMemoryExport | undefined {
  const noteRows = db
    .prepare(
      "SELECT * FROM memory_notes WHERE session_id = ? ORDER BY scope_key ASC, note_seq ASC",
    )
    .all(sessionId) as SqlRow[];
  const supersessionRows = db
    .prepare(
      "SELECT * FROM memory_note_supersessions WHERE session_id = ? ORDER BY created_at ASC, note_id ASC",
    )
    .all(sessionId) as SqlRow[];
  if (noteRows.length === 0 && supersessionRows.length === 0) {
    return undefined;
  }
  return {
    version: OPTMEM_SCHEMA_VERSION,
    notes: noteRows.map(rowToMemoryNote),
    supersessions: supersessionRows.map((row) => ({
      sessionId: String(row.session_id),
      noteId: String(row.note_id),
      supersededByNoteId: String(row.superseded_by_note_id),
      reason: String(row.reason),
      createdAt: String(row.created_at),
    })),
  };
}

export function importEpisodicMemory(
  db: DatabaseSync,
  sessionId: string,
  exported: EpisodicMemoryExport,
  remapMessageId?: (oldId: string) => string,
): void {
  const insertNoteStmt = db.prepare(`
    INSERT INTO memory_notes (
      session_id, id, scope_key, visibility, known_by_json, note_seq,
      source_kind, source_event_id, source_from_seq, source_to_seq,
      source_message_ids_json, salience, category, entity_ids_json,
      content, content_digest, schema_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSupersessionStmt = db.prepare(`
    INSERT OR IGNORE INTO memory_note_supersessions (
      session_id, note_id, superseded_by_note_id, reason, created_at
    ) VALUES (?, ?, ?, ?, ?)
  `);
  const upsertOutboxStmt = db.prepare(`
    INSERT INTO memory_compression_outbox (
      session_id, scope_key, status, attempts, last_error, updated_at
    ) VALUES (?, ?, 'pending', 0, NULL, ?)
    ON CONFLICT(session_id, scope_key) DO UPDATE SET
      status = 'pending',
      updated_at = excluded.updated_at
  `);

  const scopes = new Set<string>();
  const now = new Date().toISOString();
  for (const note of exported.notes) {
    const scope = buildMemoryScopeKey(note.visibility, note.knownBy);
    if (scope.scopeKey !== note.scopeKey) {
      throw new Error(`Episodic memory note "${note.id}" scopeKey mismatch.`);
    }
    const expectedDigest = computeMemoryDigest({
      scopeKey: scope.scopeKey,
      category: note.category,
      content: note.content,
    });
    if (note.contentDigest !== expectedDigest) {
      throw new Error(
        `Episodic memory note "${note.id}" contentDigest mismatch.`,
      );
    }
    const remappedMessages = remapMessageId
      ? note.sourceMessageIds.map((id) => {
          try {
            return remapMessageId(id);
          } catch {
            return id;
          }
        })
      : note.sourceMessageIds;
    insertNoteStmt.run(
      sessionId,
      note.id,
      scope.scopeKey,
      scope.visibility,
      JSON.stringify(scope.knownBy),
      note.noteSeq,
      note.sourceKind,
      note.sourceEventId ?? null,
      note.sourceFromSeq,
      note.sourceToSeq,
      JSON.stringify(remappedMessages),
      note.salience,
      note.category,
      JSON.stringify(note.entityIds),
      note.content,
      note.contentDigest,
      note.schemaVersion,
      note.createdAt,
    );
    scopes.add(scope.scopeKey);
  }
  for (const sup of exported.supersessions) {
    insertSupersessionStmt.run(
      sessionId,
      sup.noteId,
      sup.supersededByNoteId,
      sup.reason,
      sup.createdAt,
    );
  }
  for (const scopeKey of scopes) {
    upsertOutboxStmt.run(sessionId, scopeKey, now);
  }
}
