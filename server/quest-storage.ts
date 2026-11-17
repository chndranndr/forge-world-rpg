import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  parseQuestEventRecord,
  parseQuestOutboxEntry,
  type QuestEventRecord,
  type QuestOutboxEntry,
  type QuestReferenceIndex,
} from "../shared/quest-domain.js";
import {
  parseQuestMemoryNote,
  parseQuestMemoryNotes,
} from "../shared/validation.js";
import type { QuestMemoryNote } from "../shared/types.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_JSON_BYTES = 256_000;

export interface QuestStorageEvent {
  eventRecord: QuestEventRecord;
  runId: string;
  revision: number;
  actor: string;
  visibility: "public" | "private";
  knownBy: string[];
  occurredAt: string;
}

export interface QuestStorageExport {
  version: 1;
  events: QuestStorageEvent[];
  outboxRecords: QuestOutboxEntry[];
  memoryNotes: QuestMemoryNote[];
}

export interface AppendQuestRecordsInput {
  sessionId: string;
  runId: string;
  revision: number;
  actor: string;
  visibility: "public" | "private";
  knownBy: string[];
  occurredAt: string;
  eventRecords: QuestEventRecord[];
  outboxRecords: QuestOutboxEntry[];
  memoryNotes: QuestMemoryNote[];
}

/** The player cursor and event sequences are dense visible-only ordinals. */
export interface QuestPlayerFeedEntry {
  cursor: number;
  occurredAt: string;
  eventRecord: QuestEventRecord;
}

export type QuestListedRecord =
  QuestPlayerFeedEntry | (QuestStorageEvent & { cursor: number });

interface StoredEvent extends QuestStorageEvent {
  sequence: number;
  source: QuestEventRecord["source"];
  evidenceJson: string;
  knownByJson: string;
}

interface ParsedAppend {
  sessionId: string;
  runId: string;
  revision: number;
  actor: string;
  visibility: "public" | "private";
  knownBy: string[];
  knownByJson: string;
  occurredAt: string;
  events: QuestEventRecord[];
  outboxRecords: QuestOutboxEntry[];
  memoryNotes: QuestMemoryNote[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value))
    throw new TypeError(`${label} must be a plain object.`);
  if (
    Object.keys(value).some((key) =>
      ["__proto__", "constructor", "prototype"].includes(key),
    )
  ) {
    throw new TypeError(`${label} contains a forbidden key.`);
  }
  return value;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const allowed = new Set(keys);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new TypeError(`${label} contains an unsupported field.`);
  }
}

function id(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 256 ||
    value.includes("\0")
  ) {
    throw new TypeError(`${label} must be a valid identifier.`);
  }
  return value;
}

function integer(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative safe integer.`);
  }
  return value;
}

function jsonText(
  value: unknown,
  label: string,
  maxBytes = MAX_JSON_BYTES,
): string {
  let result: string | undefined;
  try {
    result = JSON.stringify(value);
  } catch {
    throw new TypeError(`${label} must be serializable JSON.`);
  }
  if (result === undefined || Buffer.byteLength(result, "utf8") > maxBytes) {
    throw new TypeError(`${label} exceeds the storage size limit.`);
  }
  return result;
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Stored ${label} is not valid JSON.`);
  }
}

function collectIds(value: unknown): string[] {
  const found = new Set<string>();
  const pending: unknown[] = [value];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    visited += 1;
    if (visited > 20_000)
      throw new TypeError("Quest payload contains too many values.");
    if (typeof current === "string") {
      if (current.length > 0) found.add(current);
    } else if (Array.isArray(current)) {
      for (const entry of current) pending.push(entry);
    } else if (current !== null && typeof current === "object") {
      const record = object(current, "quest payload");
      pending.push(...Object.values(record));
    }
  }
  if (found.size > 10_000)
    throw new TypeError("Quest payload contains too many identifiers.");
  return [...found];
}

function referencesFor(value: unknown): QuestReferenceIndex {
  const ids = collectIds(value);
  const nonblank = ids.filter((entry) => entry.trim().length > 0);
  const safe = ids.filter((entry) => SAFE_ID.test(entry));
  return {
    npcIds: nonblank,
    itemIds: nonblank,
    attributeIds: nonblank,
    resourceIds: nonblank,
    relationshipIds: nonblank,
    locationIds: safe,
    factIds: ids,
    flagIds: safe,
    questIds: safe,
  };
}

function parseEventRecord(raw: unknown): QuestEventRecord {
  jsonText(raw, "quest event");
  return parseQuestEventRecord(raw, referencesFor(raw));
}

function parseOutboxRecord(raw: unknown): QuestOutboxEntry {
  jsonText(raw, "quest outbox entry");
  return parseQuestOutboxEntry(raw, referencesFor(raw));
}

function knownByList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 10_000) {
    throw new TypeError(
      "knownBy must be an array of at most 10,000 identifiers.",
    );
  }
  const result = value.map((entry) => id(entry, "knownBy entry"));
  if (new Set(result).size !== result.length) {
    throw new TypeError("knownBy must not contain duplicates.");
  }
  return result.sort();
}

function visibilityValue(value: unknown): "public" | "private" {
  if (value !== "public" && value !== "private") {
    throw new TypeError("visibility must be public or private.");
  }
  return value;
}

function occurredAtValue(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 40 ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError("occurredAt must be an ISO-8601 timestamp.");
  }
  return value;
}

function parseStoredEvent(raw: unknown): QuestStorageEvent {
  const value = object(raw, "quest storage event");
  exactKeys(
    value,
    [
      "eventRecord",
      "runId",
      "revision",
      "actor",
      "visibility",
      "knownBy",
      "occurredAt",
    ],
    "quest storage event",
  );
  const eventRecord = parseEventRecord(value.eventRecord);
  return {
    eventRecord,
    runId: id(value.runId, "runId"),
    revision: integer(value.revision, "revision"),
    actor: id(value.actor, "actor"),
    visibility: visibilityValue(value.visibility),
    knownBy: knownByList(value.knownBy),
    occurredAt: occurredAtValue(value.occurredAt),
  };
}

function parseAppend(
  input: unknown,
  references: QuestReferenceIndex,
): ParsedAppend {
  const value = object(input, "appendQuestRecords input");
  exactKeys(
    value,
    [
      "sessionId",
      "runId",
      "revision",
      "actor",
      "visibility",
      "knownBy",
      "occurredAt",
      "eventRecords",
      "outboxRecords",
      "memoryNotes",
    ],
    "appendQuestRecords input",
  );
  if (
    !Array.isArray(value.eventRecords) ||
    !Array.isArray(value.outboxRecords) ||
    !Array.isArray(value.memoryNotes)
  ) {
    throw new TypeError(
      "eventRecords, outboxRecords, and memoryNotes must be arrays.",
    );
  }
  const sessionId = id(value.sessionId, "sessionId");
  const runId = id(value.runId, "runId");
  const revision = integer(value.revision, "revision");
  const actor = id(value.actor, "actor");
  const visibility = visibilityValue(value.visibility);
  const knownBy = knownByList(value.knownBy);
  const knownByJson = JSON.stringify(knownBy);
  const occurredAt = occurredAtValue(value.occurredAt);
  const eventRecords = value.eventRecords.map((entry) =>
    parseQuestEventRecord(parseEventRecord(entry), references),
  );
  const outboxRecords = value.outboxRecords.map((entry) =>
    parseQuestOutboxEntry(parseOutboxRecord(entry), references),
  );
  const memoryNotes = parseQuestMemoryNotes(value.memoryNotes, references);
  const eventIds = new Set<string>();
  const sequences = new Set<number>();
  const eventsById = new Map<string, QuestEventRecord>();
  for (const event of eventRecords) {
    if (eventIds.has(event.eventId) || sequences.has(event.sequence)) {
      throw new TypeError(
        "A quest batch must have unique event IDs and sequences.",
      );
    }
    eventIds.add(event.eventId);
    sequences.add(event.sequence);
    eventsById.set(event.eventId, event);
  }
  const outboxIds = new Set<string>();
  for (const entry of outboxRecords) {
    if (outboxIds.has(entry.id))
      throw new TypeError("A quest batch must have unique outbox IDs.");
    outboxIds.add(entry.id);
    const event = eventsById.get(entry.eventId);
    if (!event || event.sequence !== entry.sequence) {
      throw new TypeError(
        "Each outbox entry must reference an event in this batch at the same sequence.",
      );
    }
  }
  const memoryNoteIds = new Set<string>();
  for (const note of memoryNotes) {
    const event = eventsById.get(note.eventId);
    if (
      memoryNoteIds.has(note.id) ||
      !event ||
      event.sequence !== note.sequence ||
      note.runId !== runId ||
      note.revision !== revision ||
      note.actor !== actor ||
      note.visibility !== visibility ||
      JSON.stringify(note.knownBy) !== knownByJson ||
      note.occurredAt !== occurredAt
    ) {
      throw new TypeError(
        "Each memory note must match its quest event and batch metadata.",
      );
    }
    memoryNoteIds.add(note.id);
  }
  return {
    sessionId,
    runId,
    revision,
    actor,
    visibility,
    knownBy,
    knownByJson,
    occurredAt,
    events: eventRecords,
    outboxRecords,
    memoryNotes,
  };
}

function readText(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string")
    throw new Error(`Stored quest field ${key} is invalid.`);
  return value;
}

function readInteger(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Stored quest field ${key} is invalid.`);
  }
  return value;
}

function readStoredEvents(db: DatabaseSync, sessionId: string): StoredEvent[] {
  const rows = db
    .prepare(
      `
    SELECT session_id, sequence, event_id, run_id, revision, actor, source,
           evidence_json, visibility, known_by_json, occurred_at
    FROM quest_events WHERE session_id = ? ORDER BY sequence
  `,
    )
    .all(sessionId);
  return rows.map((rawRow) => {
    const row: Record<string, unknown> = rawRow;
    const eventRecord = parseEventRecord(
      parseJson(readText(row, "evidence_json"), "quest event"),
    );
    const sequence = readInteger(row, "sequence");
    if (
      eventRecord.sequence !== sequence ||
      eventRecord.source !== readText(row, "source")
    ) {
      throw new Error(
        "Stored quest event metadata does not match its evidence.",
      );
    }
    const knownBy = knownByList(
      parseJson(readText(row, "known_by_json"), "quest knownBy"),
    );
    const revision = readInteger(row, "revision");
    const visibility = visibilityValue(readText(row, "visibility"));
    return {
      eventRecord,
      sequence,
      source: eventRecord.source,
      evidenceJson: readText(row, "evidence_json"),
      runId: id(readText(row, "run_id"), "stored runId"),
      revision,
      actor: id(readText(row, "actor"), "stored actor"),
      visibility,
      knownBy,
      knownByJson: JSON.stringify(knownBy),
      occurredAt: occurredAtValue(readText(row, "occurred_at")),
    };
  });
}

function readStoredOutbox(
  db: DatabaseSync,
  sessionId: string,
): QuestOutboxEntry[] {
  const rows = db
    .prepare(
      `
    SELECT id, event_id, quest_id, kind, sequence, effects_json
    FROM quest_outbox WHERE session_id = ? ORDER BY sequence, id
  `,
    )
    .all(sessionId);
  return rows.map((rawRow) => {
    const row: Record<string, unknown> = rawRow;
    return parseOutboxRecord({
      id: readText(row, "id"),
      eventId: readText(row, "event_id"),
      questId: readText(row, "quest_id"),
      kind: readText(row, "kind"),
      sequence: readInteger(row, "sequence"),
      effects: parseJson(readText(row, "effects_json"), "quest outbox effects"),
    });
  });
}
function parseStoredMemoryNoteRow(
  row: Record<string, unknown>,
): QuestMemoryNote {
  const rawNote = parseJson(readText(row, "note_json"), "quest memory note");
  const note = parseQuestMemoryNote(rawNote, referencesFor(rawNote));
  const knownBy = knownByList(
    parseJson(readText(row, "known_by_json"), "quest memory knownBy"),
  );
  if (
    note.id !== readText(row, "id") ||
    note.eventId !== readText(row, "event_id") ||
    note.sequence !== readInteger(row, "sequence") ||
    note.runId !== readText(row, "run_id") ||
    note.revision !== readInteger(row, "revision") ||
    note.actor !== readText(row, "actor") ||
    note.visibility !== visibilityValue(readText(row, "visibility")) ||
    JSON.stringify(note.knownBy) !== JSON.stringify(knownBy) ||
    note.occurredAt !== readText(row, "occurred_at")
  ) {
    throw new Error(
      "Stored quest memory note metadata does not match its event.",
    );
  }
  return note;
}

function readStoredMemoryNotes(
  db: DatabaseSync,
  sessionId: string,
): QuestMemoryNote[] {
  const rows = db
    .prepare(
      `
    SELECT note.id, note.event_id, note.sequence, note.note_json,
           event.run_id, event.revision, event.actor, event.visibility,
           event.known_by_json, event.occurred_at
    FROM quest_memory_notes note
    LEFT JOIN quest_events event
      ON event.session_id = note.session_id AND event.event_id = note.event_id
    WHERE note.session_id = ? ORDER BY note.sequence, note.id
  `,
    )
    .all(sessionId);
  return rows.map(parseStoredMemoryNoteRow);
}

export function searchQuestMemoryNotes(
  db: DatabaseSync,
  input: {
    sessionId: string;
    audience: string;
    queryTokens: string[];
    limit: number;
  },
): QuestMemoryNote[] {
  const value = object(input, "searchQuestMemoryNotes input");
  exactKeys(
    value,
    ["sessionId", "audience", "queryTokens", "limit"],
    "searchQuestMemoryNotes input",
  );
  const sessionId = id(value.sessionId, "sessionId");
  const audience = id(value.audience, "audience");
  const rawQueryTokens = value.queryTokens;
  if (
    !Array.isArray(rawQueryTokens) ||
    rawQueryTokens.length > 512 ||
    !rawQueryTokens.every(
      (token: unknown): token is string =>
        typeof token === "string" && token.length > 0,
    )
  ) {
    throw new TypeError("searchQuestMemoryNotes queryTokens are invalid.");
  }
  const queryTokens = rawQueryTokens.map((token) =>
    token.normalize("NFKC").toLocaleLowerCase(),
  );
  const limit = integer(value.limit, "limit");
  if (limit < 1 || limit > 100) {
    throw new TypeError("searchQuestMemoryNotes limit must be from 1 to 100.");
  }
  const rows = db
    .prepare(
      `
    SELECT note.id, note.event_id, note.sequence, note.note_json,
           event.run_id, event.revision, event.actor, event.visibility,
           event.known_by_json, event.occurred_at
    FROM quest_memory_notes note
    JOIN quest_events event
      ON event.session_id = note.session_id AND event.event_id = note.event_id
    WHERE note.session_id = ?
      AND (event.visibility = 'public' OR (
        event.visibility = 'private' AND EXISTS (
          SELECT 1 FROM json_each(event.known_by_json) known
          WHERE known.value = ?
        )
      ))
    ORDER BY note.sequence DESC, note.id DESC
  `,
    )
    .iterate(sessionId, audience);
  const notes: QuestMemoryNote[] = [];
  for (const row of rows) {
    const note = parseStoredMemoryNoteRow(row);
    const content = note.content.normalize("NFKC").toLocaleLowerCase();
    if (!queryTokens.some((token) => content.includes(token))) continue;
    notes.push(note);
    if (notes.length >= limit) break;
  }
  return notes;
}

function compareOutbox(
  left: QuestOutboxEntry[],
  right: QuestOutboxEntry[],
): boolean {
  const serialize = (entries: QuestOutboxEntry[]) =>
    entries.map((entry) => JSON.stringify(entry)).sort();
  return JSON.stringify(serialize(left)) === JSON.stringify(serialize(right));
}

export function ensureQuestStorage(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quest_events (
      session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence >= 0),
      event_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      actor TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('canonical-state','player','validated-proposal','canonical-dialogue','trusted-signal')),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
      visibility TEXT NOT NULL CHECK (visibility IN ('public','private')),
      known_by_json TEXT NOT NULL CHECK (json_valid(known_by_json)),
      occurred_at TEXT NOT NULL,
      PRIMARY KEY (session_id, sequence),
      UNIQUE (session_id, event_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS quest_events_by_run ON quest_events(session_id, run_id);
    CREATE TRIGGER IF NOT EXISTS quest_events_no_update
      BEFORE UPDATE ON quest_events BEGIN
        SELECT RAISE(ABORT, 'quest events are append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS quest_events_no_delete
      BEFORE DELETE ON quest_events
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id) BEGIN
        SELECT RAISE(ABORT, 'quest events cannot be pruned');
      END;
    CREATE TABLE IF NOT EXISTS quest_outbox (
      session_id TEXT NOT NULL,
      id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence >= 0),
      quest_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('reward','failure','abandon')),
      effects_json TEXT NOT NULL CHECK (json_valid(effects_json)),
      occurred_at TEXT NOT NULL,
      PRIMARY KEY (session_id, id),
      FOREIGN KEY (session_id, event_id) REFERENCES quest_events(session_id, event_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS quest_outbox_by_session ON quest_outbox(session_id, sequence, id);
    CREATE TRIGGER IF NOT EXISTS quest_outbox_no_update
      BEFORE UPDATE ON quest_outbox BEGIN
        SELECT RAISE(ABORT, 'quest outbox entries are immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS quest_outbox_no_delete
      BEFORE DELETE ON quest_outbox
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id) BEGIN
        SELECT RAISE(ABORT, 'quest outbox entries cannot be pruned');
      END;
    CREATE TABLE IF NOT EXISTS quest_memory_notes (
      session_id TEXT NOT NULL,
      id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      sequence INTEGER NOT NULL CHECK (sequence > 0),
      note_json TEXT NOT NULL CHECK (json_valid(note_json)),
      PRIMARY KEY (session_id, id),
      FOREIGN KEY (session_id, event_id)
        REFERENCES quest_events(session_id, event_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS quest_memory_notes_by_session
      ON quest_memory_notes(session_id, sequence, id);
    CREATE TRIGGER IF NOT EXISTS quest_memory_notes_match_event
      BEFORE INSERT ON quest_memory_notes
      WHEN NOT EXISTS (
        SELECT 1 FROM quest_events
        WHERE session_id = NEW.session_id
          AND event_id = NEW.event_id
          AND sequence = NEW.sequence
      ) BEGIN
        SELECT RAISE(ABORT, 'quest memory note does not match its event');
      END;
    CREATE TRIGGER IF NOT EXISTS quest_memory_notes_no_update
      BEFORE UPDATE ON quest_memory_notes BEGIN
        SELECT RAISE(ABORT, 'quest memory notes are immutable');
      END;
    CREATE TRIGGER IF NOT EXISTS quest_memory_notes_no_delete
      BEFORE DELETE ON quest_memory_notes
      WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id) BEGIN
        SELECT RAISE(ABORT, 'quest memory notes cannot be pruned');
      END;
  `);
}

/** Appends into the caller's transaction; this function never begins or commits one. */
export function appendQuestRecords(
  db: DatabaseSync,
  input: AppendQuestRecordsInput,
  references: QuestReferenceIndex,
): void {
  if (!references) throw new TypeError("Quest references are required.");
  const batch = parseAppend(input, references);
  const currentEvents = readStoredEvents(db, batch.sessionId);
  const currentById = new Map(
    currentEvents.map((event) => [event.eventRecord.eventId, event]),
  );
  const currentMax = currentEvents.at(-1)?.sequence ?? -1;
  const incomingOutboxByEvent = new Map<string, QuestOutboxEntry[]>();
  for (const entry of batch.outboxRecords) {
    const entries = incomingOutboxByEvent.get(entry.eventId) ?? [];
    entries.push(entry);
    incomingOutboxByEvent.set(entry.eventId, entries);
  }
  const incomingMemoryNotesByEvent = new Map<string, QuestMemoryNote[]>();
  for (const note of batch.memoryNotes) {
    const notes = incomingMemoryNotesByEvent.get(note.eventId) ?? [];
    notes.push(note);
    incomingMemoryNotesByEvent.set(note.eventId, notes);
  }

  const newEvents: QuestEventRecord[] = [];
  for (const event of [...batch.events].sort(
    (left, right) => left.sequence - right.sequence,
  )) {
    const evidenceJson = JSON.stringify(event);
    const previous = currentById.get(event.eventId);
    if (previous) {
      const matches =
        previous.runId === batch.runId &&
        previous.revision === batch.revision &&
        previous.actor === batch.actor &&
        previous.source === event.source &&
        previous.evidenceJson === evidenceJson &&
        previous.visibility === batch.visibility &&
        previous.knownByJson === batch.knownByJson &&
        previous.occurredAt === batch.occurredAt;
      if (!matches)
        throw new Error(
          `Quest event ${event.eventId} conflicts with its persisted record.`,
        );
      const existingOutbox = readStoredOutbox(db, batch.sessionId).filter(
        (entry) => entry.eventId === event.eventId,
      );
      if (
        !compareOutbox(
          existingOutbox,
          incomingOutboxByEvent.get(event.eventId) ?? [],
        )
      ) {
        throw new Error(
          `Quest outbox replay for event ${event.eventId} does not match.`,
        );
      }
      const existingMemoryNotes = readStoredMemoryNotes(
        db,
        batch.sessionId,
      ).filter((note) => note.eventId === event.eventId);
      if (
        JSON.stringify(existingMemoryNotes) !==
        JSON.stringify(incomingMemoryNotesByEvent.get(event.eventId) ?? [])
      ) {
        throw new Error(
          `Quest memory note replay for event ${event.eventId} does not match.`,
        );
      }
      continue;
    }
    if (event.sequence <= currentMax) {
      throw new Error(
        `New quest event ${event.eventId} must follow the persisted session sequence.`,
      );
    }
    newEvents.push(event);
  }

  const insertEvent = db.prepare(`
    INSERT INTO quest_events (
      session_id, sequence, event_id, run_id, revision, actor, source,
      evidence_json, visibility, known_by_json, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const event of newEvents) {
    insertEvent.run(
      batch.sessionId,
      event.sequence,
      event.eventId,
      batch.runId,
      batch.revision,
      batch.actor,
      event.source,
      JSON.stringify(event),
      batch.visibility,
      batch.knownByJson,
      batch.occurredAt,
    );
  }

  const newEventIds = new Set(newEvents.map((event) => event.eventId));
  const insertOutbox = db.prepare(`
    INSERT INTO quest_outbox (
      session_id, id, event_id, sequence, quest_id, kind, effects_json, occurred_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entry of batch.outboxRecords) {
    if (!newEventIds.has(entry.eventId)) continue;
    insertOutbox.run(
      batch.sessionId,
      entry.id,
      entry.eventId,
      entry.sequence,
      entry.questId,
      entry.kind,
      JSON.stringify(entry.effects),
      batch.occurredAt,
    );
  }
  const insertMemoryNote = db.prepare(`
    INSERT INTO quest_memory_notes (
      session_id, id, event_id, sequence, note_json
    ) VALUES (?, ?, ?, ?, ?)
  `);
  for (const note of batch.memoryNotes) {
    if (!newEventIds.has(note.eventId)) continue;
    insertMemoryNote.run(
      batch.sessionId,
      note.id,
      note.eventId,
      note.sequence,
      JSON.stringify(note),
    );
  }
}

export function listQuestRecords(
  db: DatabaseSync,
  input: {
    sessionId: string;
    audience: string;
    after?: number;
    limit?: number;
  },
): QuestListedRecord[] {
  const value = object(input, "listQuestRecords input");
  exactKeys(
    value,
    ["sessionId", "audience", "after", "limit"],
    "listQuestRecords input",
  );
  const sessionId = id(value.sessionId, "sessionId");
  const audience = id(value.audience, "audience");
  const after = value.after === undefined ? 0 : integer(value.after, "after");
  const limit = value.limit === undefined ? 50 : integer(value.limit, "limit");
  if (limit < 1 || limit > 500)
    throw new TypeError("limit must be from 1 to 500.");

  const visible = readStoredEvents(db, sessionId).filter(
    (entry) =>
      entry.visibility === "public" || entry.knownBy.includes(audience),
  );
  if (audience === "player") {
    return visible
      .map((entry, index) => ({ entry, cursor: index + 1 }))
      .filter(({ cursor }) => cursor > after)
      .slice(0, limit)
      .map(({ entry, cursor }): QuestPlayerFeedEntry => {
        const eventRecord = structuredClone(entry.eventRecord);
        eventRecord.sequence = cursor;
        if (
          eventRecord.type === "proposal" &&
          eventRecord.definition.provenance.kind === "proposal"
        ) {
          eventRecord.definition.provenance.sequence = cursor;
        }
        return { cursor, occurredAt: entry.occurredAt, eventRecord };
      });
  }
  return visible
    .filter((entry) => entry.sequence > after)
    .slice(0, limit)
    .map((entry): QuestListedRecord => ({
      cursor: entry.sequence,
      eventRecord: entry.eventRecord,
      runId: entry.runId,
      revision: entry.revision,
      actor: entry.actor,
      visibility: entry.visibility,
      knownBy: entry.knownBy,
      occurredAt: entry.occurredAt,
    }));
}

export function exportQuestRecords(
  db: DatabaseSync,
  sessionId: string,
): QuestStorageExport {
  const safeSessionId = id(sessionId, "sessionId");
  const events = readStoredEvents(db, safeSessionId).map(
    (entry): QuestStorageEvent => ({
      eventRecord: entry.eventRecord,
      runId: entry.runId,
      revision: entry.revision,
      actor: entry.actor,
      visibility: entry.visibility,
      knownBy: entry.knownBy,
      occurredAt: entry.occurredAt,
    }),
  );
  const outboxRecords = readStoredOutbox(db, safeSessionId);
  const memoryNotes = readStoredMemoryNotes(db, safeSessionId);
  const eventSequences = new Map(
    events.map((event) => [
      event.eventRecord.eventId,
      event.eventRecord.sequence,
    ]),
  );
  for (const entry of outboxRecords) {
    if (eventSequences.get(entry.eventId) !== entry.sequence) {
      throw new Error("Stored quest outbox entry does not match its event.");
    }
  }
  for (const note of memoryNotes) {
    if (eventSequences.get(note.eventId) !== note.sequence) {
      throw new Error("Stored quest memory note does not match its event.");
    }
  }
  return { version: 1, events, outboxRecords, memoryNotes };
}

function parseExport(raw: unknown): QuestStorageExport {
  const value = object(raw, "quest records");
  exactKeys(
    value,
    ["version", "events", "outboxRecords", "memoryNotes"],
    "quest records",
  );
  if (
    value.version !== 1 ||
    !Array.isArray(value.events) ||
    !Array.isArray(value.outboxRecords)
  ) {
    throw new TypeError("Quest records have an unsupported format.");
  }
  const events = value.events.map(parseStoredEvent);
  const eventIds = new Set<string>();
  const sequences = new Set<number>();
  const byId = new Map<string, QuestStorageEvent>();
  for (const stored of events) {
    const event = stored.eventRecord;
    if (eventIds.has(event.eventId) || sequences.has(event.sequence)) {
      throw new TypeError(
        "Quest records contain duplicate event IDs or sequences.",
      );
    }
    eventIds.add(event.eventId);
    sequences.add(event.sequence);
    byId.set(event.eventId, stored);
  }
  const outboxRecords = value.outboxRecords.map(parseOutboxRecord);
  const outboxIds = new Set<string>();
  for (const entry of outboxRecords) {
    if (outboxIds.has(entry.id))
      throw new TypeError("Quest records contain duplicate outbox IDs.");
    outboxIds.add(entry.id);
    if (byId.get(entry.eventId)?.eventRecord.sequence !== entry.sequence) {
      throw new TypeError(
        "Quest outbox entry does not reference an exported event.",
      );
    }
  }
  const memoryNotes =
    "memoryNotes" in value
      ? parseQuestMemoryNotes(
          value.memoryNotes,
          referencesFor(value.memoryNotes),
        )
      : [];
  for (const note of memoryNotes) {
    const stored = byId.get(note.eventId);
    if (
      !stored ||
      note.sequence !== stored.eventRecord.sequence ||
      note.runId !== stored.runId ||
      note.revision !== stored.revision ||
      note.actor !== stored.actor ||
      note.visibility !== stored.visibility ||
      JSON.stringify(note.knownBy) !== JSON.stringify(stored.knownBy) ||
      note.occurredAt !== stored.occurredAt
    ) {
      throw new TypeError(
        `Quest memory note ${note.id} does not match its exported event.`,
      );
    }
  }
  return { version: 1, events, outboxRecords, memoryNotes };
}

export function importQuestRecords(
  db: DatabaseSync,
  sessionId: string,
  records: unknown,
  references: QuestReferenceIndex,
): void {
  if (!references) throw new TypeError("Quest references are required.");
  const targetSessionId = id(sessionId, "sessionId");
  const bundle = parseExport(records);
  for (const entry of bundle.events)
    parseQuestEventRecord(entry.eventRecord, references);
  for (const entry of bundle.outboxRecords)
    parseQuestOutboxEntry(entry, references);
  for (const note of bundle.memoryNotes) parseQuestMemoryNote(note, references);
  ensureQuestStorage(db);
  const savepoint = `quest_import_${randomUUID().replaceAll("-", "")}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const outboxByEvent = new Map<string, QuestOutboxEntry[]>();
    for (const entry of bundle.outboxRecords) {
      const entries = outboxByEvent.get(entry.eventId) ?? [];
      entries.push(entry);
      outboxByEvent.set(entry.eventId, entries);
    }
    const memoryNotesByEvent = new Map<string, QuestMemoryNote[]>();
    for (const note of bundle.memoryNotes) {
      const notes = memoryNotesByEvent.get(note.eventId) ?? [];
      notes.push(note);
      memoryNotesByEvent.set(note.eventId, notes);
    }
    for (const stored of [...bundle.events].sort(
      (left, right) => left.eventRecord.sequence - right.eventRecord.sequence,
    )) {
      appendQuestRecords(
        db,
        {
          sessionId: targetSessionId,
          runId: stored.runId,
          revision: stored.revision,
          actor: stored.actor,
          visibility: stored.visibility,
          knownBy: stored.knownBy,
          occurredAt: stored.occurredAt,
          eventRecords: [stored.eventRecord],
          outboxRecords: outboxByEvent.get(stored.eventRecord.eventId) ?? [],
          memoryNotes: memoryNotesByEvent.get(stored.eventRecord.eventId) ?? [],
        },
        references,
      );
    }
    db.exec(`RELEASE ${savepoint}`);
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // Preserve the import failure if SQLite has already aborted the savepoint.
    }
    throw error;
  }
}
