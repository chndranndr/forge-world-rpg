import { useCallback, useEffect, useRef, useState } from "react";
import {
  generateWorldSeed,
  getSavedTemplate,
  listSavedTemplates,
  type SavedTemplateRecord,
} from "../api";
import { createUuid } from "../../shared/uuid";
import type { AiConfig, GameDefinition } from "../types";
import exampleTemplate from "../../examples/game-template.json";
import {
  STORY_SEED_MODES,
  type StorySeedMode,
  type WorldSeedCandidate,
  type WorldSeedRequest,
  type WorldSeedResponse,
} from "../../shared/story-seed";
import {
  buildBlankDraft,
  buildBuiltinDraft,
  buildSavedTemplateDraft,
  buildSeededDraft,
  seededDraftProblems,
} from "../world-drafts";

interface CreateWorldProps {
  onBack: () => void;
  onSelectDraft: (draft: GameDefinition) => void;
  defaultAi: AiConfig;
  defaultProfileId?: string;
}

type DraftChoice =
  | { kind: "builtin" }
  | { kind: "blank" }
  | { kind: "saved"; id: string }
  | { kind: "seed" };

interface GeneratedSeed {
  response: WorldSeedResponse;
  premise: string;
  guidance: string;
  mode: StorySeedMode;
}

const MODE_LABELS: Record<StorySeedMode, string> = {
  emergent: "Emergent — bebas mengalir",
  guided: "Guided — penunjuk arah",
  directed: "Directed — arc terarah",
};

const MODE_HINTS: Record<StorySeedMode, string> = {
  emergent:
    "Tanpa tujuan atau tonggak terencana. Narator mengikuti inisiatifmu, bukan skrip.",
  guided:
    "Tujuan dan tonggak menjadi penunjuk arah yang boleh diabaikan atau diubah, bukan kewajiban.",
  directed:
    "Arc cerita diarahkan lewat konsekuensi dan tekanan tokoh, tanpa memaksa aksi pemain.",
};

function characterSummary(candidate: WorldSeedCandidate): string {
  if (candidate.characters.length === 0) return "Belum ada tokoh.";
  return candidate.characters
    .map((character) =>
      character.role ? `${character.name} — ${character.role}` : character.name,
    )
    .join(" · ");
}

export default function CreateWorld({
  onBack,
  onSelectDraft,
  defaultAi,
  defaultProfileId,
}: CreateWorldProps) {
  const [selected, setSelected] = useState<DraftChoice>({ kind: "builtin" });
  const [savedTemplates, setSavedTemplates] = useState<
    SavedTemplateRecord[] | null
  >(null);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [useError, setUseError] = useState<string | null>(null);
  const [usingChoice, setUsingChoice] = useState(false);
  const [premise, setPremise] = useState("");
  const [guidance, setGuidance] = useState("");
  const [mode, setMode] = useState<StorySeedMode>("guided");
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedSeed | null>(null);
  const listRequestId = useRef(0);
  const useRequestId = useRef(0);
  const seedRequestId = useRef(0);

  const loadTemplates = useCallback(async () => {
    const requestId = ++listRequestId.current;
    setTemplatesLoading(true);
    setTemplatesError(null);
    try {
      const records = await listSavedTemplates();
      if (requestId !== listRequestId.current) return;
      setSavedTemplates(records);
    } catch (error) {
      if (requestId !== listRequestId.current) return;
      setTemplatesError(
        error instanceof Error
          ? error.message
          : "Template tersimpan tidak dapat dimuat.",
      );
    } finally {
      if (requestId === listRequestId.current) setTemplatesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTemplates();
    return () => {
      listRequestId.current += 1;
      useRequestId.current += 1;
      seedRequestId.current += 1;
    };
  }, [loadTemplates]);

  function choose(choice: DraftChoice) {
    setSelected(choice);
    setUseError(null);
  }
  function handleBack() {
    useRequestId.current += 1;
    seedRequestId.current += 1;
    onBack();
  }

  const trimmedPremise = premise.trim();
  const trimmedGuidance = guidance.trim();
  const generatedStale =
    generated !== null &&
    (generated.premise !== trimmedPremise ||
      generated.guidance !== trimmedGuidance ||
      generated.mode !== mode);
  const seedReady =
    selected.kind !== "seed" || (generated !== null && !generatedStale);

  async function generate() {
    if (!trimmedPremise || generating) return;
    const requestId = ++seedRequestId.current;
    setGenerating(true);
    setGenerateError(null);
    setSelected({ kind: "seed" });
    setUseError(null);
    const request: WorldSeedRequest = {
      premise: trimmedPremise,
      mode,
      ...(trimmedGuidance ? { guidance: trimmedGuidance } : {}),
      ...(defaultProfileId === undefined
        ? { provider: defaultAi.provider, model: defaultAi.model }
        : { profileId: defaultProfileId }),
    };
    try {
      const response = await generateWorldSeed(request);
      if (requestId !== seedRequestId.current) return;
      const problems = seededDraftProblems(response.candidate, response.seed);
      if (problems.length > 0) {
        setGenerateError(
          `Draft dari premis tidak bisa dimainkan: ${problems.join(" ")}`,
        );
        return;
      }
      setGenerated({
        response,
        premise: trimmedPremise,
        guidance: trimmedGuidance,
        mode,
      });
    } catch (error) {
      if (requestId !== seedRequestId.current) return;
      setGenerateError(
        error instanceof Error
          ? error.message
          : "Draft dari premis tidak dapat dibuat.",
      );
    } finally {
      if (requestId === seedRequestId.current) setGenerating(false);
    }
  }

  async function useSelectedChoice() {
    if (usingChoice || !seedReady) return;
    const requestId = ++useRequestId.current;
    setUsingChoice(true);
    setUseError(null);
    try {
      let draft: GameDefinition;
      if (selected.kind === "seed") {
        if (!generated) return;
        draft = buildSeededDraft(
          generated.response.candidate,
          generated.response.seed,
          { id: createUuid(), updatedAt: new Date().toISOString() },
        );
      } else if (selected.kind === "blank") {
        draft = buildBlankDraft({
          id: createUuid(),
          updatedAt: new Date().toISOString(),
        });
      } else if (selected.kind === "builtin") {
        draft = buildBuiltinDraft(exampleTemplate, {
          id: createUuid(),
          updatedAt: new Date().toISOString(),
        });
      } else {
        const bundle = await getSavedTemplate(selected.id);
        if (requestId !== useRequestId.current) return;
        draft = buildSavedTemplateDraft(bundle, () => ({
          id: createUuid(),
          updatedAt: new Date().toISOString(),
        }));
      }
      if (requestId === useRequestId.current) onSelectDraft(draft);
    } catch (error) {
      if (requestId === useRequestId.current) {
        setUseError(
          error instanceof Error
            ? error.message
            : "Draft tidak dapat dibuat dari pilihan ini.",
        );
      }
    } finally {
      if (requestId === useRequestId.current) setUsingChoice(false);
    }
  }

  const example = exampleTemplate.game;
  const exampleMeta = `${example.npcs.length} tokoh · ${
    "worldMap" in example ? "peta dunia tersedia" : "tanpa peta khusus"
  }`;
  const candidate = generated?.response.candidate;
  const generatedSeed = generated?.response.seed;

  return (
    <section aria-label="Buat dunia">
      <nav className="row" aria-label="Jejak navigasi">
        <button type="button" className="quiet" onClick={handleBack}>
          Perpustakaan
        </button>
        <span aria-hidden="true">/</span>
        <span aria-current="page">Buat dunia</span>
      </nav>

      <div className="section-head">
        <div>
          <span className="eyebrow">Dari premis</span>
          <h2>Satu premis, satu draft yang siap dimainkan.</h2>
          <p className="hint">
            Server menyusun judul, latar, aturan dunia, ketegangan, pembuka,
            pemain, dan tokoh memakai profil AI yang aktif. Hasilnya tetap draft
            di memori sampai kamu memilih Simpan di editor.
          </p>
        </div>
      </div>

      <section className="seed-panel" aria-label="Buat draft dari premis">
        <label>
          Premis
          <textarea
            value={premise}
            maxLength={1200}
            placeholder="Contoh: Seorang kurir surat di kota pelabuhan menemukan paket yang tidak pernah sampai."
            onChange={(event) => setPremise(event.target.value)}
          />
        </label>
        <label>
          Arahan tambahan (opsional)
          <textarea
            value={guidance}
            maxLength={600}
            placeholder="Contoh: Nada melankolis, konflik politik antar guild, tanpa sihir."
            onChange={(event) => setGuidance(event.target.value)}
          />
        </label>
        <label>
          Mode arah cerita
          <select
            value={mode}
            onChange={(event) => setMode(event.target.value as StorySeedMode)}
          >
            {STORY_SEED_MODES.map((value) => (
              <option key={value} value={value}>
                {MODE_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
        <p className="hint">{MODE_HINTS[mode]}</p>

        <div className="row">
          <button
            type="button"
            className="primary"
            onClick={() => void generate()}
            disabled={!trimmedPremise || generating}
          >
            {generating
              ? "Menyusun draft…"
              : generated
                ? "Buat ulang draft"
                : "Buat draft dari premis"}
          </button>
        </div>

        {generateError && (
          <p className="error" role="alert">
            {generateError}
          </p>
        )}

        {generated && candidate && generatedSeed && (
          <div className="seed-preview" aria-live="polite">
            <span className="eyebrow">Pratinjau</span>
            <h3>{candidate.title}</h3>
            {candidate.description && <p>{candidate.description}</p>}
            <dl className="world-details">
              <div>
                <dt>Pemain</dt>
                <dd>
                  {candidate.player.name}
                  {candidate.player.role ? ` — ${candidate.player.role}` : ""}
                </dd>
              </div>
              <div>
                <dt>Latar</dt>
                <dd>{candidate.setting}</dd>
              </div>
              <div>
                <dt>Aturan dunia</dt>
                <dd>{candidate.worldRules}</dd>
              </div>
              <div>
                <dt>Pembuka</dt>
                <dd>{candidate.openingHook}</dd>
              </div>
              <div>
                <dt>Tokoh</dt>
                <dd>{characterSummary(candidate)}</dd>
              </div>
              <div>
                <dt>Mode</dt>
                <dd>
                  {`${MODE_LABELS[generated.mode]} · ${generatedSeed.goals.length} tujuan · ${generatedSeed.milestones.length} tonggak · ${generatedSeed.tensions?.length ?? 0} ketegangan`}
                </dd>
              </div>
            </dl>
            {generatedSeed.tensions && generatedSeed.tensions.length > 0 && (
              <>
                <p className="hint">
                  Ketegangan yang sudah ada di dunia ini; ia bisa memanas bila
                  kamu memicunya, tapi bukan misi wajib.
                </p>
                <ul>
                  {generatedSeed.tensions.map((tension, index) => (
                    <li key={`tension-${index}`}>{tension}</li>
                  ))}
                </ul>
              </>
            )}
            {generatedSeed.goals.length === 0 ? (
              <p className="hint">
                {generated.mode === "emergent"
                  ? "Mode Emergent tidak memakai tujuan atau tonggak terencana."
                  : "Draft ini tidak menyertakan tujuan atau tonggak; narator mengikuti arahanmu."}
              </p>
            ) : (
              <>
                <p className="hint">
                  Tujuan dan tonggak hanya mengarahkan narator; kamu tetap bebas
                  memilih aksi lain.
                </p>
                <ul>
                  {generatedSeed.goals.map((goal, index) => (
                    <li key={`goal-${index}`}>{goal}</li>
                  ))}
                  {generatedSeed.milestones.map((milestone, index) => (
                    <li key={`milestone-${index}`}>{milestone}</li>
                  ))}
                </ul>
              </>
            )}
            {generatedStale && (
              <p className="hint" role="status">
                Premis, arahan, atau mode sudah berubah. Buat ulang draft agar
                pratinjau ini sesuai.
              </p>
            )}
            <p className="hint">
              Pratinjau ini belum disimpan dan tidak mengubah dunia atau sesi
              mana pun.
            </p>
          </div>
        )}
      </section>

      <div className="section-head">
        <div>
          <span className="eyebrow">Atau pilih titik awal lain</span>
          <h2>Mulai dari dunia yang siap disunting.</h2>
          <p className="hint">
            Pilihan menjadi draft di editor. Belum ada data yang disimpan.
          </p>
        </div>
      </div>

      <div className="world-grid" role="group" aria-label="Pilihan draft">
        <article className="world">
          <button
            type="button"
            className="world-hit"
            aria-label={`Pilih contoh ${example.title}`}
            aria-pressed={selected.kind === "builtin"}
            disabled={usingChoice}
            onClick={() => choose({ kind: "builtin" })}
          />
          <span className="eyebrow">Contoh dari repositori</span>
          <h3>{example.title}</h3>
          <p>{example.description}</p>
          <p className="hint">
            {exampleMeta}
            {selected.kind === "builtin" ? " · Dipilih" : ""}
          </p>
        </article>

        <article className="world">
          <button
            type="button"
            className="world-hit"
            aria-label="Pilih dunia kosong"
            aria-pressed={selected.kind === "blank"}
            disabled={usingChoice}
            onClick={() => choose({ kind: "blank" })}
          />
          <span className="eyebrow">Mulai dari awal</span>
          <h3>Dunia kosong</h3>
          <p>
            Tulis latar, situasi pembuka, dan nama pemain sendiri di editor.
          </p>
          <p className="hint">
            Katalog, tokoh, dan inventaris awal kosong
            {selected.kind === "blank" ? " · Dipilih" : ""}
          </p>
        </article>

        <div className="world">
          <span className="eyebrow">Template tersimpan</span>
          <h3>Gunakan kembali sebuah template.</h3>
          {templatesLoading && (
            <p role="status" aria-live="polite">
              Memuat template tersimpan…
            </p>
          )}
          {templatesError && (
            <div className="error" role="alert">
              Template tersimpan tidak dapat dimuat: {templatesError}{" "}
              {savedTemplates !== null && (
                <span>Daftar terakhir yang dimuat tetap ditampilkan. </span>
              )}
              <button
                type="button"
                className="quiet"
                onClick={() => void loadTemplates()}
                disabled={templatesLoading}
              >
                {templatesLoading ? "Mencoba lagi…" : "Coba lagi"}
              </button>
            </div>
          )}
          {savedTemplates?.length === 0 && !templatesLoading && (
            <p className="hint">
              Belum ada template tersimpan. Template akan muncul di sini saat
              tersedia.
            </p>
          )}
          {savedTemplates && savedTemplates.length > 0 && (
            <ul>
              {savedTemplates.map((template) => {
                const isSelected =
                  selected.kind === "saved" && selected.id === template.id;
                return (
                  <li key={template.id}>
                    <button
                      type="button"
                      className="quiet"
                      aria-pressed={isSelected}
                      disabled={usingChoice}
                      onClick={() => choose({ kind: "saved", id: template.id })}
                    >
                      {template.title}
                      {isSelected ? " · Dipilih" : ""}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {useError && (
        <p className="error" role="alert">
          {useError}
        </p>
      )}

      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() => void useSelectedChoice()}
          disabled={usingChoice || !seedReady}
        >
          {usingChoice
            ? "Menyiapkan draft…"
            : selected.kind === "seed"
              ? "Buka editor dengan draft dari premis"
              : "Gunakan pilihan & buka editor"}
        </button>
        <button type="button" className="quiet" onClick={handleBack}>
          Batal
        </button>
      </div>

      <p className="footer-note">
        Draft baru disimpan saat kamu memilih Simpan di editor.
      </p>
    </section>
  );
}
