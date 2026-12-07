/**
 * Evidence grounding for emergent quest proposals.
 *
 * A proposal must quote, verbatim, the committed player action of its turn
 * (and may also quote the committed narrative). The server derives which
 * source each quote came from; the model only supplies the quote text. This
 * proves the proposal cites player-visible text from the same committed run,
 * not that the quest semantically follows from it.
 */

export const MAX_PROPOSAL_GROUNDS = 3;
export const MAX_PROPOSAL_GROUND_LENGTH = 300;
export const MIN_PROPOSAL_GROUND_LENGTH = 12;

export type QuestGroundSource = "player_action" | "narrative";

export interface QuestGround {
  source: QuestGroundSource;
  quote: string;
}

export interface QuestGroundEvidence {
  playerAction: string;
  narrative: string;
}

export function normalizeGroundText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’‚‛′]/gu, "'")
    .replace(/[“”„‟″]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase();
}

function matches(quote: string, source: string): boolean {
  if (!quote || !source.includes(quote)) return false;
  // Short quotes are accepted only when they are the whole source text,
  // so a one-word action like "Help them." can still be cited in full.
  return quote.length >= MIN_PROPOSAL_GROUND_LENGTH || quote === source;
}

export type QuestGroundResult =
  { ok: true; grounds: QuestGround[] } | { ok: false; reason: string };

export function resolveQuestGrounds(
  quotes: readonly string[],
  evidence: QuestGroundEvidence,
): QuestGroundResult {
  if (quotes.length === 0 || quotes.length > MAX_PROPOSAL_GROUNDS) {
    return {
      ok: false,
      reason: `grounds must contain 1 to ${MAX_PROPOSAL_GROUNDS} quotes.`,
    };
  }
  const action = normalizeGroundText(evidence.playerAction);
  const narrative = normalizeGroundText(evidence.narrative);
  const grounds: QuestGround[] = [];
  for (const [index, raw] of quotes.entries()) {
    const quote = normalizeGroundText(raw);
    if (quote.length > MAX_PROPOSAL_GROUND_LENGTH) {
      return {
        ok: false,
        reason: `grounds[${index}] is longer than ${MAX_PROPOSAL_GROUND_LENGTH} characters.`,
      };
    }
    const source: QuestGroundSource | undefined = matches(quote, action)
      ? "player_action"
      : matches(quote, narrative)
        ? "narrative"
        : undefined;
    if (source === undefined) {
      return {
        ok: false,
        reason: `grounds[${index}] is not an exact quote of at least ${MIN_PROPOSAL_GROUND_LENGTH} characters (or the whole text) from the player action or the narrative of this turn.`,
      };
    }
    grounds.push({ source, quote: raw.replace(/\s+/gu, " ").trim() });
  }
  if (!grounds.some((ground) => ground.source === "player_action")) {
    return {
      ok: false,
      reason:
        "grounds must quote the player action of this turn at least once.",
    };
  }
  return { ok: true, grounds };
}
