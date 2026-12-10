/**
 * Re-shoot camera moves: the "special" effects that need the whole shot generated again. Unlike the
 * post camera moves (media/camera.ts: a crop of the finished frame), these send the finished take to the
 * video edit model as the reference and ask it to film the same moment with a real camera move, so a
 * push-in reveals new detail instead of enlarging pixels. The result is a NEW take next to the original
 * (studio/service.ts postProcessTake, kind 'camera'); lip sync re-runs afterwards on lip-synced shots.
 * KEEP IN SYNC with fe/src/utils/reshoot.ts (same ids; the browser has the labels).
 */

export const RESHOOT_MOVES = {
  'push-in': 'a slow, smooth dolly push-in toward the main person, starting where the shot starts and ending noticeably closer on their face',
  'pull-out': 'a slow, smooth dolly pull-back from the main person, revealing more of the place around them by the end',
  'crash-zoom': 'a fast, punchy optical zoom into the main person’s face in the first second, then it holds steady close on them',
  orbit: 'a smooth arc around the main person (about a quarter turn), keeping them centred and in focus the whole time',
  'crane-up': 'a smooth crane move rising from chest height to a high angle looking down on the main person',
  'crane-down': 'a smooth crane move descending from a high angle to eye level with the main person',
  tracking: 'a steady lateral tracking shot moving sideways alongside the main person at the same distance',
  handheld: 'a hand-held operator following the main person with natural, subtle sway and breathing (never shaky or jittery)',
  'low-angle': 'the camera placed low, looking up at the main person: a confident hero angle, slowly drifting',
  'close-up': 'a tight close-up on the main person’s face and shoulders for the whole shot, with a slow drift',
  wide: 'a wide shot that shows the main person within the whole place, the camera slowly gliding',
  'dolly-zoom': 'a dolly zoom (vertigo effect): the main person stays the same size while the background stretches away behind them',
} as const;

export type ReshootMove = keyof typeof RESHOOT_MOVES;
export const RESHOOT_IDS = Object.keys(RESHOOT_MOVES) as [ReshootMove, ...ReshootMove[]];

/** The edit model's instruction for a re-shoot: only the camera changes, never the people or the performance. */
export function reshootInstruction(move: ReshootMove, note: string | undefined): string {
  const extra = note?.trim() ? ` ${note.trim()}` : '';
  return (
    `Film this same moment again with a different camera move: ${RESHOOT_MOVES[move]}.${extra} ` +
    'Keep everything else identical: the same people with the same faces, bodies, skin and wardrobe, the same performance, ' +
    'mouth movements, gestures and timing, the same place, light and time of day. Real camera physics with natural motion blur and parallax. ' +
    'Real-life look: no added effects, glow, text or retouching.'
  );
}
