/**
 * Craft library: how good music videos are made, as short notes the director retrieves per project
 * (table craft_notes, mig 063). Grounding instead of guessing: the storyboard plans with the notes
 * that match the song (genre, mood, vision, place, the words sung), found with Postgres full-text
 * search (weighted title + tags over body, ranked), a handful at a time so the prompt stays focused.
 *
 *   sync     NOTES below are upserted at boot (source 'code'); notes removed here are removed there
 *   search   craftFor(project) → at most 5 notes, ≈ 2,500 characters; [] when the table isn't there
 *            yet (migration pending) or nothing matches, so a director call never fails on it
 *
 * Notes describe craft, never a real person's work to copy. Keep each under ~500 characters.
 */
import { sql } from './sql.js';
import { logger } from '../utils/logger.js';

type Topic = 'genre' | 'structure' | 'camera' | 'place' | 'story' | 'performance';

interface Note {
  id: string;
  topic: Topic;
  title: string;
  tags: string;
  body: string;
}

const NOTES: Note[] = [
  /* genres */
  {
    id: 'genre-afrobeats',
    topic: 'genre',
    title: 'Afrobeats music videos',
    tags: 'afrobeats afrobeat afropop naija nigerian ghana party love groove dance',
    body: 'Warm, sunlit or neon-night colour; the groove is the camera’s pulse: bounce and sway moves land on the kick and the log-drum or shaker accents. Performance mixes close, confident lip sync with group dance moments (friends, a crew, a love interest). Real places: streets, rooftops, beach bars, lounges, homes full of people. Style matters: crisp fits, jewellery, fresh hair; joy and swagger rather than menace.',
  },
  {
    id: 'genre-amapiano',
    topic: 'genre',
    title: 'Amapiano music videos',
    tags: 'amapiano piano log drum south africa dance yanos groove party',
    body: 'Long grooves with a log-drum bassline: let shots breathe across 4-8 bars, then cut hard on the drop when the log drum returns. Dance is central (footwork, shoulder groove, crowd unison), shot wide enough to see the feet, with slow push-ins on the vibe. Township streets, taverns, rooftops, car meets, house parties at golden hour and night. Laid-back cool, matching crew outfits, bucket hats and sneakers.',
  },
  {
    id: 'genre-alte',
    topic: 'genre',
    title: 'Alté and Afro-fusion videos',
    tags: 'alte alté afro-fusion afrofusion indie art fashion experimental soul',
    body: 'Art-led: bold fashion, unusual framing (centred symmetry, negative space, tableaux), film-grain or vintage colour, slower cutting. Story can be metaphorical and dreamlike rather than literal. Small casts, intimate performance, real interiors with character (old houses, studios, markets at off-hours). Avoid generic club glamour.',
  },
  {
    id: 'genre-highlife',
    topic: 'genre',
    title: 'Highlife and palmwine videos',
    tags: 'highlife palmwine guitar band brass ghana nigeria classic celebration',
    body: 'Celebratory and communal: live-band feel (guitar, horns, percussion seen on screen), dancing elders and youth together, owambe or outdooring parties, traditional prints (kente, ankara, aso-oke) worn proudly. Warm daylight, generous wide shots of the gathering, close-ups of hands on instruments and smiling faces. Gentle camera moves that sway with the rhythm.',
  },
  {
    id: 'genre-gospel',
    topic: 'genre',
    title: 'Gospel and worship videos',
    tags: 'gospel worship praise christian church faith choir spiritual hymn afrogospel',
    body: 'Sincerity over spectacle: real emotion, closed eyes, raised hands, tears allowed. Light motivated from windows, candles or stage wash; soft haze; slow, reverent camera (push-ins, gentle cranes). Settings: church interiors, choir lofts, hills or fields at dawn, homes. Praise songs can open up into joyful dance and choir movement; worship stays intimate. Modest, elegant wardrobe.',
  },
  {
    id: 'genre-hiphop',
    topic: 'genre',
    title: 'Hip-hop and rap videos',
    tags: 'hip hop hiphop rap trap drill bars street hustle flex cypher',
    body: 'Attitude and presence: low angles, wide lenses close to the artist, the crew behind, direct eye contact with the lens on the punchlines. Cut on the snare and on rhyme ends; speed ramps and whip pans on switch-ups. Locations with texture (blocks, garages, rooftops, cars, studios). Drill keeps it darker and colder; trap brighter with luxury flex. Lyrics often reference places and objects: show them.',
  },
  {
    id: 'genre-street-pop',
    topic: 'genre',
    title: 'Street-pop and zanku videos',
    tags: 'street pop streetpop zanku legwork galala shaku lagos street energy',
    body: 'High energy and crowds: dance challenges with clear, repeatable moves shot head to toe, street corners and markets full of real people, okadas and danfos in the background, handheld camera that moves with the dancers. Bright daylight, bold colours, quick cuts on the percussion. The artist is the life of the street.',
  },
  {
    id: 'genre-rnb',
    topic: 'genre',
    title: 'R&B and soul videos',
    tags: 'rnb r&b soul love romance slow jam sensual ballad smooth',
    body: 'Intimacy: close framing, shallow focus, slow push-ins and drifting moves, warm practical light (lamps, candles, city lights through windows), rain or night drives. Two-person story beats with glances and touches; performance can be seated or by a window. Cut on phrase ends rather than every beat. Rich, saturated skin tones; tasteful sensuality.',
  },
  {
    id: 'genre-dancehall',
    topic: 'genre',
    title: 'Dancehall and reggae videos',
    tags: 'dancehall reggae caribbean jamaica riddim party bashment one drop',
    body: 'Dancehall: vivid colour, dance crews, sound systems, street parties, quick cuts on the riddim. Reggae: relaxed and rooted, natural light, community scenes, nature, slower moves. Both reward real crowds and authentic local style over studio sets.',
  },
  {
    id: 'genre-pop',
    topic: 'genre',
    title: 'Pop videos',
    tags: 'pop dance pop radio catchy bright chorus concept',
    body: 'One clear visual concept the viewer can describe in a sentence, a signature look per section, choreography or a memorable prop on the chorus, and clean, bright, polished images. Every chorus should feel like a payoff: bigger set, more people, bolder camera.',
  },
  {
    id: 'genre-afro-house',
    topic: 'genre',
    title: 'Afro-house and electronic videos',
    tags: 'afro house afrohouse electronic edm dj club deep house techno',
    body: 'Hypnotic: long takes and slow builds that follow the arrangement, strobes and silhouettes, crowds moving as one, DJ booth and hands on decks, landscapes for breakdowns. Cut density rises with the build and explodes on the drop.',
  },
  {
    id: 'genre-traditional',
    topic: 'genre',
    title: 'Traditional and fuji / juju styled videos',
    tags: 'fuji juju apala traditional yoruba igbo hausa cultural owambe talking drum',
    body: 'Culture as the star: talking drums and percussion seen and felt, aso-ebi crowds, gele and agbada, spraying money at parties, palaces, compounds and festivals. Respectful, celebratory framing with wide group shots and close details of fabric, beads and drums.',
  },

  /* song structure */
  {
    id: 'structure-opening',
    topic: 'structure',
    title: 'The opening seconds',
    tags: 'intro hook opening first shot attention scroll start',
    body: 'The first shot must stop a scroll within a second: motion from frame one, the most striking image of the video, or the artist’s eyes to the lens. A cold open can pull the strongest moment forward, then rewind into the story. Never open on a slow empty establishing shot.',
  },
  {
    id: 'structure-verse',
    topic: 'structure',
    title: 'Verses',
    tags: 'verse story setup narrative lines words',
    body: 'Verses carry the story: show what the lines describe (or their metaphor) with one clear action per scene, intercut with calmer performance. Keep the energy below the chorus so the hook can lift it.',
  },
  {
    id: 'structure-chorus',
    topic: 'structure',
    title: 'Choruses and hooks',
    tags: 'chorus hook refrain repeat payoff home',
    body: 'Each chorus is a payoff: the strongest performance set-up (a "home" look the viewer learns), biggest camera moves and the most people. Repeated choruses echo the same home but escalate (wider, more cast, new angle) so repetition feels earned.',
  },
  {
    id: 'structure-bridge',
    topic: 'structure',
    title: 'Bridge and breakdown',
    tags: 'bridge breakdown turn change pause middle eight',
    body: 'The bridge is the turn: a new place, a change of light or time, a revelation in the story, or a stripped-back intimate performance. Slow the cutting, then rebuild into the final chorus.',
  },
  {
    id: 'structure-outro',
    topic: 'structure',
    title: 'Final chorus and outro',
    tags: 'outro ending final chorus resolution finish',
    body: 'The final chorus is the peak: everything at its biggest. The outro resolves the story (a reunion, a departure, a quiet look) and lets the last image linger as the music fades.',
  },

  /* camera and cutting */
  {
    id: 'camera-performance',
    topic: 'camera',
    title: 'Covering a lip-synced performance',
    tags: 'performance lip sync singing close-up face camera coverage',
    body: 'Close-up and medium close-up, face toward the lens, mouth unobstructed, steady framing; small head and body movement on the groove. Vary the angle between performance scenes (eye level, low, profile into turn) rather than moving the camera wildly during the words.',
  },
  {
    id: 'camera-dance',
    topic: 'camera',
    title: 'Covering dance',
    tags: 'dance choreography crew moves footwork group',
    body: 'Show the whole body for footwork (wide or full shot), then go tight on the hits. Cut on the move’s accents, never mid-step. Low angles make dancers bigger; a circling move builds energy. Unison moments read best frontal and wide.',
  },
  {
    id: 'camera-rhythm',
    topic: 'camera',
    title: 'Cutting to the music',
    tags: 'edit cut rhythm beat bar drop pace transition',
    body: 'Cuts land on downbeats and section changes; the biggest moves sit on drops and chorus hits. Change shot size or angle on every cut. Calm parts: fewer, longer shots. Rising energy: more cuts and movement. Transitions (whip, match cut, push-through) work best on a hit.',
  },
  {
    id: 'camera-broll',
    topic: 'camera',
    title: 'Atmosphere and B-roll',
    tags: 'broll b-roll atmosphere details instrumental intro break',
    body: 'Instrumentals and breaks carry places and details: hands, light through leaves, traffic, food, fabrics, crowds, signage. Shoot real textures with motivated light; keep them in the same world as the story so they feel like part of it.',
  },

  /* places */
  {
    id: 'place-lagos',
    topic: 'place',
    title: 'Lagos on screen',
    tags: 'lagos nigeria naija island lekki ikoyi mainland yaba surulere victoria island',
    body: 'Contrast is the story: island skylines, bridges and beach bars against mainland markets, danfos, okadas, street food and dense traffic. Owambe parties with aso-ebi, rooftop lounges at night, compound homes. Real Lagos crowds, signage and hustle make it feel authentic.',
  },
  {
    id: 'place-abuja',
    topic: 'place',
    title: 'Abuja on screen',
    tags: 'abuja nigeria capital fct aso rock',
    body: 'Clean, wide boulevards, modern architecture, rocky hills (Aso Rock, Zuma Rock on the road), upscale lounges and gardens: calmer and more spacious than Lagos, good for elegant or romantic stories.',
  },
  {
    id: 'place-accra',
    topic: 'place',
    title: 'Accra on screen',
    tags: 'accra ghana osu jamestown labadi kente',
    body: 'Painted streets and lighthouse views in Jamestown, Osu nightlife, Labadi beach, markets, chop bars and colourful kente and print fashion. Warm golden light and a relaxed, friendly energy.',
  },
  {
    id: 'place-johannesburg',
    topic: 'place',
    title: 'Johannesburg on screen',
    tags: 'johannesburg joburg jozi soweto south africa township',
    body: 'Township streets and taverns, car culture, city skyline and rooftops, highveld golden hour. Amapiano crowds, matching crew fits and open spaces for dance.',
  },
  {
    id: 'place-nairobi',
    topic: 'place',
    title: 'Nairobi on screen',
    tags: 'nairobi kenya matatu gengetone east africa',
    body: 'Painted matatus with music and lights, busy CBD streets, green hills and city views, markets and modern lounges. Youthful street energy for gengetone and pop, calm landscapes for slower songs.',
  },
  {
    id: 'place-london',
    topic: 'place',
    title: 'London on screen',
    tags: 'london uk britain estate south london diaspora',
    body: 'Estates, corner shops, buses and the underground, grey daylight and wet night streets with neon reflections, rooftop views. The diaspora story (two worlds, family, home) often lands well here.',
  },

  /* story themes */
  {
    id: 'story-love',
    topic: 'story',
    title: 'Love songs',
    tags: 'love romance relationship baby girl heart wedding date crush',
    body: 'Build a small, specific story: a meeting, a shared ritual (cooking, a drive, a dance), a moment of doubt on the bridge and a reunion. Chemistry lives in glances, hands and laughter; keep it tasteful and warm.',
  },
  {
    id: 'story-heartbreak',
    topic: 'story',
    title: 'Heartbreak songs',
    tags: 'heartbreak breakup sad pain lonely cheating tears gone',
    body: 'Show absence: the empty side of the bed, an unanswered phone, memories in warmer light intercut with a colder present. Performance is restrained and close; rain, night and reflections help. End on acceptance or a hint of moving on.',
  },
  {
    id: 'story-hustle',
    topic: 'story',
    title: 'Hustle and rise stories',
    tags: 'hustle grind money rise success struggle street dream blessing',
    body: 'Before and after: the grind (early mornings, work, setbacks) against the arrival (celebration, family, the dream realised). Ground the rise in real, specific places and people rather than generic luxury.',
  },
  {
    id: 'story-celebration',
    topic: 'story',
    title: 'Party and celebration songs',
    tags: 'party celebrate enjoy owambe club vibe dance weekend turn up',
    body: 'Let the party grow: arrive, warm up, peak on the final chorus. Real crowds with distinct characters (the best dancer, the couple, the friend group), drinks and food, spraying money where it fits the culture.',
  },
  {
    id: 'story-faith',
    topic: 'story',
    title: 'Faith and gratitude songs',
    tags: 'god faith grace thank blessing prayer testimony gratitude',
    body: 'Testimony told through people: a family, a struggle overcome, a community gathering. Light as a symbol (sunrise, windows, candles); sincere performance; joy that feels lived, not staged.',
  },
  {
    id: 'performance-emotion',
    topic: 'performance',
    title: 'Performing the words',
    tags: 'emotion expression singing intensity face acting',
    body: 'Match intensity to the line: soft verses subtle, full-voice hooks full out, hums and whispered lines barely open. Emotion shows on the whole face (brows, eyes, cheeks) and in the body’s groove, never a blank stare.',
  },
];

/** Upserts the notes above (source 'code') and removes code notes no longer listed. Never throws. */
export async function syncCraftLibrary(): Promise<number> {
  try {
    for (const note of NOTES) {
      await sql`
        INSERT INTO craft_notes (id, topic, title, tags, body, source, updated_at)
        VALUES (${note.id}, ${note.topic}, ${note.title}, ${note.tags}, ${note.body}, 'code', now())
        ON CONFLICT (id) DO UPDATE SET topic = EXCLUDED.topic, title = EXCLUDED.title, tags = EXCLUDED.tags, body = EXCLUDED.body, updated_at = now()
        WHERE craft_notes.source = 'code'`;
    }
    await sql`DELETE FROM craft_notes WHERE source = 'code' AND NOT (id = ANY(${NOTES.map((note) => note.id)}::text[]))`;
    return NOTES.length;
  } catch (error) {
    logger.warn({ err: error }, 'craft library: sync skipped (migration 063 pending?)');
    return 0;
  }
}

/** Common words that say nothing about a video's craft. */
const STOP = new Set(
  'the a an and or but of to in on at for with from by is are was were be been it its this that these those i you he she we they me my your our their him her us them so as if not no yes do does did have has had will would can could should just like oh ooh yeah baby na go come get got make made say said know one all up out down over into about when where what who how why then than there here now very really more most some any every each video song music'.split(' '),
);

/** OR query from free text: the distinct meaningful words, capped (Postgres ranks by how many match and where). */
export function craftQuery(...texts: (string | null | undefined)[]): string {
  const words = texts
    .join(' ')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((word) => word.length >= 3 && !STOP.has(word));
  return [...new Set(words)].slice(0, 60).join(' | ');
}

/**
 * The notes for a project: genre and place weigh most (they are repeated in the query), then the
 * mood, vision and the words sung. At most `limit` notes, best first; [] on any problem.
 */
export async function craftFor(input: { genre: string; mood?: string; vision?: string; place?: string; lyrics?: string | null }, limit = 5): Promise<string[]> {
  const query = craftQuery(input.genre, input.genre, input.place, input.place, input.mood, input.vision, (input.lyrics ?? '').slice(0, 3000));
  if (!query) return [];
  try {
    const rows = await sql<{ title: string; body: string }[]>`
      SELECT title, body FROM craft_notes, to_tsquery('english', ${query}) AS q
      WHERE search @@ q
      ORDER BY ts_rank_cd(search, q, 32) DESC, topic
      LIMIT ${limit}`;
    return rows.map((row) => `${row.title}: ${row.body}`);
  } catch (error) {
    logger.warn({ err: error }, 'craft library: search skipped');
    return [];
  }
}
