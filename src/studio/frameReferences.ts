/**
 * The real pictures the first frame is drawn from, and the words that tell the image model what each one is.
 *
 *   the place     the scene's own photo, or the venue's
 *   the people    each person's own photos, one person after the other, NAMED: with two people in a shot the
 *                 model used to get an unlabelled pile of faces and mixed them up
 *   the outfit    one photo of the costume
 *   the props     photos of the objects the script names
 *
 * Only real photos (and frames of real footage of the person): never a generated frame.
 */
import type { TakeSpec } from './types.js';

/** How many pictures an image model follows well: the newer ones hold many more than the first did. */
export const frameRoom = (endpoint: string): number => (/nano-banana-(?:pro|2)|gemini-3|seedream|gpt-image/i.test(endpoint) ? 10 : 6);

/** Tells the keyframe model what each reference image is, in the order they are given (one person, or nobody named). */
export function keyframeGuide(input: { place: boolean; venue: boolean; photos: number; still: boolean; stillFirst?: boolean; outfits?: number; design?: boolean }): string {
  if (!input.photos) return '';
  // Outfit photos come last: wardrobe only (never a face, body, place or light).
  const outfits = (first: number): string => (input.outfits ? ` ${outfitLine(first, input.outfits)}` : '');
  const parts: string[] = [];
  let next = 1;
  if (input.place) {
    parts.push(placeGuide(input.venue, Boolean(input.design)));
    next = 2;
  }
  if (input.still && input.stillFirst) {
    // A performance capture leads: their real face singing, then the photos for styling and angles.
    parts.push(
      `Reference image ${next} is a frame of the person's real face from their own performance capture: their face and expression come FIRST from it (match that face and how it moves exactly); take no wardrobe, place or light from it.`,
    );
    const first = next + 1;
    const end = first + input.photos - 1;
    parts.push(input.photos === 1 ? `Reference image ${first} is a real photo of the cast: styling, hair and angles.` : `Reference images ${first} to ${end} are real photos of the cast: styling, hair and angles.`);
    return parts.join(' ') + outfits(end + 1);
  }
  const last = next + input.photos - 1;
  parts.push(input.photos === 1 ? `Reference image ${next} is a real photo of the cast: the identity.` : `Reference images ${next} to ${last} are real photos of the cast: the identity.`);
  if (input.still) {
    parts.push(
      `Reference image ${last + 1} is a still of the same person singing, from their own video: it shows how their face really moves when they sing; use it for the expression only (not the wardrobe, place or light).`,
    );
  }
  return parts.join(' ') + outfits(last + (input.still ? 2 : 1));
}

const placeGuide = (venue: boolean, design: boolean): string =>
  venue
    ? design
      ? `Reference image 1 is a design picture of the set: build the shot in that place (its layout, architecture, set pieces, props, colours and light), draw the cast into it and render everything as a real photograph (never copy the picture's own rendering); take no person from it.`
      : `Reference image 1 is a real photo of the location: take the place, set, props and light from it and draw the cast into it; take no person from it.`
    : `Reference image 1 is the scene photo the creator gave: follow its place, composition and light.`;

const outfitLine = (first: number, count: number): string =>
  `${count === 1 ? `Reference image ${first} is a photo of the costume` : `Reference images ${first} to ${first + count - 1} are photos of the costumes`}: dress the cast exactly in it (garments, cut, colours, fabric, accessories, shoes); take no face, body, place or light from ${count === 1 ? 'it' : 'them'}.`;

const imagesText = (first: number, count: number): string => (count === 1 ? `Reference image ${first}` : `Reference images ${first} to ${first + count - 1}`);

export interface FrameReferences {
  keys: string[];
  guide: string;
  /** Each person's own pictures, as sent (what the finished frame is compared with). */
  people: { name: string; keys: string[] }[];
}

type ReferenceSpec = Pick<TakeSpec, 'sceneKey' | 'sceneIsVenue' | 'venueDesign' | 'identityKeys' | 'identityElements' | 'wardrobeKeys' | 'propKeys'>;

/** Pure: the pictures for the first frame, in order, with their guide. The faces always come first. */
export function frameReferences(spec: ReferenceSpec, options: { singing: boolean; room: number }): FrameReferences {
  const place = spec.sceneKey ? [spec.sceneKey] : [];
  const room = options.room - place.length;
  const people = (spec.identityElements ?? []).filter((person) => person.keys.length);

  if (people.length > 1) {
    const cast = people.slice(0, 4);
    // Every person keeps at least two pictures (three when there is room) before a costume or a prop gets one.
    const each = Math.min(4, Math.max(1, Math.floor(room / cast.length)));
    const groups = cast.map((person) => ({ name: person.name, captured: Boolean(person.captured), keys: [...new Set(person.keys)].slice(0, each) }));
    const used = groups.reduce((sum, group) => sum + group.keys.length, 0);
    const extras = extraPictures(spec, room - used);
    let next = place.length + 1;
    const guide = [
      place.length ? placeGuide(Boolean(spec.sceneIsVenue), Boolean(spec.venueDesign)) : '',
      ...groups.map((group) => {
        const first = next;
        next += group.keys.length;
        return `${imagesText(first, group.keys.length)} ${group.keys.length === 1 ? 'is' : 'are'} ${group.name} and nobody else${group.captured ? ' (the first is a frame of their real face in motion: it leads)' : ''}.`;
      }),
      'Each person keeps their own face, hair, beard, skin tone and build from their own images; never swap, blend or average them.',
      extrasGuide(extras, next),
    ].filter(Boolean).join(' ');
    return { keys: [...place, ...groups.flatMap((group) => group.keys), ...extras.outfits, ...extras.props.map((prop) => prop.key)], guide, people: groups.map(({ name, keys }) => ({ name, keys })) };
  }

  const person = people[0];
  // A singing shot of one person also gets a still of them singing from their own video (real footage,
  // never a generated frame) so the first frame's expression is theirs.
  const singer = options.singing ? person?.expressions?.[0] : undefined;
  const captured = Boolean(person?.captured);
  const all = [...new Set([...spec.identityKeys, ...(person?.keys ?? [])])];
  // A performance capture leads (their real face and expression first); else the still only joins the photos.
  const still = singer && (captured ? room >= 2 : room >= 3 && all.length >= 2) ? [singer] : [];
  const cast = all.filter((key) => !still.includes(key));
  // Costume and prop photos only take room the faces leave: at least three of the person's own pictures stay.
  const extras = cast.length ? extraPictures(spec, room - still.length - Math.min(3, cast.length)) : { outfits: [], props: [] };
  const photos = cast.slice(0, Math.max(0, room - still.length - extras.outfits.length - extras.props.length));
  const guide = keyframeGuide({ place: place.length > 0, venue: Boolean(spec.sceneIsVenue), photos: photos.length, still: still.length > 0, stillFirst: captured, outfits: extras.outfits.length, design: Boolean(spec.venueDesign) });
  const next = place.length + still.length + photos.length + extras.outfits.length + 1;
  return {
    keys: [...place, ...(captured ? [...still, ...photos] : [...photos, ...still]), ...extras.outfits, ...extras.props.map((prop) => prop.key)],
    guide: [guide, extrasGuide({ outfits: [], props: extras.props }, next)].filter(Boolean).join(' '),
    people: photos.length || still.length ? [{ name: person?.name ?? 'the subject', keys: captured ? [...still, ...photos] : [...photos, ...still] }] : [],
  };
}

type Extras = { outfits: string[]; props: { name: string; key: string }[] };

/** One costume photo, then up to two prop photos, in whatever room the faces leave. */
function extraPictures(spec: ReferenceSpec, left: number): Extras {
  const outfits = (spec.wardrobeKeys ?? []).slice(0, Math.max(0, Math.min(1, left)));
  return { outfits, props: (spec.propKeys ?? []).slice(0, Math.max(0, Math.min(2, left - outfits.length))) };
}

function extrasGuide(extras: Extras, first: number): string {
  const parts = extras.outfits.length ? [outfitLine(first, extras.outfits.length)] : [];
  extras.props.forEach((prop, index) => {
    parts.push(`Reference image ${first + extras.outfits.length + index} is a photo of ${prop.name}: show exactly that object where the scene has it; take no place, person or light from it.`);
  });
  return parts.join(' ');
}
