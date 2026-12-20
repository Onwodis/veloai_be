/**
 * One scene = one shot. The video model films one shot of up to ~10 s with one clear action; a
 * script holding more moments than that ("she leaves the club, then crosses the street, then
 * meets him under the bridge") is squeezed: the model summarises it, skips beats, or acts out
 * only the first one. That is why a long scene "doesn't do what the script says".
 *
 * So the director advises, and the artist decides:
 *
 *   splitAdvice()   free, instant: does this script look like more than one shot? (too long for
 *                   one shot, several moments in sequence, or the director said so when planning)
 *   proposal        the director's split (director.ts splitScene): one scene per moment, every
 *                   moment of the script kept in order, the same cast, wardrobe, place and light
 *   kept            the artist chose to keep it as one shot: no more advice for this script
 *
 * The state is stored on the scene (studio_scenes.split, migration 065) and tied to the script it
 * was made for (`basis`): edit the script and old advice and proposals simply stop applying.
 * Pure: no database.
 */

/** The longest single shot the video models film well. */
export const SHOT_SECONDS = 10;
/** The most scenes one script is split into. */
export const MAX_PARTS = 6;

export interface SplitPart {
  title: string;
  subtitle: string;
  description: string;
  prompt: string;
  shot: string;
  transition: string;
  durationSec: number;
  lyric: string;
  mode: 'PERFORMANCE' | 'NARRATIVE' | 'BROLL';
  lipSync: boolean;
  emotion: string | null;
  intensity: number;
  characterIds: string[];
  /** The moments of the script this shot shows (from `beats`). */
  shows: string[];
}

export interface SplitProposal {
  basis: string;
  at: string;
  verdict: 'SPLIT' | 'ONE_SHOT';
  /** Every moment of the script, in order, as the director read it. */
  beats: string[];
  why: string;
  parts: SplitPart[];
}

/** One thing the script loop found (scriptLoop.ts). */
export interface ScriptIssue {
  area: 'REALISM' | 'STORY' | 'ATTENTION' | 'EXPENSIVE' | 'FILMABLE' | 'CONTINUITY';
  problem: string;
  why: string;
  fix: string;
}
/** 0-10 each; 7 passes. */
export interface ScriptScores {
  realism: number;
  onStory: number;
  attention: number;
  /** Does it look like a big budget? */
  premium: number;
  filmable: number;
}
/**
 * How a scene's script did in the director's loop, kept for exactly that script (`basis`): only a READY
 * script, or one the artist chose to film as written, is ever sent to the video engine.
 */
export interface ScriptCheck {
  basis: string;
  at: string;
  verdict: 'READY' | 'FIX' | 'AS_WRITTEN';
  scores: ScriptScores | null;
  /** FIX: what is still wrong. READY: what was found and corrected. */
  issues: ScriptIssue[];
  /** Two or more: the script holds several moments (one scene each). */
  moments: string[];
  rounds: number;
  /** FIX: the corrected version, read again by the loop; null when there is none to offer. */
  suggestion?: { description: string; prompt: string; passed: boolean } | null;
  /** The artist's words before the director corrected them ("Put my words back"). */
  was?: { description: string; prompt: string | null } | null;
}

export interface SplitState {
  /** The script loop's verdict on this script. */
  check?: ScriptCheck | null;
  /** From the director's plan: how many shots the idea needs. */
  hint?: { shots: number; beats: string[]; basis: string } | null;
  proposal?: SplitProposal | null;
  /** The script the artist chose to keep as one shot. */
  kept?: string | null;
}

export interface SplitScene {
  prompt: string | null;
  description: string;
  durationSec: number;
  split?: SplitState | null;
}

/** A short fingerprint of the script (what the advice and the proposal were made for). */
export function scriptBasis(scene: Pick<SplitScene, 'prompt' | 'description' | 'durationSec'>): string {
  const text = `${(scene.prompt ?? '').trim()}\u0000${scene.description.trim()}\u0000${scene.durationSec}`;
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  return hash.toString(36);
}

export interface CheckedScene {
  prompt: string | null;
  description: string;
  lipSync: boolean;
  characterIds: readonly string[];
  costume?: string | null | undefined;
  location?: string | null | undefined;
  timeOfDay?: string | null | undefined;
  /** What the artist's picks add to this scene (ideasPlan.ts). */
  setting?: { touch?: string; light?: string } | null | undefined;
  split?: SplitState | null | undefined;
}

/** What a check was made for: the words and everything the director judged them with (not the length: trimming a scene keeps its check). */
export function checkBasis(scene: CheckedScene): string {
  const text = [(scene.prompt ?? '').trim(), scene.description.trim(), scene.lipSync ? 'sings' : '', [...scene.characterIds].sort().join(','), (scene.costume ?? '').trim(), (scene.location ?? '').trim()]
    // (Only when there is one, so scenes without picks keep the check they have.)
    .concat(scene.setting?.touch || scene.setting?.light ? [scene.setting.touch ?? '', scene.setting.light ?? '', (scene.timeOfDay ?? '').trim()] : [])
    .join('\u0000');
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  // The letter is the version of what a script is judged on: a new one means every script is read again (d: premium).
  return `d${hash.toString(36)}${text.length.toString(36)}`;
}

/** The check, while it is still for the scene as it is now. */
export function currentCheck(scene: CheckedScene): ScriptCheck | null {
  const check = scene.split?.check;
  return check && check.basis === checkBasis(scene) ? check : null;
}

/** May this script be filmed? (Passed the loop, or the artist said: film my words.) */
export const readyToFilm = (scene: CheckedScene): boolean => {
  const verdict = currentCheck(scene)?.verdict;
  return verdict === 'READY' || verdict === 'AS_WRITTEN';
};

/** Words that move a script on to its next moment. */
const SEQUENCE = /\b(?:then|after that|afterwards|moments later|later|finally|meanwhile|cut to|cuts to|followed by|back (?:at|in) the|the next (?:morning|day|night|scene))\b/gi;
/** Leaving one place for another: a new place is a new shot. */
const MOVES = /\b(?:walks? (?:into|out of|through)|enters?|leaves?|exits?|arrives? (?:at|in)|drives? (?:off|away|to)|runs? (?:into|out of)|steps? (?:out of|into)|gets? (?:into|out of))\b/gi;

export interface SplitAdvice {
  parts: number;
  reason: string;
  source: 'director' | 'length' | 'beats';
}

/** Free advice: how many shots this script looks like it needs (null = one shot is right). */
export function splitAdvice(scene: SplitScene & Partial<CheckedScene>): SplitAdvice | null {
  const basis = scriptBasis(scene);
  if (scene.split?.kept === basis) return null;
  // The script loop read it closely: its count of moments beats the word patterns below.
  const check = scene.characterIds && scene.lipSync !== undefined ? currentCheck(scene as CheckedScene) : null;
  if (check?.verdict === 'AS_WRITTEN' || (check?.verdict === 'READY' && scene.durationSec <= SHOT_SECONDS)) return null;
  if (check && check.moments.length >= 2) {
    return {
      parts: Math.min(MAX_PARTS, check.moments.length),
      reason: `The director counted ${check.moments.length} moments in this script (${check.moments.slice(0, 4).join('; ')}). One shot can only show one, so the video model would squeeze the rest.`,
      source: 'director',
    };
  }
  const text = scene.prompt?.trim() || scene.description;
  if (!text.trim()) return null;
  const hint = scene.split?.hint?.basis === basis ? scene.split.hint : null;
  if (hint && hint.shots >= 2) {
    return {
      parts: Math.min(MAX_PARTS, hint.shots),
      reason: `The director counted ${hint.shots} moments in this idea${hint.beats.length ? ` (${hint.beats.slice(0, 4).join('; ')})` : ''}. One shot can only show one, so the video model would squeeze the rest.`,
      source: 'director',
    };
  }
  if (scene.durationSec > SHOT_SECONDS) {
    const parts = Math.min(MAX_PARTS, Math.ceil(scene.durationSec / 8));
    return {
      parts,
      reason: `${scene.durationSec} s is longer than one shot (${SHOT_SECONDS} s). Filmed as one, the same script is stretched over several clips and the action is repeated or summarised.`,
      source: 'length',
    };
  }
  const markers = (text.match(SEQUENCE) ?? []).length;
  const moves = (text.match(MOVES) ?? []).length;
  const beats = 1 + markers + Math.max(0, moves - 1);
  if (beats >= 3) {
    return {
      parts: Math.min(MAX_PARTS, beats),
      reason: `The script reads like ${beats} moments in a row. A ${scene.durationSec} s shot can only show one clearly, so the model would summarise the rest.`,
      source: 'beats',
    };
  }
  return null;
}

/** The director's proposal, while it is still for the current script. */
export function currentProposal(scene: SplitScene): SplitProposal | null {
  const proposal = scene.split?.proposal;
  return proposal && proposal.basis === scriptBasis(scene) ? proposal : null;
}

/** Each moment the parts leave out (by index into beats): the split must show every one. */
export function missingBeats(beats: readonly string[], parts: readonly { beats: number[] }[]): number[] {
  const shown = new Set(parts.flatMap((part) => part.beats));
  return beats.map((_, index) => index).filter((index) => !shown.has(index));
}
