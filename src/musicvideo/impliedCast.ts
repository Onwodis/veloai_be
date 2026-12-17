/**
 * Who a scene puts on screen when no one was ticked under "Who is in the shot".
 *
 * A scene with no cast is filmed with no identity references at all: if its script still has a
 * person in it ("Ada walks out into the rain", "the singer on the rooftop"), the video model
 * invents a stranger, the "off character" shot. So before filming, the cast is read from the
 * scene's own words:
 *
 *   - a cast member named in the script or description is in the shot;
 *   - a performance (lip-synced or PERFORMANCE) scene, or one that says "the artist / the singer /
 *     the rapper / the vocalist", has the artist in it.
 *
 * Anything else (a city at night, a crowd, hands on a steering wheel) stays an atmosphere shot.
 * Pure: no database.
 */

export interface CastCandidate {
  id: string;
  name: string;
  isArtist: boolean;
}

export interface CastableScene {
  characterIds: string[] | null;
  prompt: string | null;
  description: string;
  lipSync: boolean;
  mode?: string | null;
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The artist, by the words a script uses for them. */
const ARTIST_WORDS = /\bthe\s+(?:lead\s+)?(?:artist|artiste|singer|rapper|vocalist|frontman|frontwoman)\b/i;

const WHO = '(?:the\\s+)?(?:lead\\s+)?(?:artist|artiste|singer|rapper|vocalist|star)';
/**
 * The script keeps the artist OUT of the shot: said outright ("without the artist", "the artiste is not in
 * this scene", "we don't need the artist") or a moment before them (their birth, their parents' story).
 */
const ARTIST_ABSENT = new RegExp(
  [
    `\\b(?:without|no|minus|except)\\s+${WHO}\\b`,
    `\\b(?:artist|artiste|singer|rapper|vocalist)\\b[^.!?]{0,40}\\b(?:is\\s+not|isn'?t|not|never|won'?t\\s+be|doesn'?t\\s+appear|does\\s+not\\s+appear)\\b[^.!?]{0,25}\\b(?:in|needed|present|shown|seen|appear|appears|on\\s+screen|there|featured)\\b`,
    `\\b(?:don'?t|do\\s+not|doesn'?t|does\\s+not|no\\s+need\\s+to)\\s+(?:need|want|show|include|feature|use)\\s+${WHO}\\b`,
    `\\b(?:before|when)\\s+(?:the\\s+)?(?:artist|artiste|singer|he|she)\\s+(?:was|is\\s+being|gets)\\s+born\\b`,
    `\\b(?:artist|artiste|singer)(?:'s)?\\s+(?:birth|being\\s+born|was\\s+born|as\\s+a\\s+(?:baby|newborn|infant))\\b`,
    `\\b(?:was|is\\s+being|being)\\s+born\\b`,
    `\\bin\\s+the\\s+(?:delivery|labou?r|maternity)\\s+(?:room|ward)\\b`,
  ].join('|'),
  'i',
);

/** True when the scene's words keep the artist out of the shot. */
export const artistAbsent = (text: string): boolean => ARTIST_ABSENT.test(text);

/**
 * The cast members a scene's words keep out of it: the artist when artistAbsent, and anyone the script
 * names as absent ("without Ada", "Ada is not in this scene").
 */
export function absentCast(text: string, characters: readonly CastCandidate[]): Set<string> {
  const out = new Set<string>();
  for (const character of characters) {
    const name = escape(character.name.trim());
    if (character.isArtist && artistAbsent(text)) out.add(character.id);
    else if (name.length >= 2 && new RegExp(`\\b(?:without|no|minus|except)\\s+${name}\\b|\\b${name}\\b[^.!?]{0,20}\\b(?:is\\s+not|isn'?t|not)\\b[^.!?]{0,15}\\b(?:in|needed|present|there)\\b`, 'iu').test(text)) out.add(character.id);
  }
  return out;
}

/** "Tolu's mother", "Tolu's birth": the name only says whose they are, it does not put Tolu on screen. */
const BELONGS = '(?:\\s*[’\'`]s?)\\s+(?:mother|mum|mom|mama|father|dad|papa|parents|family|sister|brother|wife|husband|grandmother|grandfather|birth|childhood|baby|son|daughter|house|home|village|hometown|friend|friends)\\b';

/** The scene's cast: its own when it has one, otherwise who its words put on screen (may be empty). */
export function impliedCast(scene: CastableScene, characters: readonly CastCandidate[]): string[] {
  if (scene.characterIds?.length) return scene.characterIds;
  const text = `${scene.prompt ?? ''}\n${scene.description}`;
  const absent = absentCast(text, characters);
  const named = characters.filter((character) => {
    const name = character.name.trim();
    if (name.length < 2 || absent.has(character.id)) return false;
    // Named only as whose someone or something is ("Tolu's mother") is not being in the shot.
    const mentions = text.match(new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(name)}(?=$|[^\\p{L}\\p{N}])`, 'giu'))?.length ?? 0;
    const belongs = text.match(new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(name)}${BELONGS}`, 'giu'))?.length ?? 0;
    return mentions > belongs;
  });
  if (named.length) return named.map((character) => character.id);
  const artist = characters.find((character) => character.isArtist);
  if (artist && !absent.has(artist.id) && (scene.lipSync || scene.mode === 'PERFORMANCE' || ARTIST_WORDS.test(text))) return [artist.id];
  return [];
}
