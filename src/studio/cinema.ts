/**
 * Cinematography vocabulary shared by the director, the take generator and
 * assembly. KEEP IN SYNC with fe/src/utils/studioApi.ts (labels for the UI).
 *
 * Realism comes from three places, not one magic prompt:
 *   1. identity: a photoreal keyframe of the creator made from their own
 *      reference photos, which the video model then animates;
 *   2. camera language: real lenses, real camera moves, motivated light;
 *   3. finishing: grade, grain, halation-free sharpening, letterbox and a
 *      proper encode at assembly (see assemble.ts).
 */
import { CINEMATIC_MAX_SECONDS, FX_TRANSITIONS, isCinematic } from '../media/fxLibrary.js';
import { instrumentLine, instrumentNegative } from './instruments.js';
import type { Mood, ShotFeel } from '../musicvideo/songFeel.js';

export const SHOTS = {
  'aerial-establishing': 'Aerial drone establishing shot, slow steady forward glide over the real location',
  'aerial-orbit': 'Aerial drone shot slowly orbiting the subject in a smooth wide arc, the landscape turning behind them',
  'aerial-reveal': 'Drone rises from behind an obstacle and tilts down to reveal the subject in the wider landscape',
  'aerial-topdown': "Top-down bird's-eye drone shot looking straight down, slow rotation",
  wide: 'Wide shot, subject full body in the environment, locked-off tripod camera',
  medium: 'Medium shot from the waist up, gentle handheld float',
  'close-up': 'Close-up on the face, 85mm lens, shallow depth of field, eyes in sharp focus',
  'extreme-close-up': 'Extreme close-up detail shot, macro lens, very shallow focus',
  tracking: 'Steadicam tracking shot following the subject as they move, smooth and stable',
  'dolly-in': 'Slow, subtle push-in towards the subject',
  'dolly-out': 'Slow dolly pull-back revealing more of the scene',
  crane: 'Gentle jib shot rising from eye level to a slightly high angle',
  'low-angle': 'Slightly low angle looking up at the subject, steady and natural',
  handheld: 'Handheld documentary camera with subtle natural shake, intimate and immediate',
  'slow-motion': 'High-frame-rate slow motion capture, every movement smooth and deliberate',
  performance: 'Subject singing directly to camera with real emotion on the whole face, medium close-up',
  // Kinetic music-video camera (bold / wild energy).
  'fpv-dive': 'FPV drone dive: the camera plunges from height and races low across the scene, pulling up hard onto the subject',
  'fpv-flythrough': 'FPV drone flying fast through the space, threading a doorway or a gap in the crowd and banking around the subject',
  'orbit-360': 'Fast 360-degree orbit around the subject at chest height, the background whipping round behind them',
  'whip-pan': 'Whip pan: the camera snaps sideways onto the subject through a streak of motion blur and lands dead on them',
  'crash-zoom': "Crash zoom: a sudden, punchy zoom from wide straight into the subject's face, landing on the beat",
  'dutch-angle': 'Dutch angle: the frame tilted 20-30 degrees, tense and stylish, the subject sharp in the tilted frame',
  'worms-eye': "Worm's-eye view: the lens on the ground looking straight up at the subject towering over it against the sky",
  'overhead-spin': 'Overhead top-down shot directly above the subject, the frame slowly spinning',
  'dolly-zoom': 'Dolly zoom (vertigo effect): the subject stays the same size while the background stretches away behind them',
  snorricam: 'Body-mounted camera (snorricam): the subject locked in the centre of the frame while the world swings and bounces around them',
  'push-through': 'The camera pushes through a gap (a window, a fence, a crowd, hanging fabric) and lands on the subject',
  'speed-ramp': 'Speed ramp: real-time motion that drops into slow motion at the peak moment, then snaps back to speed',
  // High-end, professional moves (motion control, focus pulls, long takes): mind-blowing, never gimmicky.
  'bullet-time': 'Bullet time: the moment almost frozen in mid-air (hair, fabric, water or dust suspended) while the camera glides in an arc around the subject',
  'rack-focus': 'Rack focus: the shot opens sharp on a foreground detail, then the focus pulls to reveal the subject behind it, on the beat',
  reflection: 'Reflection shot: the subject first seen in a mirror, glass, chrome or a puddle, the camera moving to find the real person',
  'parallax-slide': 'Parallax slide: a smooth sideways slider move past layered foreground elements, the subject sharp in the middle ground',
  'motion-control': 'Motion-control sweep: a precise, robotic-arm camera arc that rises and swings round the subject in one immaculate, high-speed move',
  oner: 'One continuous take (a oner): the camera leads or follows the subject through the space, through doorways and past people, without a cut',
  'over-shoulder': 'Over-the-shoulder: framed past a foreground shoulder onto the subject, a slow drift that keeps the depth',
  'drone-pullback': 'Drone pull-back: from close on the subject the camera flies back and up in one move to reveal the whole place around them',
} as const;
export type Shot = keyof typeof SHOTS;
export const SHOT_IDS = Object.keys(SHOTS) as [Shot, ...Shot[]];
export const isAerial = (shot: string): boolean => shot.startsWith('aerial-');

/**
 * ffmpeg xfade transition + length. `cut` is a true hard cut (frames joined, no
 * blend, so no ghost frame). Blends are measured in BEATS of the song, like an
 * editor cutting to the music: a crossfade lasts one beat at any tempo
 * (`seconds` is the fallback when the tempo is unknown; clamped 0.25-1.2 s).
 */
export const TRANSITIONS = FX_TRANSITIONS;
export type Transition = keyof typeof TRANSITIONS;
export const TRANSITION_IDS = Object.keys(TRANSITIONS) as [Transition, ...Transition[]];

/** How long a transition lasts at this tempo (seconds; 0 = hard cut). */
export function transitionSeconds(id: Transition, bpm: number | null | undefined): number {
  const transition = TRANSITIONS[id];
  if (transition.beats === 0) return 0;
  if (!bpm || bpm < 40 || bpm > 240) return transition.seconds;
  // The cinematic library's slow ones (light leak, luma fade, dolly push) may take two beats of a slow song.
  return Math.min(isCinematic(id) ? CINEMATIC_MAX_SECONDS : 1.2, Math.max(0.25, (transition.beats * 60) / bpm));
}

/**
 * Colour looks applied at assembly (ffmpeg filters, applied before grain).
 * Deliberately subtle: heavy grades are what make footage read as fake.
 */
export const LOOKS = {
  natural: 'eq=contrast=1.03:saturation=1.02',
  filmic: "curves=master='0/0.03 0.25/0.22 0.5/0.5 0.75/0.79 1/0.97',colorbalance=rs=0.02:bs=0.03:rh=0.03:bh=-0.02,eq=saturation=0.94",
  'teal-orange': "colorbalance=rs=-0.05:gs=0.01:bs=0.07:rh=0.07:gh=0.02:bh=-0.07,curves=master='0/0.02 0.5/0.5 1/0.98',eq=saturation=1.05",
  'golden-hour': "colorbalance=rm=0.05:gm=0.02:bm=-0.05:rh=0.04:bh=-0.04,curves=master='0/0.03 0.5/0.52 1/0.98',eq=saturation=1.06",
  'cool-night': "colorbalance=rs=-0.03:bs=0.06:rm=-0.02:bm=0.04,curves=master='0/0.02 0.5/0.46 1/0.95',eq=saturation=0.9",
  noir: "hue=s=0,curves=master='0/0 0.3/0.22 0.7/0.8 1/1',eq=contrast=1.08",
  vivid: 'eq=contrast=1.06:saturation=1.15',
} as const;
export type Look = keyof typeof LOOKS;
export const LOOK_IDS = Object.keys(LOOKS) as [Look, ...Look[]];

export const ASPECTS = { '16:9': { width: 1920, height: 1080, model: '16:9' }, '9:16': { width: 1080, height: 1920, model: '9:16' }, '1:1': { width: 1440, height: 1440, model: '1:1' } } as const;
export type Aspect = keyof typeof ASPECTS;

/**
 * Appended to every generation prompt. Reads like real footage from a working
 * crew: available light, a real lens, and the small imperfections of real life.
 * No "epic", no glow, no haze machines unless the scene asks for them.
 */
export const REALISM =
  'Real live-action footage from a high-end shoot: true-to-life colour, real lens falloff, light grain. ' +
  'Real people groomed for camera by a pro team (hair and make-up done) with real skin: pores, small marks, natural asymmetry, flyaway hairs; never airbrushed. ' +
  'Well-fitted clothes with real fabric texture; an art-directed real location with depth.';

/** REALISM in brief, for singing shots (their lip-sync guidance takes most of the prompt). */
export const REALISM_SINGING =
  'Real live-action footage of real people: skin with pores, marks and a little sweat, moist eyes with real catchlights, flyaway hairs, real fabric that creases; never smoothed, retouched or AI-looking.';

/**
 * Production value: what separates a premium music video from a phone clip, at every camera energy
 * (natural included). Still real life (real light sources, real places, real skin): never the glossy
 * "AI cinematic" look, just a crew that knows its job.
 */
export const PRODUCTION_VALUE =
  'High-budget music-video production: cinema camera and primes, sharp eyes, light from real sources that shapes the face and falls off naturally, a composed frame with depth, true colour; ' +
  'the wardrobe is well chosen and worn, not pressed for a catalogue; hair and skin look as they do on a real night out. Never a beauty or fashion advert.';

/**
 * Production design per place: what a top production designer builds there, so the background is
 * breathtaking rather than ordinary, while staying a real, physically built set (nothing fantastical
 * unless the script asks for it).
 */
/** Riding in it, not standing beside it: a parked car must not bring passing windows and passengers into the shot. */
const INSIDE_VEHICLE =
  /\b(?:bus|danfo|train|plane|jet cabin|back ?seat|passenger seat|behind the wheel|steering wheel|windscreen|dashboard|driv(?:es|ing))\b|\b(?:inside|in|into|back of) (?:the |a |an |his |her |their )?(?:moving |black |white |luxury )?(?:car|taxi|jet|limousine|suv)\b/;
const SET_BY_PLACE: { test: RegExp; set: string }[] = [
  { test: /\b(club|party|parties|lounge|bar|nightlife|dance ?floor|owambe|celebration|wedding|reception|birthday)\b/, set: 'mirrored columns and a backlit bar of glowing bottles, a canopy of warm practical bulbs, coloured beams cutting through light haze, a polished floor mirroring it all, lavish floral or gold décor' },
  { test: /\b(concert|stage|show|arena|festival|crowd|gig)\b/, set: 'a towering stage rig with LED walls and light towers, shafts of light through haze, sparks or confetti in the air, a sea of crowd silhouettes and phone lights stretching away' },
  { test: /\b(church|chapel|mosque|congregation|choir|cathedral)\b/, set: 'soaring stained glass throwing coloured shafts of light, rows of candles, carved wood and stone arches receding into depth, flowers on the altar' },
  { test: /\b(beach|ocean|sea|lagoon|shore|island|waterfront|pool)\b/, set: 'a vast sky with sculpted clouds lit gold, glittering water, tall palm silhouettes, a styled cabana with flowing white drapes or a gleaming vintage convertible' },
  { test: /\b(garden|park|field|farm|forest|meadow|flowers?|courtyard|compound|backyard|village|countryside)\b/, set: 'lush layered foliage and blooms framing the foreground, golden backlight through the leaves, lanterns or string lights, a styled centrepiece (a flower arch, a vintage car, a long dressed table)' },
  { test: /\b(street|market|city|road|junction|bus ?stop|okada|keke|traffic|downtown|alley|estate|neighbourhood|neighborhood)\b/, set: 'neon signs and lit shopfronts stacked into the distance, rain-wet tarmac mirroring every light, a classic car parked in frame, layers of street life and steam' },
  { test: INSIDE_VEHICLE, set: 'a luxury or classic interior with gleaming leather, chrome and paint, city lights streaking across the glass in reflections' },
  { test: /\b(office|studio|salon|barber|shop|restaurant|cafe|café|canteen|kitchen)\b/, set: 'a designed interior: statement light fixtures, rich textures (velvet, brass, marble, warm wood), curated props and plants, depth through doorways and glass' },
  { test: /\b(bedroom|living ?room|parlour|parlor|apartment|flat|home|house|room|hotel|suite|balcony|window|mansion|penthouse)\b/, set: 'a designer interior: floor-to-ceiling windows or a statement lamp, rich textures (linen, velvet, marble, wood), curated art and plants, a view or depth beyond' },
];
const DEFAULT_SET = 'a striking set with depth: foreground elements framing the people, a hero set piece in the midground, practical lights and rich textures receding into the background';

/** Places and moments luxury has no business in, whatever the look. */
const NO_LUXURY = /\b(?:grave\w*|cemetery|burial|funeral|mourn\w*|hospital|clinic|ward|maternity|slum|ghetto|prison|cell|mortuary|morgue|village|compound|poor|poverty|broke|bus ?(?:park|stop)|okada|keke|danfo|market|orphan\w*|accident)\b/;

/**
 * The set for the place; `short`: the compact form for a crowded prompt. The place is filmed as it is: what makes
 * it look expensive is the frame, the depth and the light. Only the glossy look builds a rich set, and never where
 * the story is poor, sick or grieving. (Every scene used to get one: flower arches and vintage cars in a village
 * graveyard, marble and floor-to-ceiling windows in a family parlour. It looked like an advert, not a life.)
 */
export function productionDesign(input: Pick<PromptInput, 'scene' | 'place' | 'venue' | 'look'>, short = false): string {
  const text = `${input.venue ?? ''} ${input.place ?? ''} ${input.scene}`.toLowerCase();
  if (input.look !== 'glossy' || NO_LUXURY.test(text)) {
    return short
      ? 'The set: the real place as people use it, worn surfaces and everyday things where they belong; something close in the foreground, life far behind.'
      : 'The set: the real place as people use it, worn surfaces, everyday things where they belong, nothing dressed for a photo; a close foreground element, the people, and life going on far behind them.';
  }
  const set = SET_BY_PLACE.find((item) => item.test.test(text))?.set ?? DEFAULT_SET;
  return short
    ? `A rich but real place: ${set.split(', ').slice(0, 2).join(', ')}; used by real people, never a showroom.`
    : `A rich but real, physically built place: ${set}; it is lived in (glasses left on tables, scuffed floors, people passing), never a showroom.`;
}

/**
 * The moving shot's look in one line (realism + production value together, so neither is trimmed away
 * when the prompt is long): real people and real skin, polished by a top crew and a styling team.
 */
export const REAL_POLISH =
  'Live-action footage by a top crew: cinema primes, sharp eyes, light from real sources with natural falloff, true colour with real blacks; people look like themselves on a good day: well dressed, ' +
  'skin with pores, marks and shine, flyaway hairs, creased fabric, never airbrushed; a real, used location with depth.';

/**
 * What makes a shot look expensive, in one line that is never trimmed. Measured on 22 real shots: the longer
 * lines (REAL_POLISH, PRODUCTION_VALUE, GLOSSY, the set) were ALL cut from 12 of them with the glossy look and
 * from 9 with the natural one, so those shots were filmed with nothing asking for a premium picture.
 */
export const expensiveLine = (input: Pick<PromptInput, 'look'>): string =>
  input.look === 'glossy'
    ? 'Real camera footage of a big-budget shoot: bold composed frame, deep layers, real light with natural falloff, true colour; rich clothes as worn, nothing shining or posed.'
    : 'Real camera footage from a big-budget shoot: bold composed frame, deep layers, real light shaping the people, true colour, clothes well chosen and worn; nothing glowing or posed.';

/** Subtle head and body turns are where generated footage breaks: keep the anatomy solid through them. */
export const STABILITY =
  'When the head or body turns, the face stays the same person from every angle: stable jaw, ears, hairline, teeth and eyes, no smearing, no warping, no flicker; ' +
  'turns are unhurried and anatomically natural, hands stay five-fingered and solid.';

/** Live action only: everything that would make it look drawn, rendered or retouched. */
const NEGATIVE_NOT_REAL =
  'cgi, 3d render, video game, cartoon, anime, illustration, painting, plastic skin, waxy skin, airbrushed, over-smoothed, beauty filter, porcelain skin, perfect symmetrical face, glamour retouch, beauty commercial, fashion advert, uncanny, ';
/** Every look: the failure modes of generated video. */
const NEGATIVE_ARTIFACTS =
  'distorted face, asymmetrical eyes, extra fingers, fused fingers, deformed hands, extra limbs, morphing, warping, melting, face smearing during head turn, warped profile, ' +
  'flickering teeth, blurry mouth, mouth artifacts, rubbery lips, flicker, jitter, identity drift, face swap artifacts, text, subtitles, watermark, logo, ' +
  'oversaturated, overexposed, heavy bloom, glowing light, lens flare overload, excessive haze, neon overload, teal-orange grade, HDR look, blurry, low quality, ' +
  'low resolution, soft focus, out of focus, muddy image, washed out, flat lighting, dull lifeless colour, amateur footage, webcam look, compression artifacts, ' +
  'static background, frozen background, still crowd, mannequin, stiff fabric, painted-on clothes, plastic clothing, ai-generated look, epic cinematic look, ';
/** Natural camera energy only: bold / wild energy asks for exactly these moves. */
const NEGATIVE_TAME_CAMERA = 'whip pan, crash zoom, dutch angle, spinning camera, ';
const NEGATIVE_MOTION =
  'slow-motion when not asked, floaty movement, sliding feet, gliding, weightless movement, drifting in place, robotic movement, puppet-like motion, stiff mannequin body, ' +
  'rubbery limbs, unnatural joint bending, limbs bending the wrong way, jerky motion, sudden speed changes, walking backwards, frozen bystanders, hands passing through objects';

export const NEGATIVE = NEGATIVE_NOT_REAL + NEGATIVE_ARTIFACTS + NEGATIVE_TAME_CAMERA + NEGATIVE_MOTION;

/**
 * The look of the whole video, chosen when a project starts: real people (live action, the
 * realism rules above) or an animated style, where the cast stay recognisable as characters.
 */
export const VISUAL_STYLES = {
  human: { label: 'Real people (live action)', look: '' },
  'animated-3d': {
    label: '3D animated film',
    look:
      'Stylised 3D animated feature-film look: appealing characters with slightly exaggerated, expressive proportions, smooth sculpted forms, soft global illumination and warm rim light, rich saturated colour, detailed stylised sets. ' +
      'Breathtaking, alive environments that grab the eye in the first second: deep layered depth with atmospheric perspective, volumetric light shafts through the set, sky and weather with drama (towering clouds lit gold, a huge moon, a storm breaking), particles drifting in the light (dust, embers, petals, snow), everything in the background moving gently.',
  },
  anime: {
    label: 'Anime',
    look:
      'Hand-drawn anime look: clean confident line art, cel shading with soft gradients, expressive eyes, dynamic composition, the polish of a high-end anime feature film. ' +
      'Breathtaking hand-painted backgrounds that grab the eye: vast luminous skies with towering cumulus clouds rim-lit by the sun, golden-hour or deep star-filled night skies, crepuscular light rays, lens-glow and sparkles, cherry petals or leaves swirling on the wind, glittering city lights, deep layered parallax; the background is always alive (clouds drifting, petals falling, light flickering). ' +
      'On the big musical moments: impact frames with radial speed lines and a burst of light.',
  },
  cartoon: {
    label: '2D cartoon',
    look:
      'Classic 2D cartoon look: bold clean outlines, flat bright colours with simple two-tone shading, rounded appealing character designs with big readable expressions, lively squash-and-stretch acting and snappy timing, the polish of a top animated series. ' +
      'Bright, joyful painted backgrounds that pop: big simple shapes, candy-coloured skies with puffy clouds, sun rays and sparkles, playful props, everything bouncing gently to the beat; on the big moments: smear frames, motion lines and a burst of colour.',
  },
  comic: {
    label: 'Comic book',
    look:
      'Comic-book look: bold ink outlines, halftone shading, flat punchy blocks of colour, dramatic graphic framing, kinetic and stylised. ' +
      'Explosive graphic backgrounds: sunburst rays, Ben-Day dot skies, dramatic perspective cityscapes, speed lines and action bursts on the big moments, colour that pops off the page.',
  },
  clay: {
    label: 'Clay animation',
    look:
      'Stop-motion clay animation look: handmade plasticine characters and miniature sets with visible fingerprints and texture, miniature lighting, charming tactile imperfection. ' +
      'Enchanting miniature worlds: handcrafted skies of cotton-wool clouds and paper stars, tiny practical lights glowing in the set, rich layered depth, little moving details everywhere (a turning windmill, a flickering lamp, drifting paper snow).',
  },
} as const;
export type VisualStyle = keyof typeof VISUAL_STYLES;
export const VISUAL_STYLE_IDS = Object.keys(VISUAL_STYLES) as [VisualStyle, ...VisualStyle[]];
const animated = (visual: VisualStyle | undefined): boolean => Boolean(visual && visual !== 'human');

/**
 * Lip-synced shots: what kills the performance. A frozen face or a mouth that
 * never opens gives the lip-sync model no "singer" to learn from (it copies the
 * speaker's style from the source video), so the result looks dubbed. Shouted,
 * exaggerated shapes are still out: the model has to redraw them.
 */
export const NEGATIVE_LIP_SYNC =
  'back to camera, facing away from the camera, rear view, turned away, head turned away, side profile, looking down, face hidden, frozen face, expressionless face, botox face, static mouth, clenched jaw, exaggerated mouth shapes, shouting, mouth covered, ';

/** Scene text that asks for the subject to face away (then turning away is allowed). */
/** Pure: the script itself turns the person away (a walk off, a back shot, a silhouette). */
export const scriptTurnsAway = (scene: string | undefined): boolean => Boolean(scene && FACES_AWAY.test(scene));
const FACES_AWAY = /\b(back to (?:the )?camera|from behind|walks? away|walking away|turns? (?:his|her|their)? ?back|turns? away|over (?:his|her|their) shoulder|rear view|facing away|(?:he|she|they) leaves?|exits? the|walks? (?:out|off)|towards? the (?:door|window|horizon)|silhouette)\b/i;

/**
 * Blocking + continuity for every shot with a person in it. Video models drift: a character turns
 * to face a door, walks off, or someone appears from nowhere. Unless the scene asks for it, the
 * subject faces the camera or the action, and the set stays as described.
 */
export const BLOCKING =
  'Blocking and continuity: the people move and face exactly as the scene describes, turned toward the camera or toward the action they are playing; ' +
  'nobody turns their back to the camera, faces a wall or door, walks away or leaves frame unless the scene says so. ' +
  'Doors, props, furniture and vehicles stay where the scene puts them; nobody appears or vanishes; wardrobe, hair and anything held stay the same for the whole shot.';

/**
 * Which way the people face, said outright (the video keeps the first frame's orientation, and the
 * first-frame model takes no negative prompt): front or three-quarter, faces visible, walking toward
 * or across the camera. Nothing when the scene itself asks for a back (FACES_AWAY).
 */
export function facingLine(scene: string | undefined, still = false): string {
  if (scene && FACES_AWAY.test(scene)) return '';
  return still
    ? 'Everyone in the frame is seen from the front or a three-quarter view with the face visible, turned toward the camera or toward what they are doing; nobody is seen from behind.'
    : 'The people face the camera or what they are doing, faces visible; walking, they come toward the camera or cross the frame, never away from it.';
}

/**
 * How real people move (generated people glide, float, slide and move in slow, perfectly smooth arcs:
 * the first thing a viewer reads as "AI"). Real-time speed, weight, contact and follow-through.
 */
export const MOVEMENT =
  'Movement at real-time speed, as a camera records a real person: feet planted and pushing off with each step, weight shifting, arms and hands following through, ' +
  'real momentum and real contact with what they touch; never gliding, floating, sliding, slow motion or robotic moves.';

/**
 * The line that decides whether a viewer thinks "real" or "AI": how people move, gesture and react, and
 * what goes on behind them. Never trimmed: measured on real projects, the 2,400-character cap used to cut
 * LIFE, STABILITY and the background from nearly every shot, so the video model never read them. One
 * compact line, essential (keep 0), for story and singing shots, natural or Glossy.
 */
export function realLife(input: Pick<PromptInput, 'scene' | 'place' | 'lipSync' | 'shot' | 'featuresSubject'>): string {
  // Asked for on purpose: the footage is still shot with real weight, only its pace is the scene's.
  const slow = input.shot === 'slow-motion' || /\bslow[- ]?motion\b/i.test(input.scene);
  const events = lifeEvents(input).split(', ').slice(0, input.lipSync ? 2 : 3).join(', ');
  const behind = `Behind them life goes on in its own time: ${events}; nobody frozen, repeated or staring into the lens.`;
  if (!input.featuresSubject || NO_PEOPLE.test(input.scene)) return `Real life caught by a camera${slow ? '' : ' at real-time speed'}: ${events}; everything has weight and moves in its own rhythm, nothing frozen, looping or gliding.`;
  if (input.lipSync) {
    return (
      'A real person caught on camera: breath lifts the chest, weight shifts, shoulders and hands answer the words with small, uneven, unplanned gestures, they blink and glance; ' +
      `never posed, gliding, looping or robotic. ${behind}`
    );
  }
  return (
    `A real person caught on camera${slow ? '' : ', at real-time speed'}: feet planted, weight shifting, arms following through, real contact with what they touch; they breathe, blink, hesitate and react with small, uneven, unplanned gestures, ` +
    `the feeling in the eyes, brows and mouth; solid five-fingered hands; never posed, gliding, floating, ${slow ? '' : 'slow motion '}or robotic. ${behind}`
  );
}

/** BLOCKING for a singing shot, whose lip-sync guidance already keeps the face to the camera. */
export const BLOCKING_SINGING = 'Continuity: nobody, in front or behind, appears, vanishes or changes; set, props, wardrobe, hair and anything held stay exactly the same.';

/** Extra negatives for a shot with a person in it whose scene doesn't ask them to face away. */
export function facingNegative(scene: string | undefined): string {
  return scene && FACES_AWAY.test(scene) ? '' : 'back to camera, facing away from the camera, seen from behind, back of the head, turning around, walking away, leaving frame, rear view, extra people appearing, ';
}

/**
 * What to keep out. Animated looks drop the "not drawn / not rendered" list; bold and wild camera
 * energy drop the bans on the very moves they ask for (whip pans, crash zooms, dutch angles).
 */
/**
 * Earrings, piercings and tattoos only where someone asked for them: video models add hoops and sleeve
 * tattoos to artists by default (a "music video" cliché), which the artist then has to explain.
 */
const ADORNMENT = /\b(ear-?rings?|hoops?|studs?|piercings?|pierced|nose ?rings?|septum|tattoo(?:s|ed)?|inked|body ink|face paint)\b/i;
/** Nobody asked for earrings / piercings / tattoos in the script, wardrobe or cast description. */
export const adornmentAsked = (...texts: (string | undefined | null)[]): boolean => ADORNMENT.test(texts.filter(Boolean).join(' '));
/**
 * Heritage and skin tone held exactly: image models read "light-skinned Nigerian" or "fair African woman" as
 * a white European. Wherever the script, the cast or the place says an African / Nigerian / Black person is
 * light-skinned (or just African), the prompt spells the complexion out and rules the European look out.
 */
const AFRICAN = '(?:african|nigerian|ghanaian|kenyan|igbo|yoruba|hausa|west\\s+african|east\\s+african|black|cameroonian|congolese|south\\s+african|ethiopian|ivorian|senegalese)';
const LIGHT = '(?:light|fair|light-skinned|fair-skinned|lighter|yellow|high-yellow|caramel|honey|golden)';
const LIGHT_AFRICAN = new RegExp(`\\b${LIGHT}(?:[-\\s](?:skinned|skin|complexioned|toned))?\\b[^.;]{0,30}\\b${AFRICAN}\\b|\\b${AFRICAN}\\b[^.;]{0,40}\\b${LIGHT}[-\\s]?(?:skinned|skin|complexion|toned)\\b`, 'i');
const ANY_AFRICAN = new RegExp(`\\b${AFRICAN}\\s+(?:woman|women|man|men|girl|boy|lady|mother|father|nurse|baby|person|people|family|couple|crowd|artist|singer)\\b`, 'i');

/** The complexion line for a prompt (empty when nothing names an African person). */
export function skinToneLine(...texts: (string | undefined | null)[]): string {
  const text = texts.filter(Boolean).join(' ');
  if (LIGHT_AFRICAN.test(text)) {
    return 'Skin tone exactly as written: a light-skinned (fair) African, e.g. Nigerian, is a Black West African person with warm light-brown, caramel or golden-brown skin and African facial features and hair; never a white or European person, never pale pink or porcelain skin.';
  }
  if (ANY_AFRICAN.test(text)) return 'Every African person named here is a Black African with brown skin and African features and hair, exactly as written; never white or European.';
  return '';
}
/**
 * The heritage line for a shot. A cast given as reference photos keep the skin and features of their photos:
 * their written traits ("light skin", "black low cut") never turn into a generic complexion description,
 * which pulls the model away from the real face. Only the scene's own words (extras, people with no
 * photos) and the place can call for the line then.
 */
export function heritageLine(input: { scene?: string | undefined; identity?: string | undefined; place?: string | undefined; castPhotos?: boolean | undefined }): string {
  const line = skinToneLine(input.scene, input.castPhotos ? undefined : input.identity, input.place);
  return line && input.castPhotos ? `${line} The people in the reference photos keep exactly the skin tone, complexion and features of their photos.` : line;
}
const NEGATIVE_EUROPEAN = 'white woman, white man, caucasian, european features, pale pink skin, porcelain skin, light blonde hair, ';

/** First frame line: no invented earrings or tattoos (reference photos that show them still count). */
export const NO_ADORNMENT = 'No earrings, piercings or tattoos on anyone unless the reference photos, the wardrobe or the scene show them: bare ears and clean, un-inked skin.';
const NEGATIVE_ADORNMENT = 'earrings, hoop earrings, ear piercings, nose ring, facial piercings, tattoos, sleeve tattoo, neck tattoo, face tattoo, ';

export function negativePrompt(
  lipSync: boolean,
  options: {
    /** Wardrobe + cast description: when they (or the scene) mention earrings or tattoos, those stay allowed. */
    asked?: string | undefined;
    energy?: CameraEnergy | undefined;
    visual?: VisualStyle | undefined;
    /** A person is in the shot: guard their blocking (see BLOCKING). */ subject?: boolean | undefined;
    /** The cast are given as reference photos: their written traits never add the complexion negatives (see heritageLine). */
    castPhotos?: boolean | undefined;
    scene?: string | undefined;
    /** The glossy look asks for gels and neon: that leaves the "avoid" list. */
    look?: 'natural' | 'glossy' | undefined;
  } = {},
): string {
  // (Only neon: glow, haze and bloom are what make a glamorous shot read as generated, so they stay banned.)
  const artifacts = options.look === 'glossy' ? NEGATIVE_ARTIFACTS.replace('neon overload, ', '') : NEGATIVE_ARTIFACTS;
  // Painted light (glows, haze, sparkle, saturated colour) is the point of an animated look: only live action avoids it.
  const drawn = animated(options.visual) ? artifacts.replace(/glowing light, |excessive haze, |heavy bloom, |neon overload, |oversaturated, |lens flare overload, |epic cinematic look, /g, '') : artifacts;
  const base = (animated(options.visual) ? '' : NEGATIVE_NOT_REAL) + drawn + (options.energy && options.energy !== 'natural' ? '' : NEGATIVE_TAME_CAMERA) + NEGATIVE_MOTION;
  // Lip-synced shots already ban every turned-away view; other shots with people get it unless the scene asks.
  const facing = !lipSync && options.subject ? facingNegative(options.scene) : '';
  // A guitar with three strings is what every viewer who plays sees first: the usual instrument failures out.
  // Named African people are never drawn as Europeans (see skinToneLine).
  const european = skinToneLine(options.scene, options.castPhotos ? undefined : options.asked) ? NEGATIVE_EUROPEAN : '';
  // Earrings, piercings and tattoos only where asked for (live action with a person in it).
  const adornment = (options.subject || lipSync) && !animated(options.visual) && !adornmentAsked(options.scene, options.asked) ? NEGATIVE_ADORNMENT : '';
  return (lipSync ? NEGATIVE_LIP_SYNC : '') + facing + adornment + european + instrumentNegative(options.scene) + base;
}

/**
 * How a singer delivers a line. Each one names what the face actually does
 * (brows, forehead and eye creases, cheeks), because "emotional" alone gives
 * a still face with a mood. KEEP IN SYNC with fe/src/utils/musicVideoApi.ts.
 */
export const PERFORMANCE_EMOTIONS = {
  joyful: 'a real smile reaching the eyes, cheeks lifted, crow’s-feet creases at the eyes, brows lifting on the high notes',
  confident: 'steady gaze into the lens, a slight knowing smile, chin up, one brow lifting on the punchlines',
  playful: 'quick grins, raised brows, eyes flicking to the lens, cheeks bunching on the smiles',
  tender: 'soft eyes, a gentle half-smile, brows slightly raised and relaxed, slow blinks',
  longing: 'brows drawn up in the middle, faint forehead lines, eyes glistening, gaze drifting off and back',
  heartbroken: 'brows pinched and raised, forehead creased, eyes wet and squeezing shut on the long notes, chin trembling slightly',
  defiant: 'brows lowered, jaw set between lines, nostrils flaring on the breaths, a hard direct stare',
  intense: 'furrowed brow with deep forehead lines, eyes squeezing on the high notes, neck tendons and veins showing on the big lines',
  calm: 'relaxed face, unhurried blinks, the faintest smile, brows soft',
} as const;
export type PerformanceEmotion = keyof typeof PERFORMANCE_EMOTIONS;
export const PERFORMANCE_EMOTION_IDS = Object.keys(PERFORMANCE_EMOTIONS) as [PerformanceEmotion, ...PerformanceEmotion[]];

/** 1 subtle · 2 natural · 3 full out. */
const INTENSITY_LINE: Record<1 | 2 | 3, string> = {
  1: 'Understated delivery: small movements, the feeling held back.',
  2: 'Natural delivery, the way a singer actually performs a take: the face works with every phrase.',
  3: 'Full-out delivery: big notes pull the whole face, the head tips back on the high lines, the body leans in.',
};

/**
 * Old scene text asked for "clear / exaggerated mouth movement"; that phrase is
 * dropped (the lip-sync pass draws the words). Singing itself stays: the base
 * video should look like someone singing so the face moves like a singer's.
 */
export function calmPerformance(text: string): string {
  return text.replace(/,?\s*(?:with\s+)?(?:clear|big|exaggerated|wide|open|visible)\s+(?:jaw\s+and\s+)?(?:mouth|lip)\s+(?:movements?|shapes?)/gi, '');
}

export interface PromptInput {
  /** The scene in plain words (director-expanded when available). */
  scene: string;
  shot: Shot;
  /** Overall look / mood the creator gave the whole video. */
  style?: string | undefined;
  /** Written description of the creator, from their photos. */
  identity?: string | undefined;
  featuresSubject: boolean;
  aspect: Aspect;
  /** Music videos: the song under this shot, so movement and camera ride the beat. */
  rhythm?: { bpm: number | null; section: string; energy: number; hits?: number[] | undefined; bars?: number[] | undefined; feel?: ShotFeel | undefined } | undefined;
  /** Music videos: cast background + shoot location ("Lagos, Nigeria; a natural mix of Black and white people"). */
  place?: string | undefined;
  /** Creative mode: sharp, bold camera work. */
  creative?: boolean | undefined;
  /** How hard the camera works (CAMERA_ENERGY); default natural. */
  energy?: CameraEnergy | undefined;
  /** The video's opening shot: built to stop the scroll (HOOK). */
  hook?: boolean | undefined;
  /** The video's look: real people (default) or an animated style (VISUAL_STYLES). */
  visual?: VisualStyle | undefined;
  /** Music video: real-world music-video performance standard. */
  musicVideo?: boolean | undefined;
  /** Lip-synced shot: the subject sings these words to the song. */
  lipSync?: boolean | undefined;
  /** The words sung under this shot (lip-synced shots). */
  lyric?: string | undefined;
  /** Lip-synced shots: how the line is delivered. */
  performance?: { emotion?: PerformanceEmotion | null | undefined; intensity?: number | null | undefined; articulation?: number | undefined } | undefined;
  /**
   * Reference-conditioned animation: how the prompt names the start frame and each
   * character's identity reference (e.g. "@Image1 is the first frame. @Element1 is Ada…").
   * With references the face comes from them, so the prompt only directs light, place and camera.
   */
  references?: string | undefined;
  /** Corrections learned from earlier flagged shots of this video (studio/lessons.ts), at most 3. */
  lessons?: string[] | undefined;
  /** Production look: natural premium (default) or glossy glam. */
  look?: 'natural' | 'glossy' | undefined;
  /**
   * Music videos: the camera moves of the shots either side of this one, so the motion carries
   * through each cut instead of stopping and restarting (a cut that flows with the music).
   */
  flow?: { before: string | null; after: string | null } | undefined;
  /** Music videos: the venue (and time of day); every scene shot there shows the same set. */
  venue?: string | undefined;
  /** The venue is one of the project's own (Venues & props): its description is the set, so no generic one is added. */
  venueFixed?: boolean | undefined;
  /** Music videos: the cast's wardrobe in this scene, word for word. */
  wardrobe?: string | undefined;
  /** Story shots: how this person's own face shows feeling, studied from their real recordings. */
  expression?: string | undefined;
  /** First frame, made again: what was wrong in the last attempt, said as what to show instead. */
  corrections?: string | undefined;
  /** Lip-synced shots: how this singer really sings, studied from their own videos. */
  singing?: string | undefined;
  /** Music videos: how the cast really move at this moment of the song (their own vibe recordings). */
  movement?: string | undefined;
  /** Keyframe: what each reference image is (location photo, identity photos, expression stills), in order. */
  referenceGuide?: string | undefined;
  /** The cast in the shot are given as reference photos: those photos, not written traits, set skin and features. */
  castPhotos?: boolean | undefined;
}

/** The venue held from scene to scene: the same place must look like the same place. */
const venueLine = (venue: string | undefined, max = 160): string =>
  venue
    ? `Venue: ${clampText(venue, max).replace(/\.$/, '')}, the same real place in every scene shot here: same layout, furniture, props, colours and direction of light.`
    : '';

/** The costume held from scene to scene: never left for the model to invent. */
const wardrobeLine = (wardrobe: string | undefined): string =>
  wardrobe
    ? `Wardrobe, exactly as written: ${clampText(wardrobe, 360).replace(/\.$/, '')}. The same garments, colours, accessories, hair and make-up throughout; nothing added, removed or swapped; never the clothes seen in the reference photos.`
    : '';

/** The singer's own way of singing, so the face moves like theirs (not a generic singer). */
const singingLine = (singing: string | undefined, max = 380): string => (singing ? `How they really sing, studied from their own videos (match it): ${clampText(singing, max)}` : '');

/**
 * Shots the audio-driven performance engine films well (the singer's face and upper body large and
 * steady). Wide, tracking and kinetic moves stay with the filmed + lip-synced path.
 */
export const PERFORMANCE_SHOTS: ReadonlySet<Shot> = new Set(['performance', 'close-up', 'medium', 'low-angle', 'handheld', 'dutch-angle', 'slow-motion']);

/**
 * The prompt for an audio-driven performance engine (OmniHuman, Kling avatar): the image is the
 * singer, the audio is their isolated vocal; the prompt directs the delivery, the body and the camera.
 */
export function performancePrompt(input: PromptInput): string {
  const soft = softDelivery(input);
  const intensity = Math.min(3, Math.max(1, input.performance?.intensity ?? 2));
  const delivery = soft ? 'softly, almost under their breath, with small natural mouth movements' : intensity >= 3 ? 'with full power and conviction, belting the strong notes' : 'naturally and with feeling';
  const emotion = input.performance?.emotion ? PERFORMANCE_EMOTIONS[input.performance.emotion] : '';
  const drawn = animated(input.visual);
  return clampText(
    [
      `The person in the image sings this song to the camera ${delivery}${input.lyric ? `: "${clampText(input.lyric, 160)}"` : ''}.`,
      emotion ? `Expression: ${emotion}.` : '',
      'A real singer: a breath before each phrase, jaw and lips shaped by every vowel and consonant (lips fully close on m, b and p), brows, eyes and cheeks moving on the stressed words, natural head movement and a small sway of the shoulders with the rhythm, hands gesturing as singers do.',
      'The same person, face, hair, outfit, place and light as in the image throughout; the camera holds steady with a slow, subtle push-in; nobody else sings or talks.',
      drawn
        ? `Keep the image's animated style (${VISUAL_STYLES[input.visual!].label}) in every frame.`
        : 'Real live-action footage of a real person, indistinguishable from a camera recording: real skin with pores and small imperfections, moist eyes with real catchlights, natural blinks and micro-expressions, teeth and tongue stable, no beautifying, no smoothing, no morphing, natural hands.',
      input.rhythm?.bpm ? `The song is at ${Math.round(input.rhythm.bpm)} BPM: the body moves in time with it.` : '',
      instrumentLine(input.scene, true),
      feelLine({ ...input, lipSync: true }),
      // Last: the one part cut short when the prompt is long.
      singingLine(input.singing),
    ]
      .filter(Boolean)
      .join(' '),
    1200,
  );
}

/**
 * The glossy glam look a project can choose (the golden-era hip-hop / R&B video: luxury, gloss and
 * swagger), described as production craft, never as anyone's name. Real people and real places
 * still: the gloss is in the lighting, styling and art direction, not in the skin.
 */
export const GLOSSY =
  'Realism first, glamour second: real footage of real people who happen to be somewhere expensive. One or two luxurious things in the frame at most (the car, the watch, the marble), in the light that is really there, with fingerprints, dust and wear; ' +
  'rich fabric and cut, but worn, creased and moving; people sweat, squint, fidget and react like people, skin keeps its pores; no posing, nothing gleaming for its own sake, no advert look.';

/** The glossy first frame: said outright and never trimmed, because the video is filmed from this picture. */
export const GLOSSY_STILL =
  'However glamorous, this is an unretouched photograph taken on location: matte natural skin with pores, fine lines and a little sweat, real fabric creases, real reflections; never waxy, poreless, glowing, rendered or like an advertisement.';

/**
 * With the glossy look, the glamour must never cost the lead their face: models "glamourise" by
 * lightening skin, slimming and reshaping features. Never trimmed when the subject is in the shot.
 */
export const GLAM_IDENTITY =
  'The glamour is styling, never a new face: the lead is exactly the person in the references, with the same skin tone (never lightened, evened or filtered), face shape, features, hairline and body; ' +
  'never slimmed, de-aged or retouched, the same from the first frame to the last, and always the clear centre of the frame.';

export const GLAM_WITH_REFERENCES = 'Glamour is styling and light only: skin never lightened or retouched.';

/** The learned corrections, as one line (low priority: trimmed first when the prompt is long). */
const lessonsLine = (lessons: string[] | undefined): string => (lessons?.length ? `Learned from earlier shots of this video, do not repeat: ${lessons.map((lesson) => lesson.replace(/\.$/, '')).join('; ')}.` : '');

/**
 * Real music-video performance, the way it looks on a real set: the artist
 * owns the moment with small, confident movement, the body rides the groove,
 * light comes from real sources. Nothing theatrical, nothing that reads as AI.
 */
export const SHORT_FILM =
  'Shot like a real, well-made music video on location: the artist performs naturally and with conviction, small confident gestures riding the groove; ' +
  'light comes from real sources in the scene (windows, street lamps, practicals, sun).';

/** Creative mode: still real-world camera work, just more deliberate and musical. */
export const CREATIVE_CAMERA =
  'Camera with intent but no gimmicks: a slow push-in or a gentle drift that lands on the downbeat, an operator reframing by hand, ' +
  'a smooth tracking move that follows the artist; every move motivated by the music and the action, never flashy.';

/** What makes footage feel alive and shot, not generated: the body (the place has its own line, backgroundLife). */
export const LIFE =
  'Natural cloth physics: creases and folds that move and settle with every step and gesture, hair moving with motion and air. ' +
  'The subject breathes, blinks and shifts weight naturally, with small unplanned micro-expressions; real weight and momentum in every movement.';

/** Real faces: the emotion of the moment read in the eyes, brows and mouth (moving shots). */
export const FACES_ALIVE =
  'Faces are alive: real human beings feeling this moment of the song, the emotion readable in the eyes, brows and mouth, with blinking, breath and small involuntary expressions; ' +
  'never a blank, glassy, posed, doll-like or cartoon face, never smoothed or plastic.';

/** The first frame: a real person caught feeling something, not posing. */
const FACE_STILL =
  'Real emotion on every face, the feeling this moment of the song carries (eyes, brows and mouth tell it), caught mid-moment like a candid photograph of a real person, not a posed portrait or a mannequin.';

/**
 * Life around the people, picked for the place, so every second of the shot has something real
 * happening in it (the frame never sits still and the eye always has somewhere to go).
 */
const LIFE_BY_PLACE: { test: RegExp; events: string }[] = [
  { test: /\b(cemetery|graveyard|grave|tomb|burial|funeral)\b/, events: 'dry grass and weeds bending in the wind, dust lifting off the earth, birds crossing the sky, long shadows shifting' },
  { test: /\b(hospital|delivery room|maternity|ward|clinic|labou?r room)\b/, events: 'a nurse working at the bedside, someone passing the doorway, a curtain stirring, a drip swinging slightly' },
  { test: /\b(club|party|parties|lounge|bar|nightlife|dance ?floor|owambe|celebration|wedding|reception|birthday)\b/, events: 'friends talking and laughing, people dancing, a couple hugging, another couple kissing in a corner, glasses raised in a toast, lights sweeping over the crowd' },
  { test: /\b(concert|stage|show|arena|festival|crowd|gig)\b/, events: 'the crowd jumping and singing along, hands in the air, phone lights waving, friends on shoulders, stage light sweeping over them' },
  { test: /\b(church|chapel|mosque|congregation|choir|cathedral)\b/, events: 'the congregation swaying and clapping, candles flickering, someone in the pews lifting their hands, an usher walking down the aisle' },
  { test: /\b(beach|ocean|sea|lagoon|shore|island|waterfront|pool)\b/, events: 'waves rolling in and breaking, palm fronds swaying in the wind, people strolling and laughing at the water’s edge, a couple walking arm in arm' },
  { test: /\b(garden|park|field|farm|forest|meadow|flowers?|courtyard|compound|backyard|village|countryside)\b/, events: 'flowers, grass and leaves moving in the breeze, birds crossing the sky, people in the distance chatting or embracing, dappled light shifting through branches' },
  { test: /\b(street|market|city|road|junction|bus ?stop|okada|keke|traffic|downtown|alley|estate|neighbourhood|neighborhood)\b/, events: 'passers-by walking and talking, a vendor calling out, children running past, cars and motorbikes crossing, the wind moving clothes, awnings and signs' },
  { test: INSIDE_VEHICLE, events: 'the world streaming past the windows, light and shadow sliding across faces, the driver’s hands making small corrections' },
  { test: /\b(car|taxi|jet|limousine|suv|convertible|motorcycle|superbike)\b/, events: 'reflections sliding along the paint as people pass, someone closing a door and walking off, leaves or dust moving on the ground' },
  { test: /\b(office|studio|salon|barber|shop|restaurant|cafe|café|canteen|kitchen)\b/, events: 'people working and talking in the background, someone laughing, a door opening, steam or smoke drifting, light changing as people pass the window' },
  { test: /\b(bedroom|living ?room|parlour|parlor|apartment|flat|home|house|room|hotel|suite|balcony|window)\b/, events: 'sheer curtains moving softly in a draught, a ceiling fan turning, steam rising from a cup, a phone or TV glowing, someone passing through a doorway behind' },
];
const DEFAULT_LIFE = 'people in the background talking, laughing and moving about their business, leaves or fabric stirring in the air, light shifting';

/** A scene written for someone alone: the place still moves, but nobody is added to it. */
const NO_PEOPLE = /\bno (?:people|person|one in (?:shot|frame))\b/i;
const ALONE = /\b(no (?:people|person)|alone|lonely|empty|deserted|abandoned|solitary|no ?one else|nobody else|by (?:him|her|them)self|on (?:his|her|their) own|private moment)\b/i;
const QUIET_LIFE = 'cloth, hair and dust stirring in the air, light shifting across the place, small things moving in the draught';

const lifeEvents = (input: Pick<PromptInput, 'scene' | 'place'>): string => {
  if (ALONE.test(input.scene)) return QUIET_LIFE;
  // The scene's own words say where it is; the video's general place only when they don't.
  const own = LIFE_BY_PLACE.find((item) => item.test.test(input.scene.toLowerCase()))?.events;
  if (own) return own;
  const text = `${input.place ?? ''} ${input.scene}`.toLowerCase();
  return LIFE_BY_PLACE.find((item) => item.test.test(text))?.events ?? DEFAULT_LIFE;
};

/** The moving shot: real life going on around the people, never frozen extras. */
export function backgroundLife(input: Pick<PromptInput, 'scene' | 'place' | 'lipSync'>): string {
  // A singing shot is about the face: the same life, said briefly, kept clear of the face.
  if (input.lipSync) return `Behind them life goes on: ${lifeEvents(input).split(', ').slice(0, 3).join(', ')}; nothing crosses the singer’s face.`;
  return (
    `The world around them is alive, real life caught in passing: ${lifeEvents(input)}. ` +
    'Background people are real individuals busy with their own lives (never frozen extras, never staring into the lens); something real moves in every second, so the shot holds the eye.'
  );
}

/** The first frame: the same life, caught mid-moment. */
export function backgroundStill(input: Pick<PromptInput, 'scene' | 'place'>): string {
  return `The place is lived in, life caught mid-moment around them: ${lifeEvents(input)}; real people with real expressions, softly out of focus behind the subject.`;
}

/**
 * Lip-synced shots: the footage the lip-sync pass needs.
 *  - A face large enough to carry mouth detail (a mouth a few pixels wide can't show a p, b or m).
 *  - A singer's face, alive: the lip-sync model redraws the mouth but copies the
 *    performer's style (how wide they open, teeth, jaw) from this footage, and the
 *    rest of the face (brows, creases, cheeks) is never touched by it. A held-still
 *    mouth here = a small, dubbed-looking mouth after sync.
 *  - No shouted, exaggerated shapes: they have to be redrawn and smear.
 */
export const LIP_SYNC =
  'Real singing performance for lip sync: face large in frame (head and shoulders at least a third of the frame height), well lit, toward the camera (at most a three-quarter view), ' +
  'mouth unobstructed. The face is alive like a singer’s: brows lift and pinch with the phrasing, forehead and eye creases form and release, cheeks lift, the throat moves. ' +
  'The mouth opens only as much as the voice does: small on soft lines, wider only on belted, held notes, resting or closed between phrases, never gaping. ' +
  'Real articulation, exactly with the voice: lips press fully shut on m, b and p, top teeth touch the lower lip on f and v, lips round on o and oo.';

/**
 * Soft passages (humming, low choruses, "ooh"s, cool laid-back lines): a real
 * singer barely opens their mouth. Forcing big shapes here is what makes lip
 * sync look dubbed and AI.
 */
export const LIP_SYNC_SOFT =
  'Real singing performance shot for lip sync, sung softly and effortlessly: the face is large in frame, well lit, turned toward the camera, mouth fully visible and unobstructed. ' +
  'Cool, relaxed delivery: lips part only slightly, small natural mouth movement, closed-mouth humming on the "mm" sounds, the jaw stays loose and mostly still, no wide-open vowels. ' +
  'The feeling is in the eyes, a slow blink, a slight head sway and the breath; calm shoulders, nothing forced.';

/** Hums and vocal sounds ("mmm", "ooh", "ah", "la la", "yeah"): sung with the mouth almost closed. */
const HUM = /^(?:\s*[(\[]?\s*(?:m+h*|h+m+|hm+|o+h+|o{2,}|a+h+|la|na|da|eh+|ay+|yeah+|ye+|wo+|whoa+|uh+|mm+-?hm+)[\s,.!?~\-)\]]*)+$/i;

/**
 * Should this lip-synced shot be sung softly? Hummed / vowel-only lyrics, a
 * low-energy part of the song (quiet verse, low chorus, intro, outro), or a
 * scene directed at intensity 1.
 */
export function softDelivery(input: { lyric?: string | undefined; rhythm?: PromptInput['rhythm']; performance?: PromptInput['performance'] }): boolean {
  const lyric = input.lyric?.replace(/\s*\/\s*/g, ' ').trim() ?? '';
  if (lyric && HUM.test(lyric)) return true;
  if ((input.performance?.intensity ?? 2) <= 1) return true;
  // How charged the music feels (songFeel arousal: loudness, pulse, brightness, tempo) beats raw loudness:
  // a quiet but tense verse is not sung under the breath.
  const calm = input.rhythm ? (input.rhythm.feel ? input.rhythm.feel.arousal < 0.3 : input.rhythm.energy < 0.35) : false;
  if (calm && (input.performance?.intensity ?? 2) < 3) return true;
  return false;
}

const DANCE = /\b(danc\w*|choreograph\w*|twerk\w*|whine|whining|groov\w*|shak\w+ (?:her|his|their) (?:waist|hips)|amapiano|shaku|legwork|zanku|azonto|footwork|two-step)\b/i;
const AERIAL = /\b(aerial|drone|bird'?s[- ]eye|overhead|top[- ]down|helicopter)\b/i;
const PLAYER = /\b(guitar\w*|bass(?:ist| guitar)|piano|pianist|keys|keyboard\w*|drum\w*|percussion\w*|talking drum|conga\w*|djembe|sax\w*|trumpet\w*|horn\w*|violin\w*|cello|kora|flute|band|strum\w*|DJ|turntable\w*)\b/i;
/** Vibing: moving to the music without choreography (sways, bops, nods, bounces). */
const VIBE = /\b(vib\w*|sway\w*|bop\w*|nodd?\w*|bounc\w*|rock(?:s|ing) (?:to|with)|feel(?:s|ing)? the (?:music|beat|song)|two-stepp\w*|step(?:s|ping) side to side|snap\w* (?:her|his|their) fingers)\b/i;

/** What a shot's groove is, from its words: playing an instrument, dancing, or vibing (null = none of those). */
export function grooveKind(scene: string): 'dance' | 'instrument' | 'vibe' | null {
  if (PLAYER.test(scene)) return 'instrument';
  if (DANCE.test(scene)) return 'dance';
  if (VIBE.test(scene)) return 'vibe';
  return null;
}

/** The exact beat timeline under a shot, for the movement to hit (at most 12 beats listed). */
function beatTimeline(rhythm: NonNullable<PromptInput['rhythm']>): string {
  const hits = rhythm.hits ?? [];
  if (hits.length < 2) return '';
  const list = hits
    .slice(0, 12)
    .map((time) => time.toFixed(2))
    .join(' · ');
  const bars = (rhythm.bars ?? [])
    .slice(0, 6)
    .map((time) => time.toFixed(2))
    .join(', ');
  return `The song's beats fall at ${list} s into this shot${bars ? ` (bars start at ${bars} s: the biggest move lands there)` : ''}.`;
}

/** Singing while dancing or vibing: the body moves on the beat, the face stays readable for lip sync. */
export const LIP_SYNC_MOVING =
  'Singing while moving to the music: framed from the waist or knees up so the face stays large and sharp enough for every word to read on the lips; the singer faces the camera and sings the whole line ' +
  'while shoulders, hips, arms and steps move on the beat; the head stays upright and steady through the moves (no spins, no looking down, no hair or hands across the mouth), the camera following smoothly, never shaking.';

/**
 * Tempo feel: the song's BPM and energy turned into how people move, so a
 * slow song gets slow strums and sways and a fast one gets quick, tight hits.
 * Dancers move on the beat at the song's real tempo; instrument players
 * strum, strike or press in time with it (the classic AI tell is a guitarist
 * strumming double-time over a ballad).
 */
function rhythmLine(rhythm: PromptInput['rhythm'], scene = ''): string {
  if (!rhythm) return '';
  const energy = rhythm.energy >= 0.7 ? 'high energy' : rhythm.energy >= 0.4 ? 'medium energy' : 'low energy, intimate';
  const bpm = rhythm.bpm ?? null;
  const beat = bpm ? ` (a beat every ${(60 / bpm).toFixed(2)} s)` : '';
  const tempo = !bpm ? '' : bpm < 85 ? 'slow' : bpm < 112 ? 'mid-tempo' : 'up-tempo';
  const pace =
    rhythm.energy >= 0.7 ? 'driving body movement, still grounded and natural' : rhythm.energy >= 0.4 ? 'relaxed grooving movement' : 'slow, flowing movement and a still, gentle camera';
  const parts = [
    `Music: ${rhythm.section.toLowerCase()}, ${energy}${bpm ? `, ${bpm} BPM, ${tempo}` : ''}. ${pace}; head nods, shoulder bounces, steps and hand gestures land on the beat${beat}, the way a real artist feels the track, not choreographed for show.`,
  ];
  const timeline = DANCE.test(scene) || PLAYER.test(scene) || VIBE.test(scene) ? beatTimeline(rhythm) : '';
  if (VIBE.test(scene) && !DANCE.test(scene)) {
    parts.push(`They vibe to the ${bpm ?? 'song’s'} BPM groove: easy head nods, shoulder bops and small steps that sit right on the beat${beat}, relaxed and real, never a routine.`);
  }
  if (DANCE.test(scene)) {
    parts.push(
      tempo === 'slow'
        ? `Dancers move slowly with the ${bpm} BPM groove: smooth sways, body rolls and weight shifts that resolve on each beat, never fast or frantic.`
        : tempo === 'up-tempo'
          ? `Dancers hit the ${bpm} BPM beat: steps, footwork and arm hits land exactly on the beat${beat}, tight and together, matching the song's speed (never faster).`
          : `Dancers groove in time with the ${bpm ?? 'song’s'} BPM beat${beat}: steps and bounces on the beat, relaxed and together.`,
    );
  }
  if (PLAYER.test(scene)) {
    parts.push(
      tempo === 'slow'
        ? `Instrument players play at the song's slow tempo: slow, sustained strums and soft, unhurried strikes, one motion per beat or slower${beat}; hands never move faster than the music.`
        : tempo === 'up-tempo'
          ? `Instrument players play in time with the fast beat: strums, strikes and key presses land on every beat${beat}, energetic and precise.`
          : `Instrument players play in time with the song${beat}: steady strums and strikes on the beat, hands relaxed and believable.`,
    );
  }
  if (timeline) parts.push(timeline);
  if (AERIAL.test(scene)) {
    parts.push(
      `The aerial camera moves with the music: it glides steadily between hits, and each move (a rise, a push, a turn) starts on a kick drum or burst in the beat${beat}${rhythm.energy >= 0.7 ? ', with a stronger, faster push on the biggest hit' : ''}; smooth and real, like a drone pilot cutting to the track.`,
    );
  }
  return parts.join(' ');
}

/**
 * The song's emotion under the shot (songFeel.ts), as what real people do: faces and bodies for
 * the mood, and the camera for how it moves. Grounded performance, never theatrical.
 */
const MOOD_PEOPLE: Record<Mood, string> = {
  euphoric: 'open, joyful release: real wide smiles, arms lifting, bodies loose and free',
  driving: 'forward momentum: focused, confident faces, purposeful strides and moves',
  intense: 'raw intensity: set jaws, hard eye contact, sharper and heavier gestures',
  uplifting: 'hopeful lift: eyes up, chests open, faces brightening',
  steady: 'an easy, settled groove: relaxed faces, unforced movement',
  brooding: 'simmering tension: stillness, held stares, slow deliberate moves',
  tender: 'warmth and intimacy: soft eyes, small gentle gestures, closeness',
  reflective: 'inward and thoughtful: gazes drifting away, unhurried breaths, little movement',
  melancholic: 'a quiet ache: heavy eyes, slow breaths, shoulders low, minimal movement',
};
const MOOD_CAMERA: Record<Mood, string> = {
  euphoric: 'the camera moves freely and lifts with them',
  driving: 'the camera tracks forward with steady momentum',
  intense: 'the camera presses in close and firm',
  uplifting: 'the camera rises slowly',
  steady: 'the camera watches steadily, observational',
  brooding: 'the camera creeps in slowly',
  tender: 'the camera stays close, slow and almost still',
  reflective: 'the camera drifts slowly, keeping its distance',
  melancholic: 'the camera holds still or eases slowly back',
};

/** The music's feel and its big moments (build, drop, breakdown, peak) at their exact second in the shot. */
export function feelLine(input: Pick<PromptInput, 'rhythm' | 'lipSync' | 'performance' | 'scene'>): string {
  const feel = input.rhythm?.feel;
  if (!feel) return '';
  // The director's emotion for a sung shot is the face's: the music then only sets the camera.
  const people = input.lipSync && input.performance?.emotion ? '' : `${MOOD_PEOPLE[feel.mood]}, `;
  // A singing face stays sharp: its camera only pushes or drifts.
  const camera = input.lipSync ? (feel.arousal >= 0.6 ? 'the camera pushes in with confidence, face sharp' : 'the camera drifts gently, face sharp') : MOOD_CAMERA[feel.mood];
  const parts = [`The music feels ${feel.mood}: ${people}${camera}; believable people, nothing theatrical.`];
  const moment = feel.moment;
  const at = moment ? `${moment.at.toFixed(1)} s` : '';
  const groove = grooveKind(input.scene ?? '');
  if (moment?.kind === 'drop') {
    parts.push(
      input.lipSync
        ? `The beat drops at ${at} into the shot: the singer's energy and the camera's push step up at that instant, face steady.`
        : `The beat drops at ${at} into the shot: before it the moment holds and coils, and at ${at} everything hits at once${groove === 'dance' ? ' (the dance breaks out)' : ''}, movement and camera together, the way a real crowd reacts to a drop.`,
    );
  } else if (moment?.kind === 'build') {
    parts.push(`The song is building${moment.at > 0.2 ? ` from ${at}` : ''}: anticipation grows through the shot, movement getting bigger and the camera slowly closing in, holding back the release.`);
  } else if (moment?.kind === 'breakdown') {
    parts.push(`At ${at} the song strips back: movement settles and the camera eases, a breath of stillness.`);
  } else if (moment?.kind === 'roll') {
    const lands = moment.until !== undefined ? `${moment.until.toFixed(1)} s` : 'the bar line';
    parts.push(
      input.lipSync
        ? `A drum roll runs from ${at} into ${lands}: the singer's energy tightens with it, face steady, and the push lands at ${lands}.`
        : `A drum roll runs from ${at} into ${lands}: the movement tightens and quickens with the drums, and at ${lands} it all lands at once (a hit, a turn, the camera landing), like real people riding a drum fill.`,
    );
  } else if (moment?.kind === 'peak') {
    parts.push(`${moment.at > 0.2 ? `From ${at} the` : 'The'} song is at its peak: the most energy of the video, still grounded and real.`);
  } else if (feel.trend === 'rising') {
    parts.push('The energy rises through the shot: it ends bigger than it starts.');
  } else if (feel.trend === 'falling') {
    parts.push('The energy eases through the shot: it ends calmer than it starts.');
  }
  // How strongly the track pulls the body (pulse clarity, kick regularity, tempo).
  if (groove === 'dance' || groove === 'vibe') {
    if (feel.danceability >= 0.7) parts.push('The groove is strongly danceable: bodies lock onto the pulse.');
    else if (feel.danceability < 0.35) parts.push('The rhythm is loose: they sway and flow rather than hit steps.');
  }
  return parts.join(' ');
}

const placeLine = (place: string | undefined): string => (place ? `Cast and place: ${clampText(place, 300)}. Extras, passers-by, signage, streets, interiors and wardrobe belong to this place.` : '');

/** Prompt for the identity-locked still (keyframe) of the scene's first frame. */
export function keyframePrompt(input: PromptInput): string {
  const drawn = animated(input.visual);
  const look = drawn ? VISUAL_STYLES[input.visual!].look : '';
  return fitParts([
    { text: drawn ? `Create a single frame of an animated film, the first frame of this shot, in this look: ${look}` : 'Create a single photorealistic film still: the first frame of this shot.', keep: 0 },
    {
      text: input.featuresSubject
        ? drawn
          ? 'The person in the reference photos is the subject, drawn as a character in this style yet instantly recognisable as that exact person: same face shape, eyes, nose, lips, jawline, skin tone, hairline, hair, body frame and signature features, translated into the style.'
          : 'The person in the reference photos is the subject and must be instantly recognisable as that exact person: same apparent age, face shape and fullness, eyes, nose, lips, jawline, skin tone and texture, hairline, haircut and hair height, beard and moustache, body frame and proportions. ' +
            'Where the reference photos differ, trust the most natural, unfiltered, least retouched photo for the face and skin. Never make them younger, slimmer, smoother or more fashionable than the photos; keep every real imperfection (pores, marks, moles, asymmetry, uneven tone).'
        : '',
      keep: 0,
    },
    // Made again: what the last attempt got wrong comes right after who they are.
    { text: input.corrections ? `Get these right this time: ${clampText(input.corrections, 500).replace(/\.$/, '')}.` : '', keep: 0 },
    { text: input.look === 'glossy' && input.featuresSubject && !drawn ? GLAM_IDENTITY : '', keep: 0 },
    { text: input.look === 'glossy' && !drawn ? GLOSSY_STILL : '', keep: 0 },
    { text: input.featuresSubject && !drawn && !adornmentAsked(input.scene, input.wardrobe, input.identity) ? NO_ADORNMENT : '', keep: 0 },
    // Heritage held: a "light-skinned Nigerian" stays a Black West African (never redrawn as a European).
    { text: heritageLine(input), keep: 0 },
    { text: input.referenceGuide ?? '', keep: 0 },
    // Who each person is (the supporting cast's fixed traits too): outlasts the scenery when the prompt is long.
    { text: input.identity ? `Subject details: ${clampText(input.identity, 600)}` : '', keep: 8 },
    { text: `Shot: ${SHOTS[input.shot]}.`, keep: 0 },
    { text: `Scene: ${input.scene}`, keep: 0, scene: true },
    // The video keeps what the first frame draws: an instrument has to be built right here.
    { text: instrumentLine(input.scene), keep: 0 },
    // Costume and venue are set by this first frame (the video continues it): never trimmed.
    { text: wardrobeLine(input.wardrobe), keep: 0 },
    // (A venue of the project is built here, in full, for every scene shot in it.)
    { text: venueLine(input.venue, input.venueFixed ? 320 : 160), keep: input.venueFixed ? 0 : 6 },
    { text: input.expression && !drawn ? `Their own face when they feel something, from their real recordings: ${clampText(input.expression, 200)}` : '', keep: 7 },
    { text: input.style ? `Look and mood: ${clampText(input.style, 300)}.` : '', keep: 0 },
    // The first frame sets who is around the subject and where: the cast mix and location land here.
    { text: placeLine(input.place), keep: 5 },
    {
      text: input.lipSync
        ? `The subject faces the camera (no more than three-quarter view), caught mid-phrase singing ${
            (input.performance?.intensity ?? 2) >= 3 ? 'a strong, open note (mouth open as a real singer’s is on a belted note, not gaping)' : (input.performance?.intensity ?? 2) <= 1 ? 'softly, lips just parted' : 'naturally, lips relaxed and only slightly apart'
          }, mouth unobstructed, face large in frame and evenly lit${
            input.performance?.emotion ? `; expression: ${PERFORMANCE_EMOTIONS[input.performance.emotion]}` : ''
          }.`
        : '',
      keep: 0,
    },
    {
      text: input.hook ? 'The opening frame of the video: a bold, graphic composition with depth and a strong angle that grabs attention at once; the moment is already in motion.' : '',
      keep: 0,
    },
    // Real people feeling the moment, in a place where life goes on around them.
    { text: !drawn && input.featuresSubject && !input.lipSync ? FACE_STILL : '', keep: 6 },
    // The video keeps the first frame's orientation: faces toward the camera from the start.
    { text: input.featuresSubject && !input.lipSync ? facingLine(input.scene, true) : '', keep: 0 },
    { text: drawn ? '' : backgroundStill(input), keep: 5 },
    // The real place, used by real people (a rich one only with the glossy look).
    { text: drawn || input.venueFixed ? '' : productionDesign(input, Boolean(input.lipSync)), keep: 7 },
    {
      text: `Frame for a ${input.aspect} aspect ratio.${input.featuresSubject && input.shot !== 'extreme-close-up' ? ' The heads of the people the scene shows are whole inside the frame, with a little room above the hair.' : ''}`,
      keep: 0,
    },
    { text: input.look === 'glossy' && !drawn ? GLOSSY : '', keep: 2 },
    { text: lessonsLine(input.lessons), keep: 1 },
    {
      text: drawn
        ? 'The whole frame in that one consistent animated style (characters, sets and light alike), clean and polished, no text or logos.'
        : 'A frame straight from a cinema camera on a real location, shot by a top crew: light from sources in the place with natural falloff, true colour, real lens depth; well-dressed people in clothes that crease and move; sharp eyes, skin with pores, marks and a little shine, flyaway hairs; not retouched, no glow, no advert or rendered look, no text or logos.',
      // The camera and the light of the whole frame: kept over the scenery when the prompt is long.
      keep: drawn ? 0 : 6,
    },
  ]);
}

/**
 * Camera language per shot: lens, move and pacing a cinematographer would use,
 * so the model gets a precise, physically plausible camera instead of "cinematic".
 */
export const CAMERA_LANGUAGE: Record<Shot, string> = {
  'aerial-establishing': 'Drone at altitude, 24mm, slow steady forward glide, horizon level, gentle parallax over the landscape.',
  'aerial-orbit': 'Drone slowly circling the subject at a constant radius and height, 35mm, smooth unhurried arc.',
  'aerial-reveal': 'Drone rising slowly from close to the ground to reveal the subject in the wide location, 24mm, one continuous move.',
  'aerial-topdown': "Bird's-eye top-down drone shot, 24mm, slow lateral drift.",
  wide: 'Tripod or very slow push, 28mm, full body in the environment, eye level, real foreground elements.',
  medium: 'Waist-up, 50mm, operator handheld with the faint natural sway of a person holding the camera, eye level.',
  'close-up': 'Close-up on the face, 85mm, soft background, slight handheld float, natural catchlight from the real light source.',
  'extreme-close-up': 'Extreme close-up detail, macro lens, very shallow focus, a small natural focus adjustment.',
  tracking: 'Steadicam following the subject at walking pace, 35mm, steady with a human rhythm, parallax on the background.',
  'dolly-in': 'Slow, barely noticeable push-in toward the subject, 50mm.',
  'dolly-out': 'Slow pull-back from the subject revealing the space, 35mm.',
  crane: 'Gentle jib rise from eye level to a slightly high angle, 28mm, one continuous move.',
  'low-angle': 'Camera a little below eye level looking up, 35mm, held steady, no distortion.',
  handheld: 'Handheld camera, 35mm, organic micro-movement and small reframes, documentary realism.',
  'slow-motion': 'Gentle slow motion (60 fps played at 24), 50mm, fluid natural motion.',
  performance: 'Performance shot, 50-85mm, the artist singing to camera, operator handheld with a slight natural sway, light from a real source on the face.',
  'fpv-dive': 'FPV racing drone, 14mm wide, starts high and dives steeply, skims low and fast over the ground, then pulls up and slows to frame the subject; real speed, slight horizon roll.',
  'fpv-flythrough': 'FPV racing drone, 14mm wide, one continuous fast flight through the real space, threading a gap, banking around the subject, motion blur at the edges.',
  'orbit-360': 'Handheld gimbal orbit, 24mm, one fast complete circle around the subject at chest height, the subject sharp in the centre, background streaking behind.',
  'whip-pan': 'Operator whip pan, 35mm: a fast horizontal snap with heavy directional motion blur that stops precisely framed on the subject.',
  'crash-zoom': 'Zoom lens, 24-200mm: a sudden fast zoom from wide to a tight face shot, slight overshoot and settle, handheld energy.',
  'dutch-angle': 'Dutch angle, 28mm, camera rolled 20-30 degrees, slow drift toward the subject, strong diagonals in the frame.',
  'worms-eye': "Camera on the ground pointing up, 16mm wide, the subject towering above the lens, sky or ceiling behind, slow upward tilt.",
  'overhead-spin': 'Top-down, 24mm, camera directly above the subject, slow continuous rotation of the whole frame.',
  'dolly-zoom': 'Dolly zoom (vertigo): the camera tracks back while zooming in, 24-70mm, the subject the same size, the background stretching away.',
  snorricam: 'Body-mounted rig, 24mm, the camera fixed to the subject facing them: they stay centred and steady while the background swings with every step.',
  'push-through': 'Gimbal, 24mm, a continuous forward move through a foreground gap (glass, fence, fabric, a crowd) that opens onto the subject.',
  'speed-ramp': 'High-frame-rate capture, 35mm: real-time motion that ramps down into smooth slow motion at the peak action, then back up to real time.',
  'bullet-time': 'Very high frame rate, 35mm on a fast circular track: time all but stops (hair, fabric, droplets hang in the air) while the camera arcs 90-180 degrees round the subject, then time resumes.',
  'rack-focus': 'Cinema prime, 85mm wide open: focus held on a foreground detail (a hand, a glass, a light), then a smooth focus pull lands on the subject’s eyes; the background melts into bokeh.',
  reflection: '50mm, slow move: the opening frame shows the subject in a reflection (mirror, window, chrome, water), then the camera turns or slides to find the person themselves, both sharp and real.',
  'parallax-slide': 'Camera slider, 35mm, a smooth lateral move past foreground layers (pillars, plants, people, light fittings): strong parallax, the subject steady in the middle ground.',
  'motion-control': 'Motion-control robot arm, 24mm: one fast, perfectly smooth programmed arc that rises and swings round the subject and decelerates exactly on the beat; precise, never shaky.',
  oner: 'Steadicam long take, 24-28mm: one unbroken, flowing move through the location (doorways, corridors, crowds), the subject always framed, no cut, no jump.',
  'over-shoulder': '50mm, over a foreground shoulder (soft, out of focus) onto the subject in sharp focus, a slow drift that keeps the depth between them.',
  'drone-pullback': 'Drone, 24mm, starting close on the subject and flying smoothly back and up in one continuous move to reveal the whole location around them.',
};

/** Kinetic shots: the camera itself is the show. */
export const KINETIC_SHOTS: ReadonlySet<Shot> = new Set(['fpv-dive', 'fpv-flythrough', 'orbit-360', 'whip-pan', 'crash-zoom', 'overhead-spin', 'dolly-zoom', 'push-through', 'speed-ramp', 'bullet-time', 'motion-control', 'oner', 'drone-pullback', 'parallax-slide']);

/**
 * A lip-synced shot needs the face large, steady and readable for the whole clip (a mouth a few
 * pixels wide, or smeared by motion, can't be synced). A kinetic shot asked for on a lip-synced
 * scene keeps its attitude in a face-safe form: tilted, low, body-mounted or a short push.
 */
export function lipSafeShot(shot: Shot): Shot {
  switch (shot) {
    case 'fpv-dive':
    case 'fpv-flythrough':
    case 'push-through':
    case 'oner':
    case 'drone-pullback':
      return 'dolly-in';
    // A singing face stays steady: the slider, the focus pull, the reflection and the shoulder keep it large and sharp.
    case 'bullet-time':
    case 'motion-control':
      return 'performance';
    case 'orbit-360':
    case 'overhead-spin':
    case 'speed-ramp':
    case 'whip-pan':
    case 'dolly-zoom':
      return 'performance';
    case 'crash-zoom':
    case 'extreme-close-up':
      return 'close-up';
    case 'worms-eye':
      return 'low-angle';
    default:
      return shot;
  }
}

/**
 * How hard the camera works. natural = the restrained real-life look; bold = a motivated move on
 * every shot and striking angles on the big moments; wild = full music-video energy. The picture
 * itself (real light, real skin, real places) stays photoreal at every level.
 */
export const CAMERA_ENERGY = {
  natural:
    'Calm, deliberate camera: a smooth dolly, a slow push-in or a gentle tracking move (a locked-off frame when the moment is still), always motivated and beautifully composed; ' +
    'nothing kinetic or showy, yet every frame looks expensive.',
  bold:
    'Camera with attitude: the shot has a clear, motivated move (a push, an orbit, a rise, a fast track) that lands on the beat, a strong composition with foreground layers and depth, ' +
    'a striking angle when the moment is big; the frame is never static or flat. Still real lenses, real physics, real light.',
  wild:
    'Full-energy music-video camera: kinetic, daring moves (FPV dives and fly-throughs, fast orbits, whip pans, crash zooms, tilted and extreme low or top-down angles, speed ramps) ' +
    'that dance with the artist and hit the beat, foreground objects wiping across the lens; every frame bold and graphic, yet real lenses, real physics, real light and real people.',
} as const;
export type CameraEnergy = keyof typeof CAMERA_ENERGY;

/** Bold / wild energy on a lip-synced shot: attitude in the framing, never in a moving, blurred face. */
export const FACE_SAFE_ENERGY =
  'Performance with attitude: a striking angle (low, tilted or tight) and a confident slow push or drift, the artist owning the lens; ' +
  'the face stays large, steady and sharp for the whole shot, no fast moves, no motion blur on the face.';
export const CAMERA_ENERGY_IDS = Object.keys(CAMERA_ENERGY) as [CameraEnergy, ...CameraEnergy[]];

/** The opening shot: it has one second to stop a viewer scrolling. */
export const HOOK =
  'This is the opening shot and must stop the viewer in the first second: the action and the camera are already moving at frame 1, one striking, unexpected image (a bold angle, ' +
  'a sudden move, eyes straight to the lens), no slow fade-in, no empty establishing beat.';

/** Picture quality cues a colourist and DP would sign off on, kept restrained. */
export const GRADE =
  'True-to-life colour with depth: real skin tones, rich but natural contrast, clean deep blacks, highlights that roll off gently, shadows with detail; ' +
  'graded by a top colourist, never filtered; no bloom, no glow, no artificial haze.';

/**
 * Video models cap the prompt (Kling: 2500 chars). Stay under it with headroom
 * so the scene the creator wrote is never what gets cut.
 */
export const PROMPT_BUDGET = 2400;

/** Cut text to `max` chars on a word boundary. */
export function clampText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max - 1));
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}.`;
}

/**
 * Join prompt parts within `budget`. Each part has a priority; the
 * lowest-priority parts are dropped first, and only if the essentials alone are
 * still too long is the scene itself shortened.
 */
function fitParts(parts: { text: string; keep: number; scene?: boolean }[], budget = PROMPT_BUDGET): string {
  const live = parts.filter((part) => part.text);
  const length = (): number => live.reduce((sum, part) => sum + part.text.length + 1, -1);
  const optional = live.filter((part) => part.keep > 0).sort((a, b) => a.keep - b.keep);
  for (const part of optional) {
    if (length() <= budget) break;
    live.splice(live.indexOf(part), 1);
  }
  const over = length() - budget;
  if (over > 0) {
    const scene = live.find((part) => part.scene) ?? live.reduce((a, b) => (b.text.length > a.text.length ? b : a));
    scene.text = clampText(scene.text, Math.max(200, scene.text.length - over));
  }
  return clampText(live.map((part) => part.text).join(' '), budget);
}

/** How this shot's motion connects to the cuts either side of it. */
function flowLine(flow: PromptInput['flow']): string {
  if (!flow || (!flow.before && !flow.after)) return '';
  return [
    flow.before ? `The cut into this shot flows: the shot before ends on ${flow.before}; this one starts already moving in the same direction and at the same speed, so the cut reads as one continuous move.` : '',
    flow.after ? `It ends still moving toward ${flow.after}, which the next shot continues.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Prompt for the video model (animating the keyframe, or text-only for scenes without the creator). */
export function motionPrompt(input: PromptInput): string {
  // keep: 0 = essential; higher numbers survive longer when trimming.
  // The scene is the director's 50-110 words; anything far longer is capped so the realism,
  // stability and lip-sync guidance always fit alongside it.
  const scene = input.lipSync ? calmPerformance(input.scene) : input.scene;
  const soft = Boolean(input.lipSync && softDelivery(input));
  return fitParts([
    { text: input.references ?? '', keep: 0 },
    { text: `${SHOTS[input.shot]}.`, keep: 0 },
    // A kinetic shot IS its camera move: its precise lens and move language outlasts the boilerplate.
    { text: CAMERA_LANGUAGE[input.shot] ?? '', keep: KINETIC_SHOTS.has(input.shot) || input.energy === 'wild' ? 10 : 5 },
    { text: clampText(scene, 900), keep: 0, scene: true },
    { text: instrumentLine(input.scene, true), keep: 0 },
    // (The references line already holds the photographed cast: their half is not said twice.)
    { text: input.references ? heritageLine(input).replace(/ The people in the reference photos keep exactly[^.]*\./, '') : heritageLine(input), keep: 0 },
    { text: input.style ? `Mood and look: ${clampText(input.style, 160)}.` : '', keep: 8 },
    {
      // (With the glossy look, GLAM_IDENTITY below holds the face and body instead.)
      text: input.featuresSubject && (input.references || input.look !== 'glossy' || animated(input.visual))
        ? input.references
          ? // (Not twice: the start-frame references line, takes.ts, already says it.)
            /keeps exactly the face/.test(input.references) ? '' : 'Faces, bone structure, skin and hair come only from the references and never change.'
          : 'The subject keeps exactly the same face, hair, body and wardrobe from the first frame to the last; natural, physically plausible movement.'
        : '',
      keep: 0,
    },
    // (The references line already fixes the face: there the glossy half is one short sentence.)
    { text: input.look === 'glossy' && input.featuresSubject && !animated(input.visual) ? (input.references ? GLAM_WITH_REFERENCES : GLAM_IDENTITY) : '', keep: 0 },
    { text: input.lipSync ? (soft ? LIP_SYNC_SOFT : grooveKind(input.scene) === 'dance' || grooveKind(input.scene) === 'vibe' ? LIP_SYNC_MOVING : LIP_SYNC) : '', keep: 0 },
    // The lip-sync pass copies the performer's style from this footage: it should be THEIR style.
    { text: input.lipSync ? singingLine(input.singing, 160) : '', keep: 10 },
    // How these people really move to this song (measured from their own full-body recordings).
    { text: input.movement ? `Body movement: ${clampText(input.movement, input.lipSync ? 220 : 420)}` : '', keep: 8 },
    // A story shot's feeling plays on THEIR face, the way it really moves.
    { text: input.expression && !input.lipSync && !animated(input.visual) ? `Their own face when they feel something, from their real recordings (match it): ${clampText(input.expression, 200)}` : '', keep: 10 },
    // Same outfit and same set as the first frame and as every other shot in this place (the first
    // frame carries them in full; here a compact reminder that outlasts the boilerplate).
    { text: input.wardrobe ? `Same wardrobe all shot: ${clampText(input.wardrobe, input.lipSync ? 140 : 200).replace(/\.$/, '')}.` : '', keep: 12 },
    // (A venue of the project outlasts the general polish: its scenes must look like one place.)
    { text: venueLine(input.venue), keep: input.venueFixed ? 11.5 : 7 },
    // People in shot: they face and move as written, and the set stays put (no turning to the door, no walking off).
    // (A singing shot's lip-sync guidance already holds the face to the camera: only the continuity half.)
    // With the facing line said outright, only the continuity half of BLOCKING is needed (no repeat);
    // a scene that asks for a back keeps the full BLOCKING ("unless the scene says so").
    { text: input.lipSync || (input.featuresSubject && facingLine(input.scene)) ? BLOCKING_SINGING : input.featuresSubject ? BLOCKING : '', keep: 0 },
    { text: input.featuresSubject && !input.lipSync ? facingLine(input.scene) : '', keep: 0 },
    // How real people move: the first thing a viewer reads as "AI" when it is wrong (singing shots
    // have their own movement guidance in the lip-sync lines).
    // Live action: movement, gesture, faces, hands and the living background in one line that is never trimmed.
    { text: animated(input.visual) ? (input.featuresSubject && !input.lipSync ? MOVEMENT : '') : realLife(input), keep: 0 },
    {
      // The emotion, as what the face does, plus how far to take it.
      text: input.lipSync
        ? [
            input.performance?.emotion ? `Delivery: ${input.performance.emotion}: ${PERFORMANCE_EMOTIONS[input.performance.emotion]}.` : '',
            // (2 = natural is what LIP_SYNC already describes: only a held-back or full-out delivery is said.)
            soft ? INTENSITY_LINE[1] : Math.round(input.performance?.intensity ?? 2) === 2 ? '' : INTENSITY_LINE[(Math.min(3, Math.max(1, Math.round(input.performance?.intensity ?? 2))) as 1 | 3)],
          ]
            .filter(Boolean)
            .join(' ')
        : '',
      keep: 0,
    },
    {
      text:
        input.lipSync && input.lyric
          ? soft
            ? `They sing "${clampText(input.lyric, 200)}" softly, almost under their breath, mouth barely opening.`
            : `They sing "${clampText(input.lyric, 200)}", and the stressed words land on the face: brows, eyes and jaw.`
          : '',
      keep: 9,
    },
    {
      // Story / atmosphere shots still answer the words heard under them, without anyone mouthing them.
      text:
        !input.lipSync && input.musicVideo && input.lyric
          ? `Heard over this shot: "${clampText(input.lyric, 180)}". The action, expressions and body language show what these words are about; nobody on screen sings or mouths words.`
          : '',
      keep: 9,
    },
    // (Said briefly in realLife for live action; the full line when there is room.)
    { text: input.featuresSubject ? STABILITY : '', keep: animated(input.visual) ? 8 : 3 },
    { text: animated(input.visual) ? '' : expensiveLine(input), keep: 0 },
    // Animated looks: the style replaces the live-action realism (and must never be trimmed away).
    {
      text: animated(input.visual)
        ? `${VISUAL_STYLES[input.visual!].look} Every frame keeps that one style; characters stay recognisable as the people in the references, with believable weight and acting.`
        : input.lipSync
          ? REALISM_SINGING
          : REAL_POLISH,
      // Real people with real skin is the standard every shot is judged on: it outlasts the boilerplate.
      keep: animated(input.visual) ? 0 : 11,
    },
    { text: rhythmLine(input.rhythm, input.scene), keep: grooveKind(input.scene) ? 9 : 6 },
    // The song's emotion and its big moments: what makes the cut feel scored, not just timed.
    { text: feelLine(input), keep: input.rhythm?.feel?.moment ? 8 : 6 },
    // The cut flows: the motion carries over from the shot before and into the shot after (not on
    // lip-synced shots: their camera stays face-safe).
    { text: !input.lipSync ? flowLine(input.flow) : '', keep: 6 },
    { text: placeLine(input.place), keep: 6 },
    { text: input.musicVideo ? SHORT_FILM : '', keep: 4 },
    // Real faces and a living world outlast the boilerplate (a frozen background reads as generated).
    // (A lip-synced shot's own guidance already brings the face alive: its budget goes to the words and the place.)
    { text: !animated(input.visual) && input.featuresSubject && !input.lipSync ? FACES_ALIVE : '', keep: 3 },
    { text: LIFE, keep: animated(input.visual) ? 7 : 3 },
    { text: input.creative && !input.energy ? CREATIVE_CAMERA : '', keep: 2 },
    // The camera's energy outranks the realism boilerplate: it is what makes the shot.
    // Lip-synced shots get the energy in a face-safe form: the mouth has to stay sharp for the sync.
    // Natural is calm but crafted (never "no direction"); bold / wild on a lip-synced face stay face-safe.
    { text: input.energy ? (input.lipSync && input.energy !== 'natural' ? FACE_SAFE_ENERGY : CAMERA_ENERGY[input.energy]) : '', keep: 8 },
    // Premium production value at every energy, natural included (live action only); the glossy look on top when chosen.
    // (expensiveLine above always says it, briefly; a singing shot gets the long form where there is room.)
    { text: animated(input.visual) || !input.lipSync ? '' : PRODUCTION_VALUE, keep: 4 },
    { text: input.look === 'glossy' && !animated(input.visual) ? GLOSSY : '', keep: 10 },
    // A living world: after the production value so, at the same priority, it is the last of them cut.
    // (realLife already carries it, briefly, in live action: the long form only where there is room.)
    { text: backgroundLife(input), keep: animated(input.visual) ? 9 : 2 },
    // The breathtaking set (the first frame builds it; this keeps it alive): last of the 9s to go.
    { text: !animated(input.visual) && !input.lipSync && !input.venueFixed ? productionDesign(input, true) : '', keep: 9 },
    // What went wrong before in this video: corrections the reviewer distilled (never more than 3).
    { text: lessonsLine(input.lessons), keep: 6 },
    { text: input.hook ? HOOK : '', keep: 0 },
    { text: 'One continuous shot, no cuts, no morphing.', keep: 0 },
    { text: animated(input.visual) ? '' : GRADE, keep: 1 },
  ]);
}
