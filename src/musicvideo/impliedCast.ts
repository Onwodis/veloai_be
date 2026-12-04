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
const ARTIST_WORDS = /\bthe\s+(?:lead\s+)?(?:artist|singer|rapper|vocalist|frontman|frontwoman)\b/i;

/** The scene's cast: its own when it has one, otherwise who its words put on screen (may be empty). */
export function impliedCast(scene: CastableScene, characters: readonly CastCandidate[]): string[] {
  if (scene.characterIds?.length) return scene.characterIds;
  const text = `${scene.prompt ?? ''}\n${scene.description}`;
  const named = characters.filter((character) => {
    const name = character.name.trim();
    if (name.length < 2) return false;
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(name)}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(text);
  });
  if (named.length) return named.map((character) => character.id);
  const artist = characters.find((character) => character.isArtist);
  if (artist && (scene.lipSync || scene.mode === 'PERFORMANCE' || ARTIST_WORDS.test(text))) return [artist.id];
  return [];
}
