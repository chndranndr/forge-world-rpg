import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  beginOpening,
  commandSessionQuest,
  exportSave,
  getRun,
  getSession,
  getSessionQuests,
  getSessionWorld,
  importSave,
  listMessages,
  requestChoices,
  submitTurn,
  useItem,
  type PlayerItemEffect,
  type QuestCommand,
  type RunRecord,
  type SessionQuest,
  type SessionQuestList,
  type SessionSummaryRecord,
  type SessionWorldView,
} from "../api";
import { StoryMarkdown } from "./StoryMarkdown";
import {
  currentSessionLoad,
  latestSceneMessages,
  messageAuthor,
} from "../session-view-model";
import FieldNotesPanel, { type FieldNoteCategory } from "./FieldNotesPanel";
import StoryRecapPanel from "./StoryRecapPanel";
import { createUuid } from "../../shared/uuid";
import type { Choice } from "../../shared/engine.js";
import { type ItemDefinition, type Message } from "../types";

const StoryMessageBody = memo(function StoryMessageBody({
  message,
}: {
  message: Pick<Message, "role" | "content">;
}) {
  return message.role === "NARRATOR" || message.role === "NPC" ? (
    <StoryMarkdown content={message.content} />
  ) : (
    <p>{message.content}</p>
  );
});

interface SessionViewProps {
  sessionId: string;
  onBack: () => void;
  onOpenSettings: () => void;
  focusMode: boolean;
  onFocusModeChange: (focusMode: boolean) => void;
  textSize: "normal" | "large";
  onTextSizeChange: (size: "normal" | "large") => void;
}

type RunKind = "opening" | "turn" | "choices" | "item" | "quest";

interface BoundChoices {
  list: Choice[];
  boundRevision: number;
}

interface StoredRun {
  kind: RunKind;
  requestId: string;
  expectedRevision: number;
  input?: string;
  itemId?: string;
  questCommand?: QuestCommand;
}

const RUN_KINDS: RunKind[] = ["opening", "turn", "choices", "item", "quest"];

function runStorageKey(sessionId: string, kind: RunKind): string {
  return `fworld:run:${encodeURIComponent(sessionId)}:${kind}`;
}

function choicesStorageKey(sessionId: string): string {
  return `fworld:choices:${encodeURIComponent(sessionId)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isChoice(value: unknown): value is Choice {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    value.id.trim() !== "" &&
    typeof value.label === "string" &&
    value.label.trim() !== "" &&
    Object.keys(value).every((key) => key === "id" || key === "label")
  );
}

function isChoiceList(value: unknown): value is Choice[] {
  return Array.isArray(value) && value.length <= 3 && value.every(isChoice);
}

function isQuestCommand(value: unknown): value is QuestCommand {
  if (!isObject(value)) return false;
  switch (value.type) {
    case "accept":
    case "abandon":
      return (
        typeof value.questId === "string" &&
        value.questId.trim() !== "" &&
        Object.keys(value).every((key) => key === "type" || key === "questId")
      );
    case "switch_side":
      return (
        typeof value.fromQuestId === "string" &&
        value.fromQuestId.trim() !== "" &&
        typeof value.toQuestId === "string" &&
        value.toQuestId.trim() !== "" &&
        value.fromQuestId !== value.toQuestId &&
        Object.keys(value).every(
          (key) =>
            key === "type" || key === "fromQuestId" || key === "toQuestId",
        )
      );
    default:
      return false;
  }
}

function readCachedChoices(sessionId: string): BoundChoices | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(choicesStorageKey(sessionId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (
      !isObject(value) ||
      typeof value.boundRevision !== "number" ||
      !Number.isSafeInteger(value.boundRevision) ||
      !isChoiceList(value.list)
    ) {
      return null;
    }
    return { list: value.list, boundRevision: value.boundRevision };
  } catch {
    return null;
  }
}

function readPendingRun(sessionId: string): StoredRun | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    for (const kind of RUN_KINDS) {
      const raw = sessionStorage.getItem(runStorageKey(sessionId, kind));
      if (!raw) continue;
      const stored: unknown = JSON.parse(raw);
      if (
        !isObject(stored) ||
        stored.kind !== kind ||
        typeof stored.requestId !== "string" ||
        typeof stored.expectedRevision !== "number" ||
        !Number.isSafeInteger(stored.expectedRevision)
      ) {
        continue;
      }
      if (kind === "quest") {
        if (!isQuestCommand(stored.questCommand)) continue;
        return {
          kind,
          requestId: stored.requestId,
          expectedRevision: stored.expectedRevision,
          questCommand: stored.questCommand,
        };
      }
      return {
        kind,
        requestId: stored.requestId,
        expectedRevision: stored.expectedRevision,
        ...(typeof stored.input === "string" ? { input: stored.input } : {}),
        ...(typeof stored.itemId === "string" ? { itemId: stored.itemId } : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function savePendingRun(sessionId: string, run: StoredRun): void {
  if (typeof sessionStorage === "undefined") {
    throw new Error("Session storage tidak tersedia untuk menyimpan ID run.");
  }
  sessionStorage.setItem(
    runStorageKey(sessionId, run.kind),
    JSON.stringify(run),
  );
}

function clearPendingRun(sessionId: string, run: StoredRun): void {
  try {
    sessionStorage.removeItem(runStorageKey(sessionId, run.kind));
  } catch {
    // Status terminal sudah diketahui; storage bisa dibersihkan saat sesi berikutnya.
  }
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : fallback;
}

function effectLabel(effect: PlayerItemEffect): string {
  switch (effect.type) {
    case "ATTRIBUTE_CHANGE":
    case "RESOURCE_CHANGE":
    case "RELATIONSHIP_CHANGE":
      return `${effect.target} ${effect.operation} ${effect.value}`;
    case "ADD_ITEM":
    case "REMOVE_ITEM":
      return `${effect.type === "ADD_ITEM" ? "+" : "-"}${effect.quantity} ${effect.target}`;
  }
}

function itemStatus(item: ItemDefinition, quantity: number): string {
  if (quantity <= 0) return "Habis";
  return item.consumable ? "Consumable" : "Permanent";
}

function questStatusLabel(status: SessionQuest["status"]): string {
  switch (status) {
    case "locked":
      return "Terkunci";
    case "available":
      return "Tersedia";
    case "active":
      return "Aktif";
    case "completed":
      return "Selesai";
    case "failed":
      return "Gagal";
    case "abandoned":
      return "Ditinggalkan";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

const QUEST_JOURNAL_GROUPS: Array<{
  label: string;
  statuses: SessionQuest["status"][];
}> = [
  { label: "Sedang berjalan", statuses: ["active"] },
  { label: "Bisa diambil", statuses: ["available", "locked"] },
  { label: "Selesai", statuses: ["completed"] },
  { label: "Gagal atau ditinggalkan", statuses: ["failed", "abandoned"] },
];

function questEffectText(
  effect: NonNullable<SessionQuest["rewards"]>[number],
): string {
  const target =
    effect.kind === "relationship"
      ? `${effect.name} (${effect.npcName ?? "seseorang"})`
      : effect.name;
  switch (effect.operation) {
    case "add":
      return effect.kind === "item"
        ? `${target} ×${effect.amount}`
        : `${target} +${effect.amount}`;
    case "subtract":
      return `${target} −${effect.amount}`;
    case "remove":
      return `Kehilangan ${target} ×${effect.amount}`;
    case "set":
      return `${target} menjadi ${effect.amount}`;
    default: {
      const exhaustive: never = effect.operation;
      return exhaustive;
    }
  }
}

function questStageStatusLabel(
  status: SessionQuest["stages"][number]["status"],
): string {
  switch (status) {
    case "locked":
      return "Terkunci";
    case "active":
      return "Berjalan";
    case "completed":
      return "Selesai";
    case "skipped":
      return "Dilewati";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export default function SessionView({
  sessionId,
  onBack,
  onOpenSettings,
  focusMode,
  onFocusModeChange,
  textSize,
  onTextSizeChange,
}: SessionViewProps) {
  const [record, setRecord] = useState<SessionSummaryRecord | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [loadedWorldView, setWorldView] = useState<SessionWorldView | null>(
    null,
  );
  const [worldError, setWorldError] = useState<string | null>(null);
  const [nextBeforeSequence, setNextBeforeSequence] = useState<number | null>(
    null,
  );
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [questList, setQuestList] = useState<SessionQuestList | null>(null);
  const [questLoading, setQuestLoading] = useState(true);
  const [questError, setQuestError] = useState<string | null>(null);
  const [questNotice, setQuestNotice] = useState<{
    kind: "status" | "error";
    message: string;
  } | null>(null);
  const [notesCategory, setNotesCategory] =
    useState<FieldNoteCategory>("player");
  const [notesOpen, setNotesOpen] = useState(false);
  const [showChoices, setShowChoices] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [choices, setChoices] = useState<BoundChoices | null>(() =>
    readCachedChoices(sessionId),
  );
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [pendingRun, setPendingRun] = useState<StoredRun | null>(() =>
    readPendingRun(sessionId),
  );
  const [retryAction, setRetryAction] = useState<StoredRun | null>(null);
  const busyRef = useRef(false);
  const resumedRef = useRef(false);
  const wasFocusModeRef = useRef(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const focusToggleRef = useRef<HTMLButtonElement>(null);
  const focusExitRef = useRef<HTMLButtonElement>(null);
  const overflowRef = useRef<HTMLDetailsElement>(null);
  const storyRef = useRef<HTMLDivElement>(null);
  const suggestionsRef = useRef<HTMLElement>(null);
  const questRequestRef = useRef(0);
  const loadRequestRef = useRef(0);

  useEffect(() => {
    if (error && !notesOpen) errorRef.current?.focus();
  }, [error, notesOpen]);
  useEffect(() => {
    if (!focusMode || notesOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onFocusModeChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [focusMode, notesOpen, onFocusModeChange]);
  useEffect(() => {
    if (focusMode && !wasFocusModeRef.current) focusExitRef.current?.focus();
    if (!focusMode && wasFocusModeRef.current) focusToggleRef.current?.focus();
    wasFocusModeRef.current = focusMode;
  }, [focusMode]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () =>
      setKeyboardOpen(viewport.height < window.innerHeight - 160);
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);

  function createRunRequestId(): string | null {
    try {
      return createUuid();
    } catch {
      setError(
        "Browser ini tidak mendukung pembuatan ID aman. Gunakan browser terbaru.",
      );
      return null;
    }
  }

  const loadQuests = useCallback(async (): Promise<SessionQuestList | null> => {
    const request = ++questRequestRef.current;
    setQuestLoading(true);
    setQuestList(null);
    setQuestError(null);
    setQuestNotice(null);
    try {
      const loaded = await getSessionQuests(sessionId);
      if (request !== questRequestRef.current) return null;
      setQuestList(loaded);
      return loaded;
    } catch (error) {
      if (request === questRequestRef.current) {
        setQuestError(errorText(error, "Daftar misi gagal dimuat."));
      }
      return null;
    } finally {
      if (request === questRequestRef.current) setQuestLoading(false);
    }
  }, [sessionId]);

  const load = useCallback(async () => {
    const request = ++loadRequestRef.current;
    setWorldView(null);
    setWorldError(null);
    setLoading(true);
    try {
      const [loadedSession, history] = await Promise.all([
        getSession(sessionId),
        listMessages(sessionId),
      ]);
      if (request !== loadRequestRef.current) return null;
      setRecord(loadedSession);
      setMessages(history.messages);
      setNextBeforeSequence(history.nextBeforeSequence);
      setLoadError(null);
      try {
        const world = await getSessionWorld(sessionId);
        if (request === loadRequestRef.current) {
          setWorldView(world);
          setWorldError(null);
        }
      } catch (error) {
        if (request === loadRequestRef.current) {
          setWorldView(null);
          setWorldError(errorText(error, "Data dunia sesi gagal dimuat."));
        }
      }
      return currentSessionLoad(
        { session: loadedSession, request },
        request,
        loadRequestRef.current,
      );
    } catch (error) {
      if (request !== loadRequestRef.current) return null;
      if (request === loadRequestRef.current) {
        setLoadError(errorText(error, "Session gagal dimuat."));
        setWorldError(errorText(error, "Data sesi gagal dimuat."));
      }
      throw error;
    } finally {
      if (request === loadRequestRef.current) setLoading(false);
    }
  }, [sessionId]);

  async function loadOlderMessages() {
    if (nextBeforeSequence === null || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await listMessages(sessionId, {
        beforeSequence: nextBeforeSequence,
      });
      setMessages((current) => [...page.messages, ...current]);
      setNextBeforeSequence(page.nextBeforeSequence);
    } catch (error) {
      setError(errorText(error, "Riwayat sebelumnya gagal dimuat."));
    } finally {
      setLoadingOlder(false);
    }
  }

  useEffect(() => {
    void load().catch(() => {});
    return () => {
      loadRequestRef.current++;
    };
  }, [load]);
  useEffect(() => {
    void loadQuests();
  }, [loadQuests]);

  const session = record?.value;

  const callRun = useCallback(
    (run: StoredRun): Promise<RunRecord> => {
      switch (run.kind) {
        case "opening":
          return beginOpening(sessionId, run.requestId, run.expectedRevision);
        case "turn":
          return submitTurn(
            sessionId,
            run.requestId,
            run.expectedRevision,
            run.input ?? "",
          );
        case "choices":
          return requestChoices(sessionId, run.requestId, run.expectedRevision);
        case "item":
          return useItem(
            sessionId,
            run.itemId ?? "",
            run.requestId,
            run.expectedRevision,
          );
        case "quest": {
          if (!run.questCommand)
            throw new Error("Perintah misi tidak tersedia.");
          return commandSessionQuest(
            sessionId,
            run.requestId,
            run.expectedRevision,
            run.questCommand,
          );
        }
      }
    },
    [sessionId],
  );

  const executeRun = useCallback(
    async (stored: StoredRun, resume: boolean): Promise<boolean> => {
      if (busyRef.current) return false;
      busyRef.current = true;
      setBusy(true);
      setPendingRun(stored);
      setError(null);
      setSavedNote(null);
      try {
        savePendingRun(sessionId, stored);
      } catch (error) {
        setPendingRun(null);
        setError(errorText(error, "Request ID tidak dapat disimpan."));
        busyRef.current = false;
        setBusy(false);
        return false;
      }
      let run: RunRecord;
      try {
        if (resume) {
          try {
            run = await getRun(sessionId, stored.requestId);
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 404)
              throw error;
            run = await callRun(stored);
          }
        } else {
          run = await callRun(stored);
        }
        while (run.status === "running") {
          await new Promise((resolve) => window.setTimeout(resolve, 700));
          run = await getRun(sessionId, stored.requestId);
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          clearPendingRun(sessionId, stored);
          setPendingRun(null);
          setChoices(null);
          await Promise.all([load().catch(() => {}), loadQuests()]);
          if (stored.kind === "quest") {
            setQuestNotice({
              kind: "error",
              message:
                "Sesi berubah sebelum perintah misi diterapkan. Daftar misi dimuat ulang.",
            });
          }
          setError(
            `Data berubah di backend. Data terbaru dimuat ulang: ${errorText(error, "Konflik data.")}`,
          );
        } else {
          setPendingRun(stored);
          setError(
            `Status run belum diketahui. ID yang sama tetap disimpan: ${errorText(error, "Backend tidak tersedia.")}`,
          );
          if (stored.kind === "quest") {
            setQuestNotice({
              kind: "error",
              message:
                "Status perintah misi belum diketahui. Periksa lagi status run sebelum mencoba tindakan lain.",
            });
          }
        }
        busyRef.current = false;
        setBusy(false);
        return false;
      }

      clearPendingRun(sessionId, stored);
      setPendingRun(null);
      setRetryAction(null);
      let loaded: { session: SessionSummaryRecord; request: number } | null;
      try {
        loaded = await load();
      } catch (error) {
        const request = loadRequestRef.current;
        const questsLoaded = await loadQuests();
        if (request !== loadRequestRef.current) {
          busyRef.current = false;
          setBusy(false);
          return run.status === "succeeded";
        }
        if (stored.kind === "quest") {
          setQuestNotice({
            kind: "error",
            message: questsLoaded
              ? "Run selesai, tetapi data sesi gagal dimuat. Daftar misi diperbarui."
              : "Run selesai, tetapi data sesi dan misi gagal dimuat.",
          });
        }
        setError(
          `Run selesai (${run.status}), tetapi data terbaru gagal dimuat: ${errorText(error, "Backend tidak tersedia.")}`,
        );
        busyRef.current = false;
        setBusy(false);
        return run.status === "succeeded";
      }
      if (!loaded || loaded.request !== loadRequestRef.current) {
        if (run.status !== "succeeded") {
          setError(
            run.error
              ? `${run.error.code}: ${run.error.message}`
              : `Run ${run.status}.`,
          );
        }
        busyRef.current = false;
        setBusy(false);
        return run.status === "succeeded";
      }
      const latest = loaded.session;
      const refreshedQuests = await loadQuests();
      if (loaded.request !== loadRequestRef.current) {
        if (run.status !== "succeeded") {
          setError(
            run.error
              ? `${run.error.code}: ${run.error.message}`
              : `Run ${run.status}.`,
          );
        }
        busyRef.current = false;
        setBusy(false);
        return run.status === "succeeded";
      }
      const questsReconciled =
        refreshedQuests !== null &&
        refreshedQuests.revision === latest.revision;
      const questRefreshMessage =
        refreshedQuests === null
          ? "Daftar misi gagal dimuat. Coba muat ulang misi."
          : "Daftar misi belum cocok dengan revisi sesi.";
      if (stored.kind === "quest") {
        const succeeded = run.status === "succeeded";
        const failureMessage = run.error
          ? `${run.error.code}: ${run.error.message}`
          : `Run ${run.status}.`;
        const message = succeeded
          ? questsReconciled
            ? "Perintah misi selesai; daftar misi diperbarui."
            : questRefreshMessage
          : `Perintah misi gagal: ${failureMessage} ${
              questsReconciled
                ? "Daftar misi dimuat ulang."
                : questRefreshMessage
            }`;
        setQuestNotice({
          kind: succeeded && questsReconciled ? "status" : "error",
          message,
        });
      }
      if (run.status !== "succeeded") {
        setChoices(null);
        setError(
          run.error
            ? `${run.error.code}: ${run.error.message}`
            : `Run ${run.status}.`,
        );
        if (stored.kind !== "item" && stored.kind !== "quest") {
          const requestId = createRunRequestId();
          if (requestId) {
            setRetryAction({
              ...stored,
              requestId,
              expectedRevision: latest.revision,
            });
          }
        }
        busyRef.current = false;
        setBusy(false);
        return false;
      }
      if (stored.kind === "choices") {
        const boundRevision = run.result?.boundRevision;
        const nextChoices: unknown = run.result?.choices ?? [];
        if (
          boundRevision === undefined ||
          boundRevision !== latest.revision ||
          !isChoiceList(nextChoices)
        ) {
          setChoices(null);
          setError(
            boundRevision !== undefined && boundRevision !== latest.revision
              ? "Pilihan dibuang karena sesi berubah saat dibuat."
              : "Respons saran aksi tidak valid. Silakan minta saran lagi.",
          );
          busyRef.current = false;
          setBusy(false);
          return false;
        }
        setChoices({ list: nextChoices, boundRevision });
        setShowChoices(true);
        setSavedNote(
          nextChoices.length
            ? "Saran aksi diperbarui untuk revisi ini."
            : "Belum ada saran aksi untuk revisi ini.",
        );
      } else {
        const nextChoices: unknown = run.result?.choices ?? [];
        if (isChoiceList(nextChoices)) {
          setChoices({ list: nextChoices, boundRevision: latest.revision });
          setShowChoices(nextChoices.length > 0);
        } else {
          setChoices(null);
          setError(
            "Respons saran aksi tidak valid. Minta saran secara manual.",
          );
        }
        setSavedNote(
          stored.kind === "opening"
            ? "Scene awal tersimpan."
            : stored.kind === "item"
              ? "Item digunakan."
              : stored.kind === "quest"
                ? "Misi diperbarui."
                : "Turn tersimpan.",
        );
      }
      busyRef.current = false;
      setBusy(false);
      return true;
    },
    [callRun, load, loadQuests, sessionId],
  );

  useEffect(() => {
    if (resumedRef.current || !pendingRun) return;
    resumedRef.current = true;
    void executeRun(pendingRun, true);
  }, [executeRun, pendingRun]);

  useEffect(() => {
    if (record && choices && choices.boundRevision !== record.revision)
      setChoices(null);
  }, [choices, record?.revision]);

  useEffect(() => {
    try {
      if (choices) {
        sessionStorage.setItem(
          choicesStorageKey(sessionId),
          JSON.stringify(choices),
        );
      } else {
        sessionStorage.removeItem(choicesStorageKey(sessionId));
      }
    } catch {
      // Suggestions remain available in memory when browser storage is unavailable.
    }
  }, [choices, sessionId]);

  if (!session || !record) {
    return (
      <section className="session-panel">
        <p role={loadError ? "alert" : "status"}>
          {loadError ?? (loading ? "Memuat sesi…" : "Session tidak ditemukan.")}
        </p>
        {loadError && (
          <button type="button" onClick={() => void load().catch(() => {})}>
            Coba lagi
          </button>
        )}
        <button type="button" onClick={onBack}>
          ← Perpustakaan
        </button>
      </section>
    );
  }

  const def = session.definitionSnapshot;
  const state = session.state;
  const sessionRevision = record.revision;

  async function startRun(
    kind: RunKind,
    data: {
      input?: string;
      itemId?: string;
      questCommand?: QuestCommand;
      expectedRevision?: number;
    },
  ) {
    if (busyRef.current || pendingRun) return false;
    const requestId = createRunRequestId();
    if (!requestId) return false;
    const stored: StoredRun = {
      kind,
      requestId,
      expectedRevision: data.expectedRevision ?? sessionRevision,
      ...(data.input === undefined ? {} : { input: data.input }),
      ...(data.itemId === undefined ? {} : { itemId: data.itemId }),
      ...(data.questCommand === undefined
        ? {}
        : { questCommand: data.questCommand }),
    };
    return executeRun(stored, false);
  }

  function handleOpening() {
    return startRun("opening", {});
  }

  async function sendAction(action: string, expectedRevision?: number) {
    if (!action.trim() || busyRef.current) return;
    const succeeded = await startRun("turn", {
      input: action.trim(),
      expectedRevision,
    });
    if (succeeded) setInput("");
  }

  function handleUseItem(itemId: string) {
    if (busyRef.current) return;
    return startRun("item", { itemId });
  }

  async function reloadQuestData() {
    let loaded: { session: SessionSummaryRecord; request: number } | null =
      null;
    let sessionError: string | null = null;
    try {
      loaded = await load();
      if (!loaded) return;
    } catch (error) {
      sessionError = errorText(error, "Sesi gagal dimuat.");
      loaded = null;
    }
    const request = loadRequestRef.current;
    const refreshedQuests = await loadQuests();
    if (request !== loadRequestRef.current) return;
    if (sessionError) {
      setQuestNotice({
        kind: "error",
        message: `Data sesi gagal dimuat: ${sessionError}`,
      });
    } else if (
      !loaded ||
      refreshedQuests === null ||
      refreshedQuests.revision !== loaded.session.revision
    ) {
      setQuestNotice({
        kind: "error",
        message: "Daftar misi belum cocok dengan revisi sesi.",
      });
    } else {
      setQuestNotice({
        kind: "status",
        message: "Daftar misi dimuat ulang.",
      });
    }
  }

  async function handleQuestCommand(command: QuestCommand) {
    if (!record || !questList || questList.revision !== record.revision) {
      setQuestNotice({
        kind: "error",
        message: "Daftar misi belum sesuai dengan sesi. Muat ulang misi.",
      });
      void reloadQuestData();
      return;
    }
    if (busyRef.current || pendingRun) return;
    setQuestNotice({
      kind: "status",
      message: "Perintah misi sedang diproses.",
    });
    const succeeded = await startRun("quest", {
      questCommand: command,
      expectedRevision: questList.revision,
    });
    if (!succeeded && !busyRef.current) {
      setQuestNotice((current) =>
        current?.message === "Perintah misi sedang diproses."
          ? {
              kind: "error",
              message:
                "Perintah misi tidak dapat dimulai. Periksa pesan status di cerita.",
            }
          : current,
      );
    }
  }

  async function handleExport() {
    setError(null);
    try {
      const bundle = await exportSave(sessionId);
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `fworld-save-${def.title.replace(/\s+/g, "-").toLowerCase()}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(errorText(err, "Export gagal."));
    }
  }

  async function handleImport(file: File) {
    setError(null);
    try {
      const parsed: unknown = JSON.parse(await file.text());
      await importSave(parsed);
      onBack();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await reloadQuestData();
      }
      setError(errorText(err, "Import gagal."));
    }
  }

  async function handleRetry() {
    if (pendingRun) {
      await executeRun(pendingRun, true);
    } else if (retryAction) {
      const action = retryAction;
      setRetryAction(null);
      await executeRun(action, false);
    }
  }
  function closeOverflow() {
    if (overflowRef.current) overflowRef.current.open = false;
  }

  function openOverflow() {
    if (!overflowRef.current) return;
    overflowRef.current.open = true;
    overflowRef.current.querySelector("summary")?.focus();
  }

  function scrollToStory() {
    storyRef.current?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
      block: "start",
    });
  }

  function revealChoices() {
    setShowChoices(true);
    window.requestAnimationFrame(() =>
      suggestionsRef.current?.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
        block: "center",
      }),
    );
  }

  const choicesAvailable =
    choices !== null && choices.boundRevision === record.revision;
  const activeChoices = choicesAvailable ? choices.list : [];

  const lastCheck = [...messages].reverse().find((message) => message.check);
  const turnCount = record.turnCount;
  const { narration: latestNarrator, dialogue: latestNpc } =
    latestSceneMessages(messages);
  const latestTurnId = latestNarrator?.turnId ?? latestNpc?.turnId ?? null;
  const latestMessages = latestTurnId
    ? messages.filter((message) => message.turnId === latestTurnId)
    : [];
  const npcNames = Object.fromEntries(
    def.npcs.map((npc) => [npc.id, npc.name]),
  );
  const worldView =
    loadedWorldView?.revision === record.revision ? loadedWorldView : null;
  const worldStale =
    loadedWorldView !== null && loadedWorldView.revision !== record.revision;
  const locationLabel =
    worldView?.location?.name ??
    state.world.location ??
    "Lokasi belum ditentukan";
  const sessionTitle = def.title || "Sesi tanpa judul";
  const questsCurrent =
    questList !== null && questList.revision === record.revision;
  const visibleQuests =
    questList && questList.revision === record.revision
      ? questList.quests.filter((quest) => quest.status !== "locked")
      : [];
  const questActionsDisabled =
    busy || pendingRun !== null || questLoading || !questsCurrent;
  const worldNotice = !worldView && (
    <>
      <p
        className={worldError ? "error" : "hint"}
        role={worldError ? "alert" : "status"}
      >
        {worldError ??
          (worldStale
            ? "Data dunia belum sesuai dengan revisi sesi."
            : "Memuat data dunia…")}
      </p>
      {(worldError || worldStale) && (
        <button
          type="button"
          onClick={() => void load().catch(() => {})}
          disabled={busy || pendingRun !== null}
        >
          Muat ulang data dunia
        </button>
      )}
    </>
  );
  const noteSections = {
    player: (
      <section className="notes-category" aria-label="Profil pemain">
        <div className="person-head">
          <div className="avatar" aria-hidden="true">
            {def.player.name.trim().slice(0, 1).toUpperCase() || "?"}
          </div>
          <div className="person-copy">
            <h3>{def.player.name || "(tanpa nama)"}</h3>
            {def.player.description && (
              <p className="hint">{def.player.description}</p>
            )}
          </div>
        </div>
        {def.player.background && (
          <p className="hint">Latar belakang: {def.player.background}</p>
        )}
        {def.player.personality && (
          <p className="hint">Kepribadian: {def.player.personality}</p>
        )}
        {def.player.notes && (
          <p className="hint">Catatan: {def.player.notes}</p>
        )}
        <h3>Atribut</h3>
        {def.attributes.length === 0 && (
          <p className="hint">Tidak ada atribut.</p>
        )}
        <div className="stat-list">
          {def.attributes.map((attribute) => {
            const value =
              state.attributes[attribute.id] ?? attribute.defaultValue;
            return (
              <div key={attribute.id} className="stat-row">
                <div className="row">
                  <span>{attribute.name}</span>
                  <strong>
                    {value} ({attribute.min}–{attribute.max})
                  </strong>
                </div>
                <meter
                  min={attribute.min}
                  max={attribute.max}
                  value={value}
                  aria-label={`${attribute.name}: ${value} (${attribute.min}–${attribute.max})`}
                />
                {attribute.description && (
                  <p className="hint">{attribute.description}</p>
                )}
              </div>
            );
          })}
        </div>
        <h3>Sumber daya</h3>
        {def.resources.length === 0 && (
          <p className="hint">Tidak ada sumber daya.</p>
        )}
        <div className="stat-list">
          {def.resources.map((resource) => {
            const value = state.resources[resource.id] ?? resource.initialValue;
            return (
              <div key={resource.id} className="stat-row">
                <div className="row">
                  <span>{resource.name}</span>
                  <strong>
                    {value}
                    {resource.max !== undefined ? ` / ${resource.max}` : ""}
                  </strong>
                </div>
                {resource.max !== undefined && (
                  <meter
                    min={resource.min}
                    max={resource.max}
                    value={value}
                    aria-label={`${resource.name}: ${value} / ${resource.max}`}
                  />
                )}
                {resource.description && (
                  <p className="hint">{resource.description}</p>
                )}
              </div>
            );
          })}
        </div>
        <h3>Check terakhir</h3>
        {lastCheck?.check ? (
          <p className="check-badge">
            Check {lastCheck.check.attributeId}: skor {lastCheck.check.score}/
            {lastCheck.check.difficulty} — {lastCheck.check.outcome} (
            {lastCheck.check.mode})
          </p>
        ) : (
          <p className="hint">Belum ada check.</p>
        )}
      </section>
    ),
    people: (
      <section className="notes-category" aria-label="Karakter sekitar">
        <h3>Orang di sekitar</h3>
        {worldNotice}
        {worldView && (
          <>
            {(worldView?.people.length ?? 0) === 0 && (
              <p className="hint">
                Tidak ada karakter yang hadir di lokasi ini.
              </p>
            )}
            {worldView?.people.map((person) => (
              <article key={person.id} className="person-row">
                <div className="person-head">
                  <div className="avatar" aria-hidden="true">
                    {person.name.trim().slice(0, 1).toUpperCase() || "?"}
                  </div>
                  <div className="person-copy">
                    <h3>{person.name}</h3>
                    {person.role && (
                      <p className="hint">Peran: {person.role}</p>
                    )}
                  </div>
                </div>
                {person.description && <p>{person.description}</p>}
                {person.relationships.length > 0 && (
                  <div className="stat-list">
                    {person.relationships.map((relationship) => (
                      <div key={relationship.id} className="stat-row">
                        <div className="row">
                          <span>{relationship.name}</span>
                          <strong>
                            {relationship.value} ({relationship.min}–
                            {relationship.max})
                          </strong>
                        </div>
                        <meter
                          min={relationship.min}
                          max={relationship.max}
                          value={relationship.value}
                          aria-label={`${relationship.name}: ${relationship.value} (${relationship.min}–${relationship.max})`}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </>
        )}
      </section>
    ),
    inventory: (
      <section className="notes-category" aria-label="Inventaris">
        <h3>Tas</h3>
        <p className="hint">
          {state.inventory.reduce((total, entry) => total + entry.quantity, 0)}{" "}
          item dibawa
        </p>
        {state.inventory.length === 0 && (
          <p className="hint">Inventaris kosong.</p>
        )}
        {state.inventory.map((entry) => {
          const item = def.items.find(
            (candidate) => candidate.id === entry.itemId,
          );
          if (!item) return null;
          return (
            <details key={entry.itemId} className="inventory-row">
              <summary>
                <span>
                  {item.name} ×{entry.quantity}
                </span>
                <span className="hint">{itemStatus(item, entry.quantity)}</span>
              </summary>
              <div className="inventory-detail">
                {item.description && <p>{item.description}</p>}
                {item.tags.length > 0 && (
                  <p className="hint">Tag: {item.tags.join(", ")}</p>
                )}
                {item.effects.length > 0 && (
                  <ul className="hint">
                    {item.effects.map((effect, index) => (
                      <li key={index}>{effectLabel(effect)}</li>
                    ))}
                  </ul>
                )}
                <button
                  type="button"
                  onClick={() => void handleUseItem(entry.itemId)}
                  disabled={busy}
                >
                  Pakai
                </button>
              </div>
            </details>
          );
        })}
      </section>
    ),
    facts: (
      <section className="notes-category" aria-label="Dunia dan fakta">
        <h3>Dunia</h3>
        {worldNotice}
        <dl className="world-details">
          <div>
            <dt>Lokasi</dt>
            <dd>{locationLabel}</dd>
          </div>
          {worldView?.location?.summary && (
            <div>
              <dt>Deskripsi</dt>
              <dd>{worldView.location.summary}</dd>
            </div>
          )}
          <div>
            <dt>Waktu</dt>
            <dd>{state.world.time || "(belum ditentukan)"}</dd>
          </div>
          <div>
            <dt>Scene</dt>
            <dd>{state.world.scene || "(belum ada)"}</dd>
          </div>
        </dl>
        {worldView && (
          <>
            <h3>Lokasi yang diketahui</h3>
            {(worldView?.locations.length ?? 0) === 0 ? (
              <p className="hint">Belum ada lokasi lain yang diketahui.</p>
            ) : (
              <ul className="fact-list">
                {worldView?.locations.map((location) => (
                  <li key={location.id} className="fact-row">
                    <strong>{location.name}</strong>
                    {location.summary && (
                      <p className="hint">{location.summary}</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <h3>Fakta yang diketahui pemain</h3>
            {(worldView?.facts.length ?? 0) === 0 ? (
              <p className="hint">Belum ada fakta.</p>
            ) : (
              <ul className="fact-list">
                {worldView?.facts.map((fact) => (
                  <li key={fact.id} className="fact-row">
                    {fact.text}
                  </li>
                ))}
              </ul>
            )}
            <h3>Aktivitas di sekitar</h3>
            {(worldView?.activities.length ?? 0) === 0 ? (
              <p className="hint">Belum ada aktivitas yang relevan.</p>
            ) : (
              <ul className="fact-list">
                {worldView?.activities.map((entry) => (
                  <li key={entry.id} className="fact-row">
                    <strong>{entry.name}</strong>
                    {entry.summary && <p>{entry.summary}</p>}
                  </li>
                ))}
              </ul>
            )}
            <h3>Penemuan</h3>
            {(worldView?.discoveries.length ?? 0) === 0 ? (
              <p className="hint">Belum ada penemuan.</p>
            ) : (
              <ul className="fact-list">
                {worldView?.discoveries.map((entry) => (
                  <li key={entry.id} className="fact-row">
                    <strong>{entry.name}</strong>
                    {entry.summary && <p>{entry.summary}</p>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>
    ),
    quests: (
      <section className="notes-category" aria-label="Misi">
        <h3>Misi</h3>
        {questNotice && (
          <p
            className={questNotice.kind === "error" ? "error" : "hint"}
            role={questNotice.kind === "error" ? "alert" : "status"}
          >
            {questNotice.message}
          </p>
        )}
        {questLoading && <p role="status">Memuat misi…</p>}
        {questError && (
          <>
            <p className="error" role="alert">
              {questError}
            </p>
            <button
              type="button"
              onClick={() => void reloadQuestData()}
              disabled={busy || pendingRun !== null}
            >
              Muat ulang misi
            </button>
          </>
        )}
        {!questLoading && !questError && questList && !questsCurrent && (
          <>
            <p className="hint" role="status">
              Daftar misi belum sesuai dengan revisi sesi.
            </p>
            <button
              type="button"
              onClick={() => void reloadQuestData()}
              disabled={busy || pendingRun !== null}
            >
              Muat ulang misi
            </button>
          </>
        )}
        {!questLoading && !questError && !questList && (
          <p className="hint" role="status">
            Daftar misi belum tersedia.
          </p>
        )}
        {questsCurrent && visibleQuests.length === 0 && (
          <p className="hint">Belum ada misi yang diketahui.</p>
        )}
        {QUEST_JOURNAL_GROUPS.map((group) => {
          const groupQuests = visibleQuests.filter((quest) =>
            group.statuses.includes(quest.status),
          );
          if (groupQuests.length === 0) return null;
          return (
            <div key={group.label} className="quest-journal-group">
              <h4>{group.label}</h4>
              <ul className="fact-list" aria-label={group.label}>
                {groupQuests.map((quest) => {
                  const visibleStages = quest.stages.filter(
                    (stage) =>
                      stage.status !== "locked" && stage.status !== "skipped",
                  );
                  const hasActiveAlternative =
                    quest.exclusiveGroupId !== undefined &&
                    visibleQuests.some(
                      (other) =>
                        other.id !== quest.id &&
                        other.status === "active" &&
                        other.exclusiveGroupId === quest.exclusiveGroupId,
                    );
                  const switchTargets =
                    quest.status === "active" && questsCurrent && questList
                      ? questList.quests.filter(
                          (target) =>
                            target.id !== quest.id &&
                            target.switchableFrom === quest.id,
                        )
                      : [];
                  return (
                    <li key={quest.id} className="fact-row">
                      <article>
                        <h4>{quest.title}</h4>
                        <p className="hint">{questStatusLabel(quest.status)}</p>
                        {quest.description && <p>{quest.description}</p>}
                        {visibleStages.length > 0 && (
                          <ol aria-label={`Tahapan ${quest.title}`}>
                            {visibleStages.map((stage, stageIndex) => (
                              <li key={stageIndex}>
                                <strong>{stage.title}</strong>{" "}
                                <span className="hint">
                                  {questStageStatusLabel(stage.status)}
                                  {stage.optional ? " · opsional" : ""}
                                </span>
                                {stage.objectives.length > 0 && (
                                  <ul aria-label={`Objektif ${stage.title}`}>
                                    {stage.objectives.map(
                                      (objective, objectiveIndex) => (
                                        <li key={objectiveIndex}>
                                          {objective.complete
                                            ? "Selesai"
                                            : "Belum selesai"}
                                          : {objective.description}
                                        </li>
                                      ),
                                    )}
                                  </ul>
                                )}
                              </li>
                            ))}
                          </ol>
                        )}
                        {quest.completionMode === "any" &&
                          visibleStages.length > 1 && (
                            <p className="hint">
                              Selesaikan salah satu tahapan.
                            </p>
                          )}
                        {[
                          { label: "Hadiah", effects: quest.rewards },
                          {
                            label: "Jika gagal",
                            effects:
                              quest.status === "active" ||
                              quest.status === "available"
                                ? quest.failureConsequences
                                : undefined,
                          },
                          {
                            label: "Jika ditinggalkan",
                            effects:
                              quest.status === "active"
                                ? quest.abandonConsequences
                                : undefined,
                          },
                        ].map(({ label, effects }) =>
                          effects && effects.length > 0 ? (
                            <p key={label} className="hint">
                              {label}: {effects.map(questEffectText).join(", ")}
                            </p>
                          ) : null,
                        )}
                        <div>
                          {quest.status === "available" &&
                            !hasActiveAlternative && (
                              <button
                                type="button"
                                aria-label={`Terima misi ${quest.title}`}
                                onClick={() =>
                                  void handleQuestCommand({
                                    type: "accept",
                                    questId: quest.id,
                                  })
                                }
                                disabled={questActionsDisabled}
                              >
                                Terima
                              </button>
                            )}
                          {quest.status === "active" && (
                            <button
                              type="button"
                              aria-label={`Tinggalkan misi ${quest.title}`}
                              onClick={() =>
                                void handleQuestCommand({
                                  type: "abandon",
                                  questId: quest.id,
                                })
                              }
                              disabled={questActionsDisabled}
                            >
                              Tinggalkan
                            </button>
                          )}
                          {switchTargets.map((target) => (
                            <button
                              key={target.id}
                              type="button"
                              aria-label={`Beralih dari ${quest.title} ke ${target.title}`}
                              onClick={() =>
                                void handleQuestCommand({
                                  type: "switch_side",
                                  fromQuestId: quest.id,
                                  toQuestId: target.id,
                                })
                              }
                              disabled={questActionsDisabled}
                            >
                              Beralih ke {target.title}
                            </button>
                          ))}
                        </div>
                      </article>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </section>
    ),
    recap: (
      <StoryRecapPanel
        sessionId={sessionId}
        revision={record?.revision ?? null}
      />
    ),
  };

  return (
    <div className="session-view">
      <header className="session-header">
        <div className="session-header-main">
          <button type="button" className="quiet session-back" onClick={onBack}>
            Kembali
          </button>
          <div className="session-heading">
            <h1>{sessionTitle}</h1>
            <p>
              {record.value.name ? `${record.value.name} · ` : ""}
              {locationLabel}
            </p>
          </div>
          <div className="session-header-actions">
            <button
              type="button"
              className="quiet session-focus-toggle"
              aria-pressed={focusMode}
              onClick={() => onFocusModeChange(true)}
            >
              Mode fokus
            </button>
            <button
              type="button"
              className="quiet session-text-size"
              aria-pressed={textSize === "large"}
              onClick={() =>
                onTextSizeChange(textSize === "large" ? "normal" : "large")
              }
            >
              Teks {textSize === "large" ? "besar" : "normal"}
            </button>
            <button
              type="button"
              className="quiet session-notes-trigger"
              onClick={() => setNotesOpen(true)}
            >
              Catatan
            </button>
            <details className="session-overflow" ref={overflowRef}>
              <summary ref={focusToggleRef} aria-label="Menu sesi">
                Lainnya
              </summary>
              <div className="session-overflow-content">
                <button
                  type="button"
                  onClick={() => {
                    closeOverflow();
                    onFocusModeChange(true);
                  }}
                >
                  Mode fokus
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeOverflow();
                    onOpenSettings();
                  }}
                >
                  Pengaturan sesi
                </button>
                <button
                  type="button"
                  onClick={() => {
                    closeOverflow();
                    void handleExport();
                  }}
                >
                  Ekspor save
                </button>
                <label className="session-import">
                  Impor save
                  <input
                    type="file"
                    accept="application/json"
                    className="visually-hidden"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void handleImport(file);
                      event.target.value = "";
                      closeOverflow();
                    }}
                  />
                </label>
              </div>
            </details>
          </div>
        </div>
        <button
          ref={focusExitRef}
          type="button"
          className="quiet session-focus-exit"
          onClick={() => onFocusModeChange(false)}
        >
          Keluar fokus
        </button>
      </header>

      <div className="session-scene-strip" aria-label="Kondisi adegan">
        <span>
          {locationLabel} · {state.world.time || "Waktu belum ditentukan"}
        </span>
        <span>Giliran {turnCount}</span>
      </div>

      <div className="session-layout">
        <main className="session-main">
          <div className="session-story" ref={storyRef}>
            <article className="scene">
              {messages.length === 0 ? (
                <>
                  {state.world.scene ? (
                    <div className="narration">
                      <StoryMarkdown content={state.world.scene} />
                    </div>
                  ) : (
                    <p className="session-empty-copy">
                      Cerita dimulai saat kamu membuka adegan pertama.
                    </p>
                  )}
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void handleOpening()}
                    disabled={busy}
                  >
                    {busy ? "Memulai adegan…" : "Buka adegan pertama"}
                  </button>
                </>
              ) : (
                <div className="scene-messages">
                  {latestMessages.map((message) => {
                    if (message.role === "PLAYER") {
                      return (
                        <div
                          key={message.id}
                          className="scene-player"
                          aria-label="Aksi pemain"
                        >
                          <span>KAMU</span>
                          <p>{message.content}</p>
                        </div>
                      );
                    }
                    if (message.role === "NARRATOR") {
                      return (
                        <div key={message.id} className="narration">
                          <StoryMarkdown content={message.content} />
                        </div>
                      );
                    }
                    if (message.role === "NPC") {
                      return (
                        <div key={message.id} className="dialogue">
                          <span className="scene-speaker">
                            {messageAuthor(message, npcNames)}
                          </span>
                          <StoryMarkdown content={message.content} />
                        </div>
                      );
                    }
                    return (
                      <p key={message.id} className="scene-system">
                        {message.content}
                      </p>
                    );
                  })}
                </div>
              )}
            </article>
          </div>

          {messages.length > 0 && (
            <section
              ref={suggestionsRef}
              className="suggestions"
              aria-label="Saran aksi"
              hidden={!showChoices}
            >
              <h2>Pilihan aksi</h2>
              {activeChoices.length > 0 ? (
                <ol className="suggestion-list">
                  {activeChoices.map((choice) => (
                    <li key={choice.id}>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void sendAction(choice.label, choices?.boundRevision)
                        }
                      >
                        {choice.label}
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="meta">
                  {choicesAvailable
                    ? "Belum ada saran aksi untuk revisi ini."
                    : "Saran aksi dibuat hanya saat diminta."}
                </p>
              )}
              <div className="suggestion-actions">
                <button
                  type="button"
                  onClick={() => void startRun("choices", {})}
                  disabled={busy || pendingRun !== null}
                >
                  {busy && pendingRun?.kind === "choices"
                    ? "Meminta saran…"
                    : "Sarankan aksi"}
                </button>
              </div>
            </section>
          )}

          {error && (
            <div className="session-error" role="alert">
              <p tabIndex={-1} ref={errorRef}>
                {error}
              </p>
              {(pendingRun || retryAction) && !busy && (
                <button type="button" onClick={() => void handleRetry()}>
                  {pendingRun ? "Periksa status run lagi" : "Coba lagi"}
                </button>
              )}
            </div>
          )}
          {savedNote && !busy && (
            <p className="session-status" role="status">
              {savedNote}
            </p>
          )}
          {busy && (
            <p className="session-busy" role="status">
              Narator sedang menulis
            </p>
          )}

          <form
            className="composer"
            onSubmit={(event) => {
              event.preventDefault();
              void sendAction(input);
            }}
          >
            <label className="sr" htmlFor="action-input">
              Aksi bebas
            </label>
            <textarea
              id="action-input"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void sendAction(input);
                }
              }}
              disabled={busy || messages.length === 0}
              placeholder="Tulis aksi atau dialog"
              rows={2}
            />
            <div className="composer-footer">
              <p>Enter untuk kirim · Shift+Enter untuk baris baru</p>
              {messages.length > 0 && (
                <button
                  type="button"
                  className="quiet composer-choices-toggle"
                  aria-expanded={showChoices}
                  onClick={() => {
                    if (showChoices) setShowChoices(false);
                    else revealChoices();
                  }}
                >
                  {showChoices ? "Sembunyikan pilihan" : "Pilihan aksi"}
                </button>
              )}
              <button
                type="submit"
                className="primary"
                disabled={busy || messages.length === 0 || !input.trim()}
              >
                Kirim
              </button>
            </div>
          </form>

          <details className="story-history">
            <summary>Riwayat cerita</summary>
            {nextBeforeSequence !== null && (
              <button
                type="button"
                className="history-load-more"
                onClick={() => void loadOlderMessages()}
                disabled={loadingOlder}
              >
                {loadingOlder ? "Memuat riwayat…" : "Muat riwayat sebelumnya"}
              </button>
            )}
            <ol className="message-list">
              {messages.map((message) => (
                <li
                  key={message.id}
                  className={`message message-${message.role}`}
                >
                  <header>
                    #{message.sequence} {messageAuthor(message, npcNames)}
                  </header>
                  <StoryMessageBody message={message} />
                  {message.check && (
                    <p className="check-badge">
                      Check {message.check.attributeId}: skor{" "}
                      {message.check.score}/{message.check.difficulty} —{" "}
                      {message.check.outcome} ({message.check.mode})
                    </p>
                  )}
                </li>
              ))}
            </ol>
          </details>
        </main>

        <FieldNotesPanel
          open={notesOpen}
          category={notesCategory}
          onCategoryChange={setNotesCategory}
          onClose={() => setNotesOpen(false)}
          sections={noteSections}
        />
      </div>

      <nav
        className={`session-dock${keyboardOpen ? " keyboard-open" : ""}`}
        aria-label="Kontrol sesi"
      >
        <button type="button" aria-current="location" onClick={scrollToStory}>
          Cerita
        </button>
        <button type="button" onClick={() => setNotesOpen(true)}>
          Catatan
        </button>
        <button
          type="button"
          aria-expanded={showChoices}
          disabled={messages.length === 0}
          onClick={revealChoices}
        >
          Pilihan
        </button>
        <button type="button" onClick={openOverflow}>
          Lainnya
        </button>
      </nav>
    </div>
  );
}
