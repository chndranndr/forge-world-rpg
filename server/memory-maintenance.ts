import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  computeMemoryDigest,
  deterministicMergeSummaries,
  deterministicTreeNodeId,
  OPTMEM_MAX_SUMMARY_CHARS,
  OPTMEM_SUMMARY_VERSION,
  type MemoryTreeNode,
} from "../shared/optmem.js";
import { modelFor, providerOptionsFor, reasoningFor } from "./agent.js";
import { runAgent } from "./agent/runtime.js";
import type { GameDatabase, StoredSession } from "./db.js";

export const MAX_OPTMEM_RETRY_ATTEMPTS = 5;

const activeMemoryJobs = new Map<
  string,
  Promise<{ merged: number; pending: boolean }>
>();

type SqlRow = Record<string, unknown>;

export interface MemoryCompressionInput {
  sessionId: string;
  scopeKey: string;
  level: number;
  leftSummary: string;
  rightSummary: string;
  maxChars: number;
}

export interface MemoryCompressionOutput {
  summary: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
}

export type MemoryLlmCompressor = (
  input: MemoryCompressionInput,
) => Promise<MemoryCompressionOutput>;

export interface ReconcileMemoryOptions {
  maxMerges?: number;
  compressor?: MemoryLlmCompressor;
}

interface InternalNodeRow {
  id: string;
  scopeKey: string;
  visibility: "public" | "private";
  knownBy: string[];
  level: number;
  fromNoteSeq: number;
  toNoteSeq: number;
  sourceFromSeq: number;
  sourceToSeq: number;
  leftChildId?: string;
  rightChildId?: string;
  leafNoteId?: string;
  summary: string;
  entityIds: string[];
  sourceDigest: string;
  invalidated: boolean;
  createdAt: string;
}

function toInternalNode(row: SqlRow): InternalNodeRow {
  return {
    id: String(row.id),
    scopeKey: String(row.scope_key),
    visibility: String(row.visibility) as "public" | "private",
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
    invalidated: Number(row.invalidated) === 1,
    createdAt: String(row.created_at),
  };
}

export async function reconcileMemoryTreeForSession(
  db: DatabaseSync,
  sessionId: string,
  options: ReconcileMemoryOptions = {},
): Promise<{ merged: number; pending: boolean }> {
  const maxMerges = Math.max(1, options.maxMerges ?? 16);
  const compressor = options.compressor;

  const scopeRows = db
    .prepare(
      `SELECT DISTINCT scope_key FROM (
         SELECT scope_key FROM memory_compression_outbox
         WHERE session_id = ? AND (status = 'pending' OR (status = 'failed' AND attempts < ?))
         UNION
         SELECT n.scope_key FROM memory_notes n
         LEFT JOIN memory_tree_nodes t
           ON t.session_id = n.session_id
          AND t.scope_key = n.scope_key
          AND t.level = 0
          AND t.leaf_note_id = n.id
         WHERE n.session_id = ? AND (t.id IS NULL OR t.invalidated = 1)
         UNION
         SELECT scope_key FROM memory_tree_nodes
         WHERE session_id = ? AND invalidated = 1
       ) ORDER BY scope_key ASC`,
    )
    .all(
      sessionId,
      MAX_OPTMEM_RETRY_ATTEMPTS,
      sessionId,
      sessionId,
    ) as SqlRow[];

  if (scopeRows.length === 0) {
    return { merged: 0, pending: false };
  }

  const supersessions = new Map<string, string>();
  for (const row of db
    .prepare(
      "SELECT note_id, reason FROM memory_note_supersessions WHERE session_id = ?",
    )
    .all(sessionId) as SqlRow[]) {
    supersessions.set(String(row.note_id), String(row.reason));
  }

  const upsertNodeStmt = db.prepare(`
    INSERT INTO memory_tree_nodes (
      session_id, id, scope_key, visibility, known_by_json,
      level, from_note_seq, to_note_seq, source_from_seq, source_to_seq,
      left_child_id, right_child_id, leaf_note_id,
      summary, entity_ids_json, source_digest,
      summary_version, compression_mode, invalidated, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(session_id, scope_key, level, from_note_seq, to_note_seq) DO UPDATE SET
      id = excluded.id,
      left_child_id = excluded.left_child_id,
      right_child_id = excluded.right_child_id,
      leaf_note_id = excluded.leaf_note_id,
      summary = excluded.summary,
      entity_ids_json = excluded.entity_ids_json,
      source_digest = excluded.source_digest,
      summary_version = excluded.summary_version,
      compression_mode = excluded.compression_mode,
      invalidated = 0,
      created_at = excluded.created_at
  `);

  const setOutboxStatusStmt = db.prepare(`
    INSERT INTO memory_compression_outbox (
      session_id, scope_key, status, attempts, last_error, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, scope_key) DO UPDATE SET
      status = excluded.status,
      attempts = memory_compression_outbox.attempts + ?,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `);

  let totalMerged = 0;
  let anyRemaining = false;

  for (const scopeRow of scopeRows) {
    if (totalMerged >= maxMerges) {
      anyRemaining = true;
      break;
    }
    const scopeKey = String(scopeRow.scope_key);
    const scopeStart = performance.now();
    let scopeMerged = 0;
    let scopeInputChars = 0;
    let scopeOutputChars = 0;
    let scopeInputTokens: number | null = null;
    let scopeOutputTokens: number | null = null;
    let scopeTotalTokens: number | null = null;
    let usedLlm = false;

    const now = new Date().toISOString();
    setOutboxStatusStmt.run(sessionId, scopeKey, "processing", 0, null, now, 0);

    try {
      // Step A: Ensure all raw notes in this scope have valid level-0 leaf nodes
      const noteRows = db
        .prepare(
          `SELECT n.* FROM memory_notes n
           LEFT JOIN memory_tree_nodes t
             ON t.session_id = n.session_id
            AND t.scope_key = n.scope_key
            AND t.level = 0
            AND t.leaf_note_id = n.id
           WHERE n.session_id = ? AND n.scope_key = ?
             AND (t.id IS NULL OR t.invalidated = 1)
           ORDER BY n.note_seq ASC`,
        )
        .all(sessionId, scopeKey) as SqlRow[];

      for (const noteRow of noteRows) {
        const noteId = String(noteRow.id);
        const noteSeq = Number(noteRow.note_seq);
        const visibility = String(noteRow.visibility) as "public" | "private";
        const knownByJson = String(noteRow.known_by_json);
        const sourceFromSeq = Number(noteRow.source_from_seq);
        const sourceToSeq = Number(noteRow.source_to_seq);
        const entityIdsJson = String(noteRow.entity_ids_json);
        const rawContent = String(noteRow.content);
        const supReason = supersessions.get(noteId);
        const summary = supReason
          ? `[Superseded: ${supReason}] ${rawContent}`.slice(
              0,
              OPTMEM_MAX_SUMMARY_CHARS,
            )
          : rawContent.slice(0, OPTMEM_MAX_SUMMARY_CHARS);
        const leafId = deterministicTreeNodeId(
          scopeKey,
          0,
          noteSeq,
          noteSeq,
          noteId,
        );
        const digest = computeMemoryDigest({
          leafId,
          summary,
          supReason: supReason ?? null,
        });
        upsertNodeStmt.run(
          sessionId,
          leafId,
          scopeKey,
          visibility,
          knownByJson,
          0,
          noteSeq,
          noteSeq,
          sourceFromSeq,
          sourceToSeq,
          null,
          null,
          noteId,
          summary,
          entityIdsJson,
          digest,
          OPTMEM_SUMMARY_VERSION,
          "leaf",
          String(noteRow.created_at),
        );
      }

      const mergeTwo = async (
        left: InternalNodeRow,
        right: InternalNodeRow,
        targetLevel: number,
      ) => {
        const deterministic = deterministicMergeSummaries(
          {
            summary: left.summary,
            entityIds: left.entityIds,
            sourceFromSeq: left.sourceFromSeq,
            sourceToSeq: left.sourceToSeq,
          },
          {
            summary: right.summary,
            entityIds: right.entityIds,
            sourceFromSeq: right.sourceFromSeq,
            sourceToSeq: right.sourceToSeq,
          },
          OPTMEM_MAX_SUMMARY_CHARS,
        );

        let summary = deterministic.summary;
        let compressionMode: MemoryTreeNode["compressionMode"] =
          "deterministic";
        const inChars = left.summary.length + right.summary.length;
        scopeInputChars += inChars;

        if (compressor) {
          const llmResult = await compressor({
            sessionId,
            scopeKey,
            level: targetLevel,
            leftSummary: left.summary,
            rightSummary: right.summary,
            maxChars: OPTMEM_MAX_SUMMARY_CHARS,
          });
          const cleaned = llmResult.summary.replace(/\s+/gu, " ").trim();
          if (
            cleaned.length > 0 &&
            cleaned.length <= OPTMEM_MAX_SUMMARY_CHARS
          ) {
            summary = cleaned;
            compressionMode = "llm";
            usedLlm = true;
          }
          if (llmResult.inputTokens != null) {
            scopeInputTokens = (scopeInputTokens ?? 0) + llmResult.inputTokens;
          }
          if (llmResult.outputTokens != null) {
            scopeOutputTokens =
              (scopeOutputTokens ?? 0) + llmResult.outputTokens;
          }
          if (llmResult.totalTokens != null) {
            scopeTotalTokens = (scopeTotalTokens ?? 0) + llmResult.totalTokens;
          }
        }

        scopeOutputChars += summary.length;
        const nodeId = deterministicTreeNodeId(
          scopeKey,
          targetLevel,
          left.fromNoteSeq,
          right.toNoteSeq,
        );
        const sourceDigest = computeMemoryDigest({
          leftDigest: left.sourceDigest,
          rightDigest: right.sourceDigest,
          summary,
        });
        upsertNodeStmt.run(
          sessionId,
          nodeId,
          scopeKey,
          left.visibility,
          JSON.stringify(left.knownBy),
          targetLevel,
          left.fromNoteSeq,
          right.toNoteSeq,
          Math.min(left.sourceFromSeq, right.sourceFromSeq),
          Math.max(left.sourceToSeq, right.sourceToSeq),
          left.id,
          right.id,
          null,
          summary,
          JSON.stringify(deterministic.entityIds),
          sourceDigest,
          OPTMEM_SUMMARY_VERSION,
          compressionMode,
          new Date().toISOString(),
        );
        scopeMerged += 1;
        totalMerged += 1;
      };

      // Step B: Recompute invalidated internal nodes bottom-up
      const maxLevelRow = db
        .prepare(
          "SELECT COALESCE(MAX(level), 0) AS max_level FROM memory_tree_nodes WHERE session_id = ? AND scope_key = ?",
        )
        .get(sessionId, scopeKey) as SqlRow;
      let maxLevel = Number(maxLevelRow.max_level);

      const nodeByIdStmt = db.prepare(
        "SELECT * FROM memory_tree_nodes WHERE session_id = ? AND id = ?",
      );

      for (let level = 1; level <= maxLevel; level += 1) {
        if (totalMerged >= maxMerges) {
          anyRemaining = true;
          break;
        }
        const invalidatedRows = db
          .prepare(
            `SELECT * FROM memory_tree_nodes
             WHERE session_id = ? AND scope_key = ? AND level = ? AND invalidated = 1
             ORDER BY from_note_seq ASC`,
          )
          .all(sessionId, scopeKey, level) as SqlRow[];
        for (const rawNode of invalidatedRows) {
          if (totalMerged >= maxMerges) {
            anyRemaining = true;
            break;
          }
          const node = toInternalNode(rawNode);
          if (!node.leftChildId || !node.rightChildId) continue;
          const leftRow = nodeByIdStmt.get(sessionId, node.leftChildId) as
            SqlRow | undefined;
          const rightRow = nodeByIdStmt.get(sessionId, node.rightChildId) as
            SqlRow | undefined;
          if (!leftRow || !rightRow) continue;
          await mergeTwo(
            toInternalNode(leftRow),
            toInternalNode(rightRow),
            level,
          );
        }
      }

      // Step C: Build binary merge pairs level by level within this scope
      for (let level = 0; level <= maxLevel + 16; level += 1) {
        if (totalMerged >= maxMerges) {
          anyRemaining = true;
          break;
        }
        const levelNodes = (
          db
            .prepare(
              `SELECT * FROM memory_tree_nodes
               WHERE session_id = ? AND scope_key = ? AND level = ?
               ORDER BY from_note_seq ASC`,
            )
            .all(sessionId, scopeKey, level) as SqlRow[]
        ).map(toInternalNode);

        if (levelNodes.length < 2) break;

        const parentRows = (
          db
            .prepare(
              `SELECT * FROM memory_tree_nodes
               WHERE session_id = ? AND scope_key = ? AND level = ?`,
            )
            .all(sessionId, scopeKey, level + 1) as SqlRow[]
        ).map(toInternalNode);
        const coveredIds = new Set<string>();
        for (const parent of parentRows) {
          if (parent.leftChildId) coveredIds.add(parent.leftChildId);
          if (parent.rightChildId) coveredIds.add(parent.rightChildId);
        }

        const uncovered = levelNodes.filter((node) => !coveredIds.has(node.id));
        if (uncovered.length < 2) {
          if (level >= maxLevel) break;
          continue;
        }

        for (let idx = 0; idx + 1 < uncovered.length; idx += 2) {
          if (totalMerged >= maxMerges) {
            anyRemaining = true;
            break;
          }
          await mergeTwo(uncovered[idx], uncovered[idx + 1], level + 1);
          maxLevel = Math.max(maxLevel, level + 1);
        }
      }

      const finishedAt = new Date().toISOString();
      if (scopeMerged > 0) {
        db.prepare(
          `INSERT INTO memory_compression_runs (
            id, session_id, scope_key, mode, nodes_merged,
            input_chars, output_chars, input_tokens, output_tokens, total_tokens,
            latency_ms, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?)`,
        ).run(
          randomUUID(),
          sessionId,
          scopeKey,
          usedLlm ? "llm" : "deterministic",
          scopeMerged,
          scopeInputChars,
          scopeOutputChars,
          scopeInputTokens,
          scopeOutputTokens,
          scopeTotalTokens,
          Math.max(0, Math.round(performance.now() - scopeStart)),
          finishedAt,
        );
      }

      const scopeHasRemainingInvalidated = Boolean(
        db
          .prepare(
            "SELECT 1 AS found FROM memory_tree_nodes WHERE session_id = ? AND scope_key = ? AND invalidated = 1 LIMIT 1",
          )
          .get(sessionId, scopeKey),
      );
      const nextStatus =
        anyRemaining || scopeHasRemainingInvalidated ? "pending" : "idle";
      setOutboxStatusStmt.run(
        sessionId,
        scopeKey,
        nextStatus,
        0,
        null,
        finishedAt,
        0,
      );
      if (nextStatus === "pending") anyRemaining = true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const failedAt = new Date().toISOString();
      setOutboxStatusStmt.run(
        sessionId,
        scopeKey,
        "failed",
        1,
        msg.slice(0, 500),
        failedAt,
        1,
      );
      db.prepare(
        `INSERT INTO memory_compression_runs (
          id, session_id, scope_key, mode, nodes_merged,
          input_chars, output_chars, input_tokens, output_tokens, total_tokens,
          latency_ms, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?)`,
      ).run(
        randomUUID(),
        sessionId,
        scopeKey,
        compressor ? "llm" : "deterministic",
        scopeMerged,
        scopeInputChars,
        scopeOutputChars,
        scopeInputTokens,
        scopeOutputTokens,
        scopeTotalTokens,
        Math.max(0, Math.round(performance.now() - scopeStart)),
        failedAt,
      );
      anyRemaining = true;
    }
  }

  return { merged: totalMerged, pending: anyRemaining };
}

export async function rebuildMemoryTreeForSession(
  db: DatabaseSync,
  sessionId: string,
  options: Omit<ReconcileMemoryOptions, "maxMerges"> = {},
): Promise<{ merged: number }> {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM memory_tree_nodes WHERE session_id = ?").run(
      sessionId,
    );
    const now = new Date().toISOString();
    const scopes = db
      .prepare(
        "SELECT DISTINCT scope_key FROM memory_notes WHERE session_id = ?",
      )
      .all(sessionId) as SqlRow[];
    const upsertOutbox = db.prepare(`
      INSERT INTO memory_compression_outbox (
        session_id, scope_key, status, attempts, last_error, updated_at
      ) VALUES (?, ?, 'pending', 0, NULL, ?)
      ON CONFLICT(session_id, scope_key) DO UPDATE SET
        status = 'pending',
        last_error = NULL,
        updated_at = excluded.updated_at
    `);
    for (const row of scopes) {
      upsertOutbox.run(sessionId, String(row.scope_key), now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  let total = 0;
  while (true) {
    const step = await reconcileMemoryTreeForSession(db, sessionId, {
      ...options,
      maxMerges: 128,
    });
    total += step.merged;
    if (!step.pending || step.merged === 0) break;
  }
  return { merged: total };
}

export function recoverStaleMemoryOutbox(db: DatabaseSync): number {
  const result = db
    .prepare(
      `UPDATE memory_compression_outbox
       SET status = 'pending', updated_at = ?
       WHERE status = 'processing'`,
    )
    .run(new Date().toISOString());
  return Number(result.changes ?? 0);
}

export function scheduleMemoryReconcile(
  db: DatabaseSync,
  sessionId: string,
  options: ReconcileMemoryOptions = {},
): Promise<{ merged: number; pending: boolean }> {
  const existing = activeMemoryJobs.get(sessionId);
  if (existing) {
    return existing;
  }
  const job = reconcileMemoryTreeForSession(db, sessionId, options).finally(
    () => {
      if (activeMemoryJobs.get(sessionId) === job) {
        activeMemoryJobs.delete(sessionId);
      }
    },
  );
  activeMemoryJobs.set(sessionId, job);
  return job;
}

export async function awaitPendingMemoryJobs(
  sessionId?: string,
): Promise<void> {
  if (sessionId !== undefined) {
    await activeMemoryJobs.get(sessionId);
    return;
  }
  await Promise.allSettled([...activeMemoryJobs.values()]);
}

export function createLlmMemoryCompressor(input: {
  db: GameDatabase;
  session: StoredSession;
  providerKey: string;
  providerBaseURL?: string;
  generateText?: Parameters<typeof runAgent>[1] extends infer O
    ? O extends { generateText?: infer G }
      ? G
      : never
    : never;
}): MemoryLlmCompressor {
  return async ({ leftSummary, rightSummary, maxChars }) => {
    const attemptIds = new Map<number, string>();
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let totalTokens: number | null = null;

    const summary = await runAgent<string>(
      {
        provider: input.session.ai.provider,
        model: input.session.ai.model,
        requestBudget: 1,
        tokenBudget: 4_000,
        onAttemptStart: (event) => {
          const record = input.db.startAiRequest({
            sessionId: input.session.id,
            kind: "memory_compress",
            attempt: event.step,
            provider: event.provider,
            model: event.model,
          });
          attemptIds.set(event.step, record.id);
        },
        onAttemptFinish: (event) => {
          const id = attemptIds.get(event.step);
          if (!id) return;
          attemptIds.delete(event.step);
          inputTokens = event.usage?.inputTokens ?? inputTokens;
          outputTokens = event.usage?.outputTokens ?? outputTokens;
          totalTokens = event.usage?.totalTokens ?? totalTokens;
          input.db.finishAiRequest(id, {
            status: event.status === "succeeded" ? "succeeded" : "failed",
            usage: event.usage
              ? {
                  ...event.usage,
                  cachedInputTokens: event.cachedInputTokens,
                  reasoningTokens: event.reasoningTokens,
                }
              : undefined,
            latencyMs: event.latencyMs,
            finishReason: event.finishReason,
            runOutcome: event.status === "succeeded" ? "accepted" : "failed",
          });
        },
        prepare: () => {
          const model = modelFor(
            input.session,
            input.providerKey,
            input.providerBaseURL,
          );
          const providerOptions = providerOptionsFor(input.session);
          const reasoning = reasoningFor(input.session);
          const request = {
            model,
            system:
              "Merge two chronological RPG memory summaries into one concise, factual summary without inventing new facts or leaking secrets. Return plain text only.",
            prompt: `Max chars: ${maxChars}\nOlder: ${leftSummary}\nNewer: ${rightSummary}`,
            outputMode: "legacy" as const,
            ...(providerOptions ? { providerOptions } : {}),
            ...(reasoning ? { reasoning } : {}),
          };
          return {
            request,
            validate: ({ text }) => {
              const cleaned = text.replace(/\s+/gu, " ").trim();
              if (!cleaned) {
                return {
                  kind: "repair" as const,
                  reason: "Ringkasan kompresi kosong.",
                  suppressPreviousResponse: false,
                  classification: "response_schema_invalid" as const,
                };
              }
              return {
                kind: "accepted" as const,
                value:
                  cleaned.length <= maxChars
                    ? cleaned
                    : `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`,
              };
            },
            repair: ({ reason }) => ({
              ...request,
              prompt: `${request.prompt}\n\nFix: ${reason}`,
            }),
          };
        },
      },
      input.generateText ? { generateText: input.generateText } : {},
    );

    return {
      summary,
      inputTokens,
      outputTokens,
      totalTokens,
    };
  };
}
