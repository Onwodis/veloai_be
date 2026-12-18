/**
 * Music video: the rules that change what gets filmed, pinned so a refactor can't quietly break them.
 * Run: pnpm test (Node's test runner through tsx; needs be/.env for the modules that read the config,
 * no database query is made).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { absentCast, artistAbsent, impliedCast } from '../musicvideo/impliedCast.js';
import { mentioned, withoutAt } from '../musicvideo/setPick.js';
import { sceneStarts } from '../studio/assemble.js';
import { adornmentAsked, keyframePrompt, motionPrompt, negativePrompt, PROMPT_BUDGET, heritageLine, skinToneLine, type PromptInput } from '../studio/cinema.js';
import { clipEditsSchema, overlayOf, parseEdits, type OverlayStyle } from '../studio/clipEdits.js';
import { overlayBox, overlayGraph, withOverlayTexts, type OverlayClip } from '../studio/overlays.js';
import { ffmpeg } from '../media/ffmpeg.js';

const ARTIST = { id: 'A', name: 'Tolu', isArtist: true };
const ADA = { id: 'B', name: 'Ada', isArtist: false };
const scene = (description: string, characterIds: string[] | null = null) => ({ characterIds, prompt: null, description, lipSync: false });

describe('who is in a scene', () => {
  it('keeps the artist out of a flashback to their birth', () => {
    const text = 'Flashback: a hospital delivery room in 1998, the night the artiste was born. His mother holds the newborn.';
    assert.equal(artistAbsent(text), true);
    assert.deepEqual(impliedCast(scene(text), [ARTIST, ADA]), []);
  });
  it('keeps the artist out when the script says so, even when ticked', () => {
    const text = "Tolu's mother cradles a baby. We don't need the artist in this scene.";
    assert.deepEqual([...absentCast(text, [ARTIST, ADA])], ['A']);
  });
  it('"Tolu\'s mother" does not put Tolu on screen', () => {
    assert.deepEqual(impliedCast(scene("Tolu's mother hums by the window."), [ARTIST, ADA]), []);
  });
  it('still casts the artist where the words put them in', () => {
    assert.deepEqual(impliedCast(scene('The artiste walks through the market at dusk.'), [ARTIST, ADA]), ['A']);
    assert.deepEqual(impliedCast(scene('Tolu sings to camera on the rooftop.'), [ARTIST, ADA]), ['A']);
  });
  it('"without Tolu" casts only the others', () => {
    assert.deepEqual(impliedCast(scene('Ada dances alone without Tolu.'), [ARTIST, ADA]), ['B']);
  });
});

describe('heritage and styling', () => {
  it('spells out a light-skinned Nigerian as a Black West African', () => {
    for (const text of ['A young light-skinned Nigerian woman', 'his mother, a light skinned african woman', 'Nigerian woman, fair complexion', 'light skin tone Igbo girl']) {
      assert.match(skinToneLine(text), /Black West African/, text);
    }
    assert.equal(skinToneLine('A white man in a suit'), '');
    assert.match(negativePrompt(false, { subject: true, scene: 'A light-skinned Nigerian woman smiles' }), /caucasian/);
  });
  it('never describes a photographed cast member\'s face from their written traits', () => {
    const identity = 'Person 1, Streamz (lead artist): Fixed traits in every scene: man, age 36, light skin skin, black 3 step low cut hair.';
    assert.equal(heritageLine({ scene: 'Streamz stands at a grave', identity, castPhotos: true }), '');
    assert.doesNotMatch(negativePrompt(false, { subject: true, scene: 'Streamz stands at a grave', asked: identity, castPhotos: true }), /caucasian/);
    // No photos: the written traits still hold the complexion.
    assert.match(heritageLine({ scene: 'His mother in labour', identity: 'light-skinned Nigerian woman', castPhotos: false }), /Black West African/);
    // Photos plus an extra the scene describes: the line stays, and the photographed cast keep their photos.
    assert.match(heritageLine({ scene: 'A light-skinned Nigerian nurse holds the baby', identity, castPhotos: true }), /reference photos keep exactly/);
  });
  it('adds no earrings or tattoos unless asked', () => {
    assert.equal(adornmentAsked('She wears gold hoop earrings'), true);
    assert.equal(adornmentAsked('She wears a red dress'), false);
    assert.match(negativePrompt(false, { subject: true, scene: 'She walks in a red dress' }), /earrings/);
    assert.doesNotMatch(negativePrompt(false, { subject: true, scene: 'She shows her sleeve tattoo' }), /tattoos,/);
  });
});

describe('prompts fit and keep what matters', () => {
  const base = {
    aspect: '16:9',
    shot: 'tracking',
    scene: 'The artist walks through a busy Lagos street market at dusk, nodding to vendors, then turns to the camera with a confident smile as the chorus starts. Friends follow behind laughing.',
    featuresSubject: true,
    lipSync: false,
    musicVideo: true,
    wardrobe: 'Tolu wears a cream linen two-piece with a gold chain and white sneakers',
    venue: 'Balogun market, Lagos, dusk',
    place: 'Lagos street market at dusk with vendors',
    style: 'warm, vibrant afrobeats energy',
    identity: 'Person 1, Tolu (lead artist, the artist): tall man. Fixed traits in every scene: male, age 25-30, dark brown skin, short black waves hair, slim build.',
    references: 'Reference images: 1-2 Tolu.',
    energy: 'bold',
    visual: 'human',
    hook: false,
  } as unknown as PromptInput;
  it('first frame: within budget, identity, wardrobe, polish and set kept', () => {
    const text = keyframePrompt(base);
    assert.ok(text.length <= PROMPT_BUDGET, `${text.length} chars`);
    for (const must of [/Fixed traits/, /Wardrobe, exactly as written/, /top crew/, /Production design/]) assert.match(text, must);
  });
  it('motion: within budget, wardrobe, movement and polish kept', () => {
    const text = motionPrompt(base);
    assert.ok(text.length <= PROMPT_BUDGET, `${text.length} chars`);
    for (const must of [/Same wardrobe/, /Movement at real-time/, /styling team/]) assert.match(text, must);
  });
});

describe('scene overlays', () => {
  const ids = { a: '00000000-0000-4000-8000-00000000000a', b: '00000000-0000-4000-8000-00000000000b', o: '00000000-0000-4000-8000-00000000000c' };
  const overlay = { on: ids.b, at: 1, until: 3, opacity: 1, backdrop: 1, clear: false, blur: 0, fade: 0.3, enabled: true, style: 'full' as OverlayStyle, corner: 'tr' as 'tl' | 'tr' | 'bl' | 'br' };
  it('takes no time in the sequence and starts where it comes in', () => {
    const starts = sceneStarts([
      { id: ids.a, durationSec: 4, transition: 'cut' },
      { id: ids.o, durationSec: 5, transition: 'cut', edits: { overlay } },
      { id: ids.b, durationSec: 6, transition: 'cut' },
    ]);
    assert.deepEqual(starts, [0, 5, 4]);
  });
  it('parses with defaults and is read back from saved edits', () => {
    const edits = clipEditsSchema.parse({ overlay: { on: ids.b, until: 2 } });
    assert.equal(edits.overlay?.style, 'full');
    assert.equal(overlayOf({ overlay: edits.overlay })?.until, 2);
    assert.equal(overlayOf({}), null);
  });
  const clip = (patch: Partial<typeof overlay> & { x?: number; y?: number; size?: number }): OverlayClip => ({
    sceneId: ids.o,
    position: 1,
    overlay: { ...overlay, ...patch },
    edits: parseEdits({ texts: [{ id: 't1', text: 'Lagos, 1998', start: 0, end: 2 }] }),
    takeKey: 'x',
    card: false,
    edges: { in: true, out: true },
  });
  it('places a dragged inset where it was let go, inside the frame', () => {
    const box = overlayBox(clip({ style: 'pip', x: 0.25, y: 0.25, size: 0.3 }), { width: 1280, height: 720 });
    assert.equal(box.width, 384);
    assert.ok(box.x >= 0 && box.x + box.width <= 1280);
    assert.ok(Math.abs(box.x + box.border + box.width / 2 - 320) <= 4);
  });
  it('moves its texts to when it comes in, cut off when it goes', () => {
    const edits = withOverlayTexts(parseEdits({}), [clip({ at: 1, until: 2.5 })], 6);
    assert.deepEqual(
      edits.texts.map((text) => [text.start, text.end]),
      [[1, 2.5]],
    );
  });
  it('renders through ffmpeg', async () => {
    const graph = ['[0:v]format=yuv420p[p]', ...overlayGraph('[p]', '[v]', [clip({ style: 'pip', blur: 0.4, opacity: 0.8 })], ['[1:v]'], { width: 320, height: 180, fps: 24 }, 4, 0, 'a')].join(';');
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24:d=4', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=3', '-filter_complex', graph, '-map', '[v]', '-frames:v', '48', '-f', 'null', '-']);
  });
});

describe('@ mentions', () => {
  it('finds venues and props by @Name and takes the @ off for the models', () => {
    const items = [{ name: 'Rooftop' }, { name: 'Gold chain' }, { name: 'Roof' }];
    assert.deepEqual(
      mentioned('Ada walks onto @Rooftop wearing the @Gold chain', items).map((item) => item.name),
      ['Gold chain', 'Rooftop'],
    );
    assert.equal(withoutAt('@Ada walks onto @Rooftop (email: a@b.c)'), 'Ada walks onto Rooftop (email: a@b.c)');
  });
});
