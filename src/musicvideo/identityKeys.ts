/**
 * A character's approved face photos (identityCapture.ts): where they sit among the references.
 * Pure, so every place that rewrites a character's references keeps them first.
 *
 *   references    straight on, each side and waist up lead the identity references (the first one is
 *                 the video model's frontal image); the casting photos follow
 *   expressions   the emotion photos join the peak-expression stills
 */

export interface IdentityStill {
  shot: string;
  label: string;
  key: string;
}

export interface CharacterIdentity {
  captureId: string;
  at: string;
  stills: IdentityStill[];
}

/** Face photos are stored under `/identity/`: real camera photos of the person, never generated. */
export const isIdentityKey = (key: string): boolean => key.includes('/identity/');

/** The shots that lead the identity references, in this order. */
export const REFERENCE_SHOTS = ['front', 'left', 'right', 'waist'] as const;
/** The shots that join the expression stills (the big sung note first: it is the singing still when no capture gave one). */
export const EMOTION_SHOTS = ['belt', 'smile', 'laugh', 'eyes-closed', 'fierce', 'sad', 'surprised'] as const;

const MAX_REFERENCES = 6;
const MAX_EXPRESSIONS = 12;

const keysOf = (identity: CharacterIdentity | null | undefined, shots: readonly string[]): string[] =>
  shots.flatMap((shot) => identity?.stills.find((still) => still.shot === shot)?.key ?? []);

/** The references with the face photos first (any older face photos are dropped). */
export function withIdentity(identity: CharacterIdentity | null | undefined, keys: readonly string[]): string[] {
  return [...new Set([...keysOf(identity, REFERENCE_SHOTS), ...keys.filter((key) => !isIdentityKey(key))])].slice(0, MAX_REFERENCES);
}

/** The expression stills with the emotion photos after the singing stills. */
export function withIdentityExpressions(identity: CharacterIdentity | null | undefined, keys: readonly string[]): string[] {
  return [...new Set([...keys.filter((key) => !isIdentityKey(key)), ...keysOf(identity, EMOTION_SHOTS)])].slice(0, MAX_EXPRESSIONS);
}
