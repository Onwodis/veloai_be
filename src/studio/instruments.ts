/**
 * Musical instruments drawn right. Generated video gets instruments wrong in ways every musician sees
 * at once: an acoustic guitar with three strings, a neck that bends, piano keys in a random pattern,
 * a drummer holding one stick, a trumpet with five valves. When a shot names an instrument, its prompt
 * says how that instrument is really built (the first frame especially: the video keeps what the first
 * frame draws), the negative prompt bans the usual failures, and the director's review checks it.
 *
 *   instrumentLine(scene, short?)  how each named instrument is built + the rule for every instrument
 *   instrumentNegative(scene)      the instrument failures to keep out ('' when no instrument)
 *   INSTRUMENT_CHECK               what the reviewer checks on any shot with an instrument in it
 */

interface Instrument {
  test: RegExp;
  /** A general entry left out when a more specific one already covers the scene (a ukulele is not a guitar). */
  coveredBy?: RegExp;
  /** ...unless the scene also names this one outright. */
  alsoWhen?: RegExp;
  /** How the real one is built and played (full: the first frame; short: the motion prompt). */
  full: string;
  short: string;
}

/** Order matters: the specific ones (electric, bass, talking drum) before the general ones (guitar, drum). */
const INSTRUMENTS: Instrument[] = [
  {
    test: /\b(bass guitar|bassist|electric bass|bass player)\b/i,
    full: 'the bass guitar is a real one: a long neck with exactly four thick strings running the full length from the bridge to four tuning pegs, metal frets along the neck',
    short: 'bass guitar: exactly four thick strings',
  },
  {
    test: /\b(electric guitar\w*|lead guitar\w*|guitar solo|stratocaster|telecaster|les paul)\b/i,
    full: 'the electric guitar is a real one: a solid body with pickups and control knobs, exactly six strings running from the bridge up the whole neck to six tuning pegs on the headstock, metal frets and dot markers along the fingerboard',
    short: 'electric guitar: exactly six strings, frets along the neck',
  },
  {
    test: /\b(ukulele\w*)\b/i,
    full: 'the ukulele is a real one: a small wooden body with one round sound hole and exactly four strings to four tuning pegs',
    short: 'ukulele: exactly four strings',
  },
  {
    test: /\b(guitar\w*|strum\w*|acoustic)\b/i,
    coveredBy: /guitar|ukulele/,
    alsoWhen: /\bacoustic guitar/i,
    full: 'the acoustic guitar is a real one: a hollow wooden body with one round sound hole, exactly six strings running from the bridge over the sound hole up the full straight neck to six tuning pegs (three on each side of the headstock), metal frets and dot markers along the fingerboard; one hand frets chords on the neck while the other strums or picks over the sound hole',
    short: 'acoustic guitar: exactly six strings over one round sound hole, a straight fretted neck, six tuning pegs',
  },
  {
    test: /\b(piano\w*|pianist|keys player|on the keys|keyboard\w*|synth\w*)\b/i,
    full: 'the keyboard is a real one: evenly spaced white keys with the black keys in the repeating pattern of two then three, fingers pressing individual keys, both hands on the keys',
    short: 'piano keys: black keys in groups of two and three, fingers on single keys',
  },
  {
    test: /\b(talking drum\w*|dundun|gangan)\b/i,
    full: 'the talking drum is a real one: hourglass-shaped with leather tension cords running down its sides, held under one arm and squeezed to bend the pitch, struck with one curved stick',
    short: 'talking drum: hourglass body with tension cords, one curved stick',
  },
  {
    test: /\b(djembe\w*|conga\w*|bongo\w*|hand drum\w*)\b/i,
    full: 'the hand drum is a real one: a goblet-shaped body with a skin head, played with open palms and fingers, no sticks',
    short: 'hand drum: skin head, played with bare hands',
  },
  {
    test: /\b(drum\w*|percussion\w*)\b/i,
    coveredBy: /talking drum|hand drum/,
    alsoWhen: /\b(drum kit|drum set|drummer)\b/i,
    full: 'the drum kit is a real one: a bass drum, a snare, toms, a hi-hat and cymbals on stands; the drummer holds one wooden stick in each hand and the sticks strike the drum heads and cymbals',
    short: 'drum kit: kick, snare, toms, hi-hat and cymbals; one stick in each hand',
  },
  {
    test: /\b(sax\w*)\b/i,
    full: 'the saxophone is a real one: a curved brass body with many pearl-topped keys down its length and a mouthpiece in the player’s mouth, fingers on the keys',
    short: 'saxophone: curved brass body, keys down its length, mouthpiece in the mouth',
  },
  {
    test: /\b(trumpet\w*|horn section|horn player|trumpeter)\b/i,
    full: 'the trumpet is a real one: three piston valves pressed by the fingers of one hand, a forward-facing bell, the mouthpiece at the lips',
    short: 'trumpet: exactly three valves, bell forward',
  },
  {
    test: /\b(violin\w*|fiddle\w*)\b/i,
    full: 'the violin is a real one: exactly four strings, an f-hole on each side of the bridge, a chin rest under the jaw, the bow drawn across the strings between the bridge and the fingerboard',
    short: 'violin: exactly four strings, the bow across them',
  },
  {
    test: /\b(cell[oi]s?|cellist)\b/i,
    full: 'the cello is a real one: exactly four strings, played seated with the body between the knees standing on its endpin, the bow across the strings',
    short: 'cello: exactly four strings, played seated with a bow',
  },
  {
    test: /\b(kora\w*)\b/i,
    full: 'the kora is a real one: a large round calabash body covered in hide with a long straight neck and about twenty-one strings in two rows, played with the thumbs and index fingers',
    short: 'kora: calabash body, two rows of strings',
  },
  {
    test: /\b(flute\w*|flautist)\b/i,
    full: 'the flute is a real one: a straight silver tube held sideways to the right, lips over the mouth hole, fingers on the keys',
    short: 'flute: held sideways, fingers on the keys',
  },
  {
    test: /\b(DJ\w*|turntabl\w*|CDJ\w*)\b/,
    full: 'the DJ setup is a real one: two turntables or decks either side of a mixer with knobs and faders, the DJ’s hands on a platter and the faders',
    short: 'DJ setup: two decks and a mixer',
  },
];

/** Any instrument at all (a band, an orchestra): the general rule still applies. */
const ANY_INSTRUMENT = /\b(live band|the band|band plays|orchestra\w*|instrument\w*|musician\w*|string section|string quartet|brass band|brass section)\b/i;

/** The rule for every instrument, whatever it is. */
const EVERY_INSTRUMENT =
  'Every instrument is a real, complete, correctly built instrument that keeps exactly the same shape, size and number of strings, keys and parts in every frame; fingers press real strings and keys and never merge with them or pass through the instrument; the instrument never bends, melts or changes.';

/** The instruments a scene names (the first three, most specific first). */
function named(scene: string): Instrument[] {
  const found: Instrument[] = [];
  for (const item of INSTRUMENTS) {
    if (found.length >= 3) break;
    if (!item.test.test(scene)) continue;
    // "electric guitar" is not also an acoustic one, a talking drum is not a drum kit (unless the scene names both).
    if (item.coveredBy && found.some((other) => item.coveredBy!.test(other.short)) && !item.alsoWhen?.test(scene)) continue;
    found.push(item);
  }
  return found;
}

/** How the instruments in this scene are really built ('' when it names none). */
export function instrumentLine(scene: string | undefined, short = false): string {
  if (!scene) return '';
  const items = named(scene);
  if (!items.length && !ANY_INSTRUMENT.test(scene)) return '';
  const built = items.map((item) => (short ? item.short : item.full)).join('; ');
  if (short) return `Instruments built right: ${built ? `${built}. ` : ''}Each keeps its exact shape and string / key count all shot; fingers never merge with strings or keys.`;
  return `${built ? `Instruments: ${built.charAt(0).toUpperCase()}${built.slice(1)}. ` : ''}${EVERY_INSTRUMENT}`;
}

/** The instrument failures generated video falls into ('' when the scene has no instrument). */
export function instrumentNegative(scene: string | undefined): string {
  if (!scene || (!named(scene).length && !ANY_INSTRUMENT.test(scene))) return '';
  return (
    'missing strings, wrong number of strings, too few strings, extra strings, strings ending mid-neck, warped guitar neck, bent neck, missing sound hole, extra tuning pegs, ' +
    'melting instrument, morphing instrument, deformed instrument, toy instrument, fingers merging with strings, hands passing through the instrument, ' +
    'irregular piano keys, black keys in the wrong pattern, single drumstick, bent drumsticks, floating instrument, '
  );
}

/** What the reviewer checks on a shot with an instrument in it. */
export const INSTRUMENT_CHECK =
  'Check every INSTRUMENT in the frames the way a musician would: a guitar must have six strings (bass four, ukulele, violin and cello four) running the full straight neck, one sound hole on an acoustic, frets and tuning pegs; piano black keys in groups of two and three; a drummer with a stick in each hand; a trumpet with three valves. ' +
  'Too few or too many strings, a bent or melting neck, keys in a random pattern, fingers merging with the strings or an instrument that changes shape is POOR_QUALITY (high): it looks fake to every viewer who plays.';

/** Whether a scene shows an instrument at all. */
export const hasInstrument = (scene: string | undefined): boolean => Boolean(scene && (named(scene).length || ANY_INSTRUMENT.test(scene)));
