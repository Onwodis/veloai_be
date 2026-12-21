/**
 * Music video: the rules that change what gets filmed, pinned so a refactor can't quietly break them.
 * Run: pnpm test (Node's test runner through tsx; needs be/.env for the modules that read the config,
 * no database query is made).
 */
import { CATALOG } from '../accessories/catalog.js';
import { ACCESSORY_TAB_IDS, SHOT_DESCRIPTION, type Accessory } from '../accessories/types.js';
import { accessoriesIn, dressed, inFinish, spellOut } from '../accessories/use.js';
import { feelingText } from '../musicvideo/cast.js';
import { setsForScene, venueForPlace, type SetRow } from '../musicvideo/setPick.js';
import { mergePlan } from '../musicvideo/venuePlan.js';
import { planCover, type CoverScene } from '../musicvideo/coverPlan.js';
import { cleanIdeas, holdTogether, momentOf, staleIdeas, venueWords, wear, wornWords, type IdeaScene, type RawIdeas, type SceneIdeas } from '../musicvideo/ideasPlan.js';
import { gapsText } from '../musicvideo/covers.js';
import { footageFor } from '../studio/service.js';
import { conformImage } from '../studio/files.js';
import { HEADS, shapeFields, wrongShape } from '../studio/pictureShape.js';
import { bestFrame, filmFault, frameFilmable, frameHolds, strangerInFrame, type FrameVerdict } from '../studio/frameCheck.js';
import { identityImages, realFilm } from '../studio/takes.js';
import { isIdentityKey, withIdentity, withIdentityExpressions, type CharacterIdentity } from '../musicvideo/identityKeys.js';
import type { StudioSettings } from '../studio/settings.js';
import { lightKeyOf, lightState } from '../studio/lightTakes.js';
import { frameReferences } from '../studio/frameReferences.js';
import { GLOSSY_STILL } from '../studio/cinema.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { absentCast, artistAbsent, impliedCast } from '../musicvideo/impliedCast.js';
import { mentioned, withoutAt } from '../musicvideo/setPick.js';
import { sceneStarts } from '../studio/assemble.js';
import { expensiveLine, adornmentAsked, GLOSSY, productionDesign, keyframePrompt, motionPrompt, negativePrompt, PROMPT_BUDGET, realLife, heritageLine, skinToneLine, type PromptInput } from '../studio/cinema.js';
import { partsFromMoments, partsThatFit, passes, runScriptLoop, samePlace, shareSeconds, whatFits, type LoopScene, type Review } from '../musicvideo/scriptLoop.js';
import { checkBasis, currentCheck, readyToFilm, splitAdvice, type ScriptCheck } from '../musicvideo/shotSplit.js';
import type { DirectorContext } from '../musicvideo/director.js';
import { clipEditsSchema, OVERLAY_STYLES, overlayOf, parseEdits, type OverlayStyle } from '../studio/clipEdits.js';
import { overlayBox, overlayGraph, overlayTiming, prepareOverlays, type OverlayClip } from '../studio/overlays.js';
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
    for (const must of [/Fixed traits/, /Wardrobe, exactly as written/, /top crew/, /The set: the real place/]) assert.match(text, must);
  });
  it('motion: within budget, wardrobe, movement and polish kept', () => {
    const text = motionPrompt(base);
    assert.ok(text.length <= PROMPT_BUDGET, `${text.length} chars`);
    for (const must of [/Same wardrobe/, /A real person caught on camera, at real-time speed/, /look like themselves/]) assert.match(text, must);
  });
});

describe('realism always reaches the video model', () => {
  const long = 'Streamz stands at the edge of the crowded compound at dusk, one hand on the rusted gate, and watches his uncles laugh over a table of drinks while a generator hums and a child drags a plastic chair past him; he breathes out, pulls his collar straight and takes one step in. '.repeat(3);
  const shot = (patch: Partial<PromptInput>): PromptInput =>
    ({
      aspect: '16:9', shot: 'dolly-in', scene: long, featuresSubject: true, lipSync: false, musicVideo: true, energy: 'wild', visual: 'human', hook: true,
      wardrobe: 'Streamz: oversized cream-and-black leather jacket, dark trousers, gold chain, wristwatch', venue: 'The family compound, dusk', place: 'Lagos, Nigeria; Nigerian cast',
      style: 'a song about the pain his extended family put him through after his father died', references: 'Take @Image1 as the start frame: same framing, place, light and wardrobe. @Element1 is Streamz; each keeps exactly the face, bone structure, skin tone and hair of their element in every frame: same age, beard and fullness, never younger or slimmer.',
      rhythm: { bpm: 102, section: 'CHORUS', energy: 0.8 }, flow: { before: 'a slow push in', after: 'a whip pan' }, lyric: 'family no dey, na only God dey', lessons: ['hands had six fingers'], castPhotos: true,
      ...patch,
    }) as unknown as PromptInput;
  for (const look of ['natural', 'glossy'] as const)
    for (const lipSync of [false, true])
      it(`${look}, ${lipSync ? 'singing' : 'story'}: people, background and wardrobe are never cut, however long the script`, () => {
        const input = shot({ look, lipSync });
        const text = motionPrompt(input);
        assert.ok(text.length <= PROMPT_BUDGET, `${text.length} chars`);
        assert.ok(text.includes(realLife(input)), 'the real-life line was cut');
        assert.match(text, /nobody frozen, repeated or staring into the lens/);
        assert.ok(text.includes(expensiveLine(input)), 'the expensive-look line was cut');
      });
  it('a script of the length the loop asks for is sent whole, with its wardrobe', () => {
    for (const lipSync of [false, true]) {
      const scene = long.slice(0, lipSync ? 560 : 700).trim();
      const text = motionPrompt(shot({ look: 'glossy', lipSync, hook: false, scene }));
      assert.ok(text.includes(scene), `${lipSync ? 'singing' : 'story'} script shortened`);
      assert.match(text, /Same wardrobe/);
    }
  });
  it('adds nobody to a scene written for someone alone, and Glossy asks for no slow motion or haze', () => {
    assert.doesNotMatch(realLife({ scene: 'He sits alone in the living room.', shot: 'medium', featuresSubject: true }), /people|someone/);
    assert.doesNotMatch(GLOSSY, /slow-motion|haze/);
    assert.doesNotMatch(realLife({ scene: 'She turns in slow motion.', shot: 'medium', featuresSubject: true }), /real-time|slow motion/);
  });
});

describe('the script loop', () => {
  const context = { title: 'Enemies', artist: 'Streamz', genre: 'Afrobeats', vision: 'v', mood: '', leadAct: 'SOLO', aspect: '16:9', songSeconds: 60, lyrics: null, characters: [{ id: 'A', name: 'Streamz', role: 'LEAD', isArtist: true, profile: null, prompt: null, costumes: [] }], scenes: [] } as unknown as DirectorContext;
  it('splits by the moments found when the director would not', () => {
    const scene = script('three things', { durationSec: 9, location: 'rooftop', timeOfDay: 'night', costume: 'white agbada' });
    const parts = partsFromMoments(scene, ['She opens the door', 'He turns to her', 'They dance'], 3);
    assert.equal(parts.length, 3);
    assert.ok(Math.abs(parts.reduce((sum, part) => sum + part.durationSec, 0) - 9) < 0.01);
    assert.ok(parts.every((part) => part.location === 'rooftop' && part.costume === 'white agbada' && part.characterIds === scene.characterIds));
    assert.match(parts[1]!.prompt, /He turns to her\. At rooftop, night\. Wardrobe: white agbada\./);
    // Less room than moments: the last part holds the rest; one moment is not a split.
    assert.match(partsFromMoments(scene, ['a', 'b', 'c'], 2)[1]!.description, /b, then c/);
    assert.equal(partsFromMoments(scene, ['a'], 3).length, 0);
  });
  const script = (description: string, patch: Partial<LoopScene> = {}): LoopScene => ({
    kind: 'STORY', title: 't', subtitle: '', description, prompt: `${description} prompt`, shot: 'medium', transition: 'cut', durationSec: 9, characterIds: ['A'], costume: 'cream leather jacket', location: 'compound', timeOfDay: 'dusk', lyric: '', lipSync: false, mode: 'NARRATIVE', set: 'The old compound', ...patch,
  });
  const review = (index: number, score: number, patch: Partial<Review> = {}): Review => ({ index, moments: ['one'], realism: score, onStory: score, attention: score, premium: score, filmable: score, issues: score < 7 ? [{ area: 'REALISM', problem: 'p', why: 'w', fix: 'f' }] : [], description: '', prompt: '', ...patch });
  const noSplit = async () => [];
  /** Answers each call from a queue and records the scripts it was given. */
  const reader = (answers: ((scripts: string) => Review[])[]) => {
    const asked: string[] = [];
    return { asked, read: async (_video: string, scripts: string) => { asked.push(scripts); return answers[Math.min(asked.length, answers.length) - 1]!(scripts); } };
  };

  it('reads a correction again before trusting it', async () => {
    const ai = reader([() => [review(0, 4, { description: 'better', prompt: 'better prompt' })], () => [review(0, 8)]]);
    const [item] = await runScriptLoop(context, [script('weak')], { room: 5, ai: { read: ai.read, split: noSplit } });
    assert.equal(ai.asked.length, 2);
    assert.match(ai.asked[1]!, /better prompt/);
    assert.deepEqual([item!.result.verdict, item!.result.rewritten, item!.scene.description, item!.result.found.length], ['READY', true, 'better', 1]);
  });
  it('shows the reader what other scenes in the same place look like, so the background agrees', async () => {
    assert.equal(samePlace({ location: 'Small Lagos club stage' }, { location: 'Lagos club, the stage' }), true);
    assert.equal(samePlace({ location: 'Village cemetery' }, { location: 'Lagos club stage' }), false);
    const ai = reader([() => [review(0, 9), review(1, 9), review(2, 9)]]);
    await runScriptLoop(context, [script('barman'), script('dancer'), script('grave', { location: 'village cemetery', set: '' })], { room: 0, ai: { read: ai.read, split: noSplit } });
    const [first, , third] = ai.asked[0]!.split('</script>');
    assert.match(first!, /<same_place_elsewhere>\nN1: dancer prompt/);
    assert.doesNotMatch(third!, /same_place_elsewhere/);
  });
  it('says what is wrong when it cannot be put right, and never passes a script nobody read', async () => {
    const bad = reader([() => [review(0, 3, { prompt: 'x', description: 'x' })]]);
    const [item] = await runScriptLoop(context, [script('bad')], { room: 5, ai: { read: bad.read, split: noSplit } });
    assert.equal(item!.result.verdict, 'FIX');
    assert.equal(item!.result.left.length, 1);
    const down = { read: async () => { throw new Error('down'); }, split: noSplit };
    const [silent] = await runScriptLoop(context, [script('any')], { room: 5, ai: down });
    assert.equal(silent!.result.verdict, 'UNREAD');
    const dies = reader([() => [review(0, 4, { prompt: 'new', description: 'new' })], () => { throw new Error('down'); }]);
    const [half] = await runScriptLoop(context, [script('any')], { room: 5, ai: { read: dies.read, split: noSplit } });
    assert.equal(half!.result.verdict, 'UNREAD');
  });
  it('makes one scene per moment, in place, with the same wardrobe, place, venue and time', async () => {
    const ai = reader([() => [review(0, 9), review(1, 5, { moments: ['he leaves', 'he drives', 'he arrives'] }), review(2, 9)], () => [review(1, 8), review(2, 8), review(3, 8)]]);
    const split = async <T extends LoopScene>(_: DirectorContext, scene: T, max: number): Promise<T[]> => {
      assert.equal(max, 3);
      return [1, 2, 3].map((n) => ({ ...scene, description: `part ${n}`, prompt: `part ${n}`, durationSec: 3 }));
    };
    const items = await runScriptLoop(context, [script('a'), script('b'), script('c')], { room: 10, ai: { read: ai.read, split } });
    assert.deepEqual(items.map((item) => item.scene.description), ['a', 'part 1', 'part 2', 'part 3', 'c']);
    assert.deepEqual(items.map((item) => item.from), [0, 1, 1, 1, 2]);
    assert.ok(items.every((item) => item.result.verdict === 'READY'));
    for (const item of items) assert.deepEqual([item.scene.costume, item.scene.location, item.scene.timeOfDay, item.scene.set], ['cream leather jacket', 'compound', 'dusk', 'The old compound']);
  });
  it('never splits past the scene cap: an artist’s script is reported, the director’s own keeps one moment', async () => {
    const two = { moments: ['a', 'b'] };
    const mine = await runScriptLoop(context, [script('x')], { room: 0, ai: { read: reader([() => [review(0, 8, two)]]).read, split: noSplit } });
    assert.deepEqual([mine.length, mine[0]!.result.verdict, mine[0]!.result.moments.length], [1, 'FIX', 2]);
    const ai = reader([() => [review(0, 8, two)], (scripts) => { assert.match(scripts, /one_shot_only/); return [review(0, 5, { prompt: 'only a', description: 'only a' })]; }, () => [review(0, 8)]]);
    const own = await runScriptLoop(context, [script('x')], { room: 0, ownScripts: true, ai: { read: ai.read, split: noSplit } });
    assert.deepEqual([own.length, own[0]!.result.verdict, own[0]!.scene.prompt], [1, 'READY', 'only a']);
  });
  it('keeps the scene’s time when it is shared between parts', () => {
    assert.deepEqual([3.5, 6.97, 9, 9.8, 12].map(partsThatFit), [2, 2, 3, 3, 4]);
    assert.match(whatFits(3.5), /one small physical action/);
    const shares = shareSeconds(10, [5, 5, 5]);
    assert.equal(+shares.reduce((a, b) => a + b, 0).toFixed(2), 10);
    assert.ok(shares.every((value) => value >= 3));
    assert.equal(+shareSeconds(5, [4, 4]).reduce((a, b) => a + b, 0).toFixed(2), 6);
  });
  it('is strict first and takes "good" only after the last correction', () => {
    const six = { realism: 6, onStory: 6, attention: 6, premium: 6, filmable: 6 };
    assert.deepEqual([passes(six), passes(six, true), passes({ ...six, filmable: 5 }, true), passes({ ...six, premium: 5 }, true)], [false, true, false, false]);
  });
  it('a verdict belongs to one script: any change means it is read again before filming', () => {
    const base = { prompt: 'p', description: 'd', lipSync: false, characterIds: ['A'], costume: 'c', location: 'l', durationSec: 8 };
    const check = { basis: checkBasis(base), at: '', verdict: 'READY', scores: null, issues: [], moments: [], rounds: 1 } as ScriptCheck;
    assert.equal(readyToFilm({ ...base, split: { check } }), true);
    assert.equal(readyToFilm(base), false);
    for (const change of [{ prompt: 'q' }, { description: 'e' }, { lipSync: true }, { characterIds: ['B'] }, { costume: 'x' }]) assert.equal(readyToFilm({ ...base, ...change, split: { check } }), false);
    assert.equal(readyToFilm({ ...base, split: { check: { ...check, verdict: 'FIX' } } }), false);
    assert.equal(splitAdvice({ ...base, split: { check: { ...check, verdict: 'FIX', moments: ['a', 'b'] } } })?.parts, 2);
    assert.equal(currentCheck({ ...base, split: { check } })?.verdict, 'READY');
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
    skip: 0,
    total: (patch.until ?? overlay.until) - (patch.at ?? overlay.at),
    edges: { in: true, out: true },
  });
  it('places a dragged inset where it was let go, inside the frame', () => {
    const box = overlayBox(clip({ style: 'pip', x: 0.25, y: 0.25, size: 0.3 }), { width: 1280, height: 720 });
    assert.equal(box.width, 384);
    assert.ok(box.x >= 0 && box.x + box.width <= 1280);
    assert.ok(Math.abs(box.x + box.border + box.width / 2 - 320) <= 4);
  });
  it('runs on its own clock: over a lead-in, after a marker, and on across a cut', () => {
    // 0.5 s of transition first: it comes in half a second later on the render.
    assert.deepEqual(overlayTiming(clip({ at: 1, until: 2.5 }), 6, 0.5, 7), { from: 1.5, to: 3, local: 0 });
    // A marker cut 2 s off the scene: it is already one second in.
    assert.deepEqual(overlayTiming(clip({ at: 1, until: 2.5 }), 6, -2, 4), { from: 0, to: 0.5, local: 1 });
    // The second scene of an overlay over a cut: it covers the transition too and carries on where it was.
    const second = { ...clip({ at: 0, until: 2 }), skip: 1.5, total: 3.5, edges: { in: false, out: true } };
    assert.deepEqual(overlayTiming(second, 6, 0.5, 7), { from: 0, to: 2.5, local: 1 });
  });
  it('renders every style, with its words, see-through, over a cut and longer than its take', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'overlay-test-'));
    try {
      const take = join(workDir, 'take.mp4');
      await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=1', '-pix_fmt', 'yuv420p', take]);
      const frame = { width: 320, height: 180, fps: 24 };
      const clips = [...OVERLAY_STYLES.map((style) => clip({ style, blur: 0.4, opacity: 0.8 })), clip({ clear: true }), { ...clip({ at: 0, until: 2 }), skip: 1.5, total: 3.5, edges: { in: false, out: true } }];
      const fx = parseEdits({ texts: clips[0]!.edits.texts, effects: [{ id: 'e', effect: 'glow', start: 0, end: 2, amount: 0.5, rate: 2 }], look: 'filmic' });
      for (const [index, item] of clips.entries()) {
        const { inputs, layers } = await prepareOverlays([{ ...item, edits: fx }], [{ file: take, seconds: 1 }], { workDir, tag: `t${index}`, frame, sceneLength: 4, offset: 0.5, chainLength: 4.5, firstInput: 1 });
        assert.equal(layers.length, 1);
        assert.ok(layers[0]!.texts, 'its words were dropped');
        const graph = ['[0:v]format=yuv420p[p]', ...overlayGraph('[p]', '[v]', layers, frame, `t${index}`)].join(';');
        await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=s=320x180:r=24:d=5', ...inputs, '-filter_complex', graph, '-map', '[v]', '-frames:v', '108', '-f', 'null', '-']);
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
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

describe('the first frame is right before the video is paid for', () => {
  const verdict = (patch: Partial<FrameVerdict> = {}): FrameVerdict => ({ person: 9, wardrobe: 9, real: 9, scene: 9, problems: [], correction: '', ...patch });
  const studio = (looks: (FrameVerdict | null)[]) => {
    const asked: string[] = [];
    return { asked, options: { draw: async (attempt: number, corrections: string) => { asked.push(corrections); return `frame-${attempt}`; }, look: async () => looks[asked.length - 1] ?? null } };
  };
  it('films a good frame at once', async () => {
    const { asked, options } = studio([verdict()]);
    assert.deepEqual([(await bestFrame(options)).file, asked.length], ['frame-0', 1]);
  });
  it('draws a wrong one again with what was wrong, and keeps the best', async () => {
    const { asked, options } = studio([verdict({ person: 5, correction: 'fuller face, short beard' }), verdict({ person: 6, correction: 'no earring' }), verdict({ person: 4 })]);
    const frame = await bestFrame(options);
    assert.deepEqual([frame.file, frame.made], ['frame-1', 3]);
    assert.deepEqual(asked, ['', 'fuller face, short beard', 'fuller face, short beard no earring']);
  });
  it('goes on when the check does not answer or a second frame cannot be made', async () => {
    assert.equal((await bestFrame(studio([null]).options)).file, 'frame-0');
    let tries = 0;
    const frame = await bestFrame({ draw: async () => { tries += 1; if (tries > 1) throw new Error('engine down'); return 'first'; }, look: async () => verdict({ person: 5 }) });
    assert.equal(frame.file, 'first');
    await assert.rejects(bestFrame({ draw: async () => { throw new Error('engine down'); }, look: async () => null }));
  });
  it('is strict about faces, and only refuses somebody else', () => {
    assert.deepEqual([frameHolds(verdict({ person: 6 })), frameHolds(verdict({ real: 5 })), frameHolds(verdict({ real: 5 }), true)], [false, false, true]);
    assert.deepEqual([strangerInFrame(verdict({ person: 3 })), strangerInFrame(verdict({ person: 5 }))], [true, false]);
    // A filmed clip is refused when the singer turns away, the face or body is not theirs, or it looks generated.
    const film = (patch: Partial<Parameters<typeof filmFault>[0]> = {}) => ({ person: 8, build: 8, real: 8, facesAway: false, problems: [], ...patch });
    assert.equal(filmFault(film(), { mustFace: true }), null);
    assert.match(filmFault(film({ facesAway: true }), { mustFace: true }) ?? '', /turns away/);
    assert.equal(filmFault(film({ facesAway: true }), { mustFace: false }), null);
    assert.match(filmFault(film({ person: 5 }), { mustFace: true }) ?? '', /face/);
    assert.match(filmFault(film({ build: 4 }), { mustFace: true }) ?? '', /body/);
    assert.equal(filmFault(film({ real: 3 }), { mustFace: true, drawn: true }), null);
    // Cast shots on Kling O1's reference model are filmed from the real pictures alone.
    const settingsWith = (endpoint: string) => ({ models: { referenceVideo: { enabled: true, endpoint } } }) as unknown as StudioSettings;
    const castShot = { featuresSubject: true, musicVideo: true, identityElements: [{ name: 'A', keys: ['a.jpg'] }] };
    assert.equal(realFilm(settingsWith('fal-ai/kling-video/o1/reference-to-video'), castShot), true);
    assert.equal(realFilm(settingsWith('bytedance/seedance-2.0/reference-to-video'), castShot), false);
    assert.equal(realFilm(settingsWith('fal-ai/kling-video/o1/reference-to-video'), { ...castShot, featuresSubject: false }), false);
    // Only a frame that is clearly them, and not generated-looking, is filmed on the artist's tokens.
    assert.deepEqual([frameFilmable(verdict({ person: 6 })), frameFilmable(verdict({ person: 7, real: 5 })), frameFilmable(verdict({ person: 7, real: 5 }), true), frameFilmable(verdict({ person: 8 }))], [false, false, true, true]);
  });
  it('tells the image model whose pictures are whose', () => {
    const two = frameReferences({ sceneKey: 'place', sceneIsVenue: true, identityKeys: ['a1', 'b1'], identityElements: [{ name: 'Ada', keys: ['a1', 'a2', 'a3'] }, { name: 'Tolu', keys: ['b1'], captured: true }], propKeys: [{ name: 'the Phantom', key: 'car' }] }, { singing: false, room: 10 });
    assert.deepEqual(two.keys, ['place', 'a1', 'a2', 'a3', 'b1', 'car']);
    assert.match(two.guide, /images 2 to 4 are Ada and nobody else/);
    assert.match(two.guide, /image 5 is Tolu and nobody else/);
    assert.match(two.guide, /image 6 is a photo of the Phantom/);
  });
  it('one person: their singing face leads, faces before costume and props', () => {
    const solo = frameReferences({ identityKeys: ['s', 'p1', 'p2', 'p3'], identityElements: [{ name: 'Ada', keys: ['s', 'p1'], expressions: ['s'], captured: true }], wardrobeKeys: ['fit'], propKeys: [{ name: 'car', key: 'car' }] }, { singing: true, room: 6 });
    assert.deepEqual(solo.keys, ['s', 'p1', 'p2', 'p3', 'fit', 'car']);
    assert.match(solo.guide, /image 5 is a photo of the costume/);
    assert.match(solo.guide, /image 6 is a photo of car/);
    const tight = frameReferences({ sceneKey: 'x', identityKeys: ['p1', 'p2', 'p3'], identityElements: [{ name: 'Ada', keys: ['p1'] }], wardrobeKeys: ['fit'], propKeys: [{ name: 'car', key: 'car' }] }, { singing: false, room: 5 });
    assert.deepEqual(tight.keys, ['x', 'p1', 'p2', 'p3', 'fit']);
  });
});

describe('glamour never costs realism', () => {
  const base = { aspect: '16:9', shot: 'medium', scene: 'He leans on the car and laughs.', featuresSubject: true, musicVideo: true, visual: 'human', castPhotos: true, look: 'glossy' } as unknown as PromptInput;
  it('says real footage first, in the film prompt and in the first frame, and keeps glow and haze banned', () => {
    assert.match(GLOSSY, /^Realism first, glamour second/);
    assert.match(expensiveLine({ look: 'glossy' }), /^Real camera footage/);
    assert.ok(keyframePrompt({ ...base, identity: 'x'.repeat(900), scene: `${base.scene} `.repeat(60), style: 'y'.repeat(400) }).includes(GLOSSY_STILL));
    const avoid = negativePrompt(false, { look: 'glossy', scene: base.scene });
    for (const banned of [/glowing light/, /excessive haze/, /heavy bloom/, /plastic skin/]) assert.match(avoid, banned);
  });
  it('a venue of the video is the set: no second, generic set is written over it', () => {
    const venue = 'Family compound, dusk: red earth yard, cracked cream walls, one mango tree by the gate';
    for (const write of [keyframePrompt, motionPrompt]) {
      const text = write({ ...base, venue, venueFixed: true });
      assert.match(text, /red earth yard/);
      assert.doesNotMatch(text, /The set:|rich but real/);
    }
  });
  it('a story shot carries the person’s own way of feeling, without mouth shapes', () => {
    const feeling = feelingText(['On “God dey”: brows knit and eyes close; jaw drops wide on the vowel.', 'Head tilts left before a smile. Lips press on p and b.']);
    assert.equal(feeling, 'brows knit and eyes close; Head tilts left before a smile.');
    assert.match(motionPrompt({ ...base, expression: feeling }), /brows knit and eyes close/);
  });
});

describe('a car in the shot', () => {
  it('is only a ride when somebody is in it', () => {
    const shot = { shot: 'medium', featuresSubject: true } as const;
    assert.doesNotMatch(realLife({ ...shot, scene: 'He leans on the car and laughs.' }), /streaming past/);
    assert.match(realLife({ ...shot, scene: 'She laughs in the back seat.' }), /streaming past/);
  });
});

describe('accessories', () => {
  it('the built-in catalogue is complete and unambiguous', () => {
    assert.ok(CATALOG.length >= 230, `${CATALOG.length} items`);
    for (const tab of ACCESSORY_TAB_IDS) assert.ok(CATALOG.filter((item) => item.tab === tab).length >= 10, tab);
    assert.equal(new Set(CATALOG.map((item) => item.name.toLowerCase())).size, CATALOG.length);
    assert.equal(new Set(CATALOG.map((item) => item.id)).size, CATALOG.length);
    for (const item of CATALOG) {
      assert.ok(item.name.length >= 3 && item.name.length <= 60 && !/[@;|]/.test(item.name), item.name);
      assert.ok(item.description.length >= 12 && item.description.length <= SHOT_DESCRIPTION, `${item.name}: ${item.description.length}`);
    }
  });
  const called = (text: string): string[] => accessoriesIn(text, CATALOG).map(({ item, description }) => `${item.name}|${description}`);
  it('pulls in what a script calls, in the colour it asks for', () => {
    assert.match(called('He leans on the @Lamborghini Urus in matte black, laughing')[0]!, /^Lamborghini Urus\|.*matte black paint/);
    assert.match(called('a purple Lamborghini Urus rolls in')[0]!, /purple paint/);
    assert.match(called('a Lamborghini Urus rolls in')[0]!, /yellow paint/);
    assert.deepEqual(called('she plays a grand piano beside a fedora'), []);
    assert.equal(called('she plays the @Grand piano').length, 1);
    assert.equal(called('@Rolex Day-Date, @Rolex Day-Date').length, 1);
    assert.match(inFinish({ description: 'black body with cream sleeves', finishes: ['cream and black', 'red and white'] }, 'red and white'), /^in red and white: /);
  });
  it('dresses the cast in it', () => {
    assert.match(spellOut('White vest, @Cuban link chain', CATALOG), /Cuban link chain: thick yellow-gold/);
    const alone = dressed('cream leather jacket', '@Grand agbada', CATALOG, true);
    assert.equal(alone.changed, true);
    assert.doesNotMatch(alone.wardrobe!, /leather jacket/);
    const also = dressed('cream leather jacket', '@Cuban link chain', CATALOG, true);
    assert.deepEqual([also.changed, /cream leather jacket; in this scene also/.test(also.wardrobe!)], [false, true]);
    // A costume the writer described in plain words never overrides the locked look.
    assert.deepEqual(dressed('cream leather jacket', 'double denim', CATALOG, true), { wardrobe: 'cream leather jacket', changed: false });
  });
  it('their own item wins over the built-in one, and over nothing of the video’s own', () => {
    const own: Accessory = { id: '1', tab: 'CARS', name: 'Ferrari Testarossa', description: 'his uncle’s dented one', finishes: [], fit: 'any', mine: true };
    assert.equal(accessoriesIn('the Ferrari Testarossa', [own, ...CATALOG])[0]!.description, 'his uncle’s dented one');
    const prop = { id: 'p', kind: 'PROP', name: 'Gold throne', description: 'the one from the palace', photoAssetId: 'photo' } as SetRow;
    const { props } = setsForScene({ description: 'He sits on the @Gold throne', prompt: null }, [prop], CATALOG);
    assert.deepEqual(props.map((item) => item.photoAssetId), ['photo']);
  });
});

describe('venues from the scripts', () => {
  const scene = (id: string, venueId: string | null = null) => ({ id, venueId, location: '', timeOfDay: '', description: '', prompt: '' });
  const yard = { id: 'v1', kind: 'VENUE' as const, name: 'Family compound', description: 'red earth yard, cracked cream walls, mango tree' };
  it('reuses the venues that exist, never moves a scene the artist placed, and makes each new place once', () => {
    const merged = mergePlan(
      { venues: [{ existing: 0, name: 'Compound', description: 'x', scenes: [0, 1] }, { existing: -1, name: 'Rooftop bar', description: 'low walls', scenes: [2, 1, 9] }, { existing: -1, name: 'rooftop Bar', description: 'again', scenes: [3] }, { existing: -1, name: 'Gold ring', description: 'shop', scenes: [4] }] },
      [scene('a', 'v1'), scene('b'), scene('c'), scene('d'), scene('e')],
      [yard, { id: 'p1', kind: 'PROP', name: 'Gold ring' }],
    );
    assert.deepEqual(merged.link, [{ venueId: 'v1', sceneIds: ['b'] }]);
    assert.deepEqual(merged.create.map((venue) => [venue.name, venue.sceneIds]), [['Rooftop bar', ['c', 'd']], ['Gold ring 2', ['e']]]);
  });
  it('a rewritten scene leaves a venue its place no longer describes', () => {
    const club = { id: 'v2', kind: 'VENUE' as const, name: 'Lagos club', description: 'low stage, amber lamps' };
    assert.equal(venueForPlace('the family compound, at night', null, [yard, club]), 'v1');
    assert.equal(venueForPlace('earth yard with the mango tree', 'v1', [yard, club]), 'v1');
    assert.equal(venueForPlace('hospital corridor', 'v1', [yard, club]), null);
  });
});

describe('light playback copies', () => {
  it('are used only for the video they were made from', () => {
    const key = 'w/p/takes/t/video.mp4';
    assert.deepEqual(lightState(key, null), { key: null, pending: true });
    assert.deepEqual(lightState(key, lightKeyOf(key)), { key: lightKeyOf(key), pending: false });
    // Another video's copy (a cloned scene, a replaced take) is made again; a failed one is not retried.
    assert.equal(lightState(key, lightKeyOf('other.mp4')).pending, true);
    assert.deepEqual(lightState(key, `${key}.light.failed`), { key: null, pending: false });
    assert.deepEqual(lightState(null, null), { key: null, pending: false });
  });
});

describe('scenes longer than their footage (coverPlan)', () => {
  const scene = (id: string, lengthSec: number, takeSec: number | null, extra: Partial<CoverScene> = {}): CoverScene => ({ id, lengthSec, takeSec, trimIn: 0, speed: 1, sung: false, locked: false, ...extra });
  /** The whole video's length after the plan: the song never moves. */
  const total = (input: CoverScene[], plan: ReturnType<typeof planCover>): number =>
    +(input.reduce((sum, item) => sum + (plan.changes.find((change) => change.id === item.id)?.lengthSec ?? item.lengthSec), 0) + plan.covers.reduce((sum, cover) => sum + cover.seconds, 0)).toFixed(2);

  it('leaves scenes with enough footage alone, and a last frame held for a moment', () => {
    const plan = planCover([scene('a', 5, 5.5), scene('b', 5, 4.9), scene('c', 6, null)]);
    assert.deepEqual([plan.changes, plan.covers, plan.short], [[], [], []]);
  });
  it('brings the next shot in earlier when it has unused footage, and keeps a singer on the words', () => {
    const input = [scene('a', 6.7, 4), scene('b', 4, 8, { trimIn: 3, sung: true })];
    const plan = planCover(input);
    assert.equal(plan.covers.length, 0);
    const b = plan.changes.find((change) => change.id === 'b')!;
    // The footage starts as much earlier as the scene does: every word stays where it was.
    assert.ok(Math.abs(3 - b.trimIn - (b.lengthSec - 4)) < 0.011);
    assert.equal(total(input, plan), 10.7);
  });
  it('never takes the end of a sung shot: it would leave its words', () => {
    const plan = planCover([scene('a', 6.7, 4), scene('b', 4, 10, { sung: true })]);
    assert.equal(plan.covers.length, 1);
  });
  it('cuts to a new card on a beat, and the song does not move', () => {
    const input = [scene('a', 5, 5.5), scene('b', 6.9, 7, { trimIn: 2.661, sung: true }), scene('c', 6, 6.1, { sung: true })];
    const plan = planCover(input, [5, 7, 9, 11]);
    assert.deepEqual(plan.covers.map((cover) => [cover.afterId, cover.at]), [['b', 9]]);
    assert.equal(total(input, plan), 17.9);
  });
  it('real board: the four scenes that looped are all solved without stretching anything', () => {
    const input = [scene('8', 6.7, 4), scene('9', 6.9, 7.04, { sung: true }), scene('10', 2.1, 5, { trimIn: 0.3 }), scene('11', 3.4, 4.04, { trimIn: 2.661, sung: true }), scene('12', 6.9, 10), scene('13', 3.5, 4, { sung: true }), scene('14', 3.4, 4.04, { trimIn: 2.661, sung: true }), scene('15', 6.9, 7, { trimIn: 2.661, sung: true }), scene('16', 3.4, null)];
    const plan = planCover(input);
    assert.deepEqual(plan.short.map((item) => [item.id, item.by]), [['8', 'cover'], ['11', 'borrow'], ['14', 'borrow'], ['15', 'cover']]);
    assert.equal(total(input, plan), +input.reduce((sum, item) => sum + item.lengthSec, 0).toFixed(2));
    const after = input.map((item) => ({ ...item, ...plan.changes.find((change) => change.id === item.id) }));
    assert.equal(planCover(after).short.length, 0);
  });
  it('a shot with nothing usable left is filmed again, and an approved one is never changed for a neighbour', () => {
    assert.deepEqual(planCover([scene('a', 3, 4, { trimIn: 3.8, sung: true })]).short.map((item) => item.by), ['refilm']);
    const plan = planCover([scene('a', 6, 4), scene('b', 4, 9, { trimIn: 3, locked: true })]);
    assert.ok(!plan.changes.some((change) => change.id === 'b'));
    assert.equal(plan.covers.length, 1);
  });
  it('a long gap becomes several moments', () => {
    const plan = planCover([scene('a', 24, 6)]);
    assert.equal(plan.covers.length, 3);
    assert.ok(plan.covers.every((cover) => cover.seconds <= 8 && cover.seconds >= 1.5));
  });
  it('films enough for a shot that plays fast, and says what happened', () => {
    assert.equal(footageFor({ durationSec: 4, lipSync: false, edits: { speed: 1.5 } }), 6);
    assert.equal(footageFor({ durationSec: 4, lipSync: true, edits: { speed: 1.5 } }), 4);
    assert.equal(footageFor({ durationSec: 4, lipSync: false, edits: { speed: 0.5 } }), 4);
    assert.match(gapsText({ borrowed: [], grown: [], covered: [8], cards: 1, refilm: [], full: [] }), /^1 new scene card after scene 8/);
    assert.equal(gapsText({ borrowed: [], grown: [], covered: [], cards: 0, refilm: [], full: [] }), '');
  });
});

describe('the first frame has the film\'s shape, with the head in it', () => {
  it('asks every family of image models for the shape, in its own words', () => {
    assert.deepEqual(shapeFields('fal-ai/nano-banana/edit', '16:9'), { aspect_ratio: '16:9' });
    assert.deepEqual(shapeFields('fal-ai/nano-banana-pro/edit', '9:16'), { aspect_ratio: '9:16' });
    assert.deepEqual(shapeFields('fal-ai/bytedance/seedream/v4/edit', '16:9'), { image_size: 'landscape_16_9' });
    assert.deepEqual(shapeFields('fal-ai/gpt-image-1.5/edit', '1:1'), { image_size: '1024x1024' });
    assert.deepEqual(shapeFields('someone/unknown', '16:9'), {});
  });
  it('never films a saved frame of another shape', () => {
    const result = (width: number, height: number) => ({ images: [{ width, height }] });
    assert.equal(wrongShape(result(768, 1344), '16:9'), true);
    assert.equal(wrongShape(result(992, 1056), '16:9'), true);
    assert.equal(wrongShape(result(1344, 768), '16:9'), false);
    assert.equal(wrongShape(result(768, 1344), '9:16'), false);
    assert.equal(wrongShape({ images: [{ url: 'x' }] }, '16:9'), false);
    assert.equal(wrongShape(undefined, '16:9'), false);
  });
  it('a tall picture that still comes back keeps its top (the heads), not its middle', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shape-'));
    try {
      const tall = join(dir, 'tall.png');
      // Red from 8% to 22% of the height: where the head is in a full-length picture.
      await ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=768x1344', '-vf', 'drawbox=x=0:y=108:w=768:h=188:color=red:t=fill', '-frames:v', '1', tall]);
      const red = async (from: number): Promise<number> => {
        const out = join(dir, `${from}.png`);
        await conformImage(tall, out, 1920, 1080, from);
        const raw = join(dir, `${from}.rgb`);
        await ffmpeg(['-y', '-i', out, '-vf', 'scale=1:108', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw]);
        const bytes = await readFile(raw);
        return Array.from({ length: 108 }, (_, row) => bytes[row * 3]!).filter((value) => value > 128).length;
      };
      assert.ok((await red(HEADS)) >= 40);
      assert.equal(await red(0.5), 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('asks for whole heads, and puts no luxury into a poor or grieving place', () => {
    const base = { aspect: '16:9', shot: 'medium', scene: 'He stands at the grave in the village cemetery.', featuresSubject: true, look: 'glossy' } as unknown as PromptInput;
    assert.match(keyframePrompt(base), /heads of the people the scene shows are whole inside the frame/);
    for (const short of [true, false]) {
      assert.match(productionDesign({ scene: base.scene, look: 'glossy' }, short), /^The set: the real place/);
      assert.match(productionDesign({ scene: 'They dance in the club.', look: 'glossy' }, short), /rich but real/);
      assert.match(productionDesign({ scene: 'They dance in the club.', look: 'natural' }, short), /^The set: the real place/);
    }
  });
});

describe('venue, look and costume ideas', () => {
  const card = (id: string, extra: Partial<IdeaScene> = {}): IdeaScene => ({ id, description: `scene ${id}`, location: 'Family compound', timeOfDay: 'dusk', venueId: 'v1', characterIds: ['A'], costume: null, ...extra });
  const yard = { id: 'v1', name: 'Family compound', description: 'red earth yard, cracked cream walls, one mango tree' };
  const tolu = { id: 'A', name: 'Tolu', costumes: [{ id: 'c1', name: 'White agbada', description: 'ivory aso oke agbada' }] };
  const said = { why: 'the words', hook: 'the picture' };
  const raw = (venue: string, look: string, costume: string, existing = -1): RawIdeas => ({
    venues: [{ existing, name: venue, description: 'a place described at some length', touch: 'plastic chairs stacked by the wall', ...said }],
    looks: [{ name: look, timeOfDay: 'dusk', light: 'one bulb over the door', grade: 'natural', ...said }],
    costumes: [{ characterIndex: 0, look: '', name: costume, description: 'a plain brown shirt', palette: '', accessories: 'None', footwear: '', ...said }],
  });

  it('takes only real venues and people, and their own looks by name', () => {
    const answer = raw('x', 'One bulb', 'white AGBADA', 0);
    answer.venues.push({ existing: 7, name: '@Roof', description: 'short', touch: '', ...said }, { existing: -1, name: 'family compound', description: 'made again', touch: 'rain on the zinc', ...said });
    answer.costumes.push({ ...answer.costumes[0]!, characterIndex: 4 }, { ...answer.costumes[0]!, name: 'Ada: brown; shirt' });
    const ideas = cleanIdeas(answer, card('a'), [yard], [tolu]);
    // (A new place without a description is dropped; the venue named again is the same venue, changed another way.)
    assert.deepEqual(ideas.venues.map((item) => [item.venueId, item.description, item.touch]), [['v1', yard.description, 'plastic chairs stacked by the wall'], ['v1', yard.description, 'rain on the zinc']]);
    assert.deepEqual(ideas.costumes.map((item) => [item.name, item.owned, item.description]), [['White agbada', true, 'ivory aso oke agbada'], ['Ada brown shirt', false, 'a plain brown shirt']]);
    assert.equal(ideas.costumes[1]!.accessories, undefined);
    assert.equal(ideas.looks[0]!.grade, null);
  });

  it('keeps one moment in one place, light and outfit, and lets a new place be new', () => {
    const scenes = [card('a'), card('b'), card('c', { timeOfDay: 'night' }), card('d', { venueId: 'v2', location: 'Market' })];
    const ideas = new Map<string, SceneIdeas>(scenes.map((scene, index) => [scene.id, cleanIdeas(raw(`Place ${index}`, `Look ${index}`, `Outfit ${index}`), scene, [yard], [tolu])]));
    holdTogether(scenes, ideas);
    const first = (id: string) => { const item = ideas.get(id)!; return [item.venues[0]!.name, item.looks[0]!.name, item.costumes[0]!.name]; };
    assert.deepEqual(['a', 'b', 'c', 'd'].map(first), [['Place 0', 'Look 0', 'Outfit 0'], ['Place 0', 'Look 0', 'Outfit 0'], ['Place 0', 'Look 2', 'Outfit 0'], ['Place 3', 'Look 3', 'Outfit 3']]);
    const ids = [...ideas.values()].flatMap((item) => [...item.venues, ...item.looks, ...item.costumes].map((one) => one.id));
    assert.equal(new Set(ids).size, ids.length);
  });

  it('a pick reaches the scenes that run on in the same place, never a locked one', () => {
    const scenes = [card('a'), card('b', { shotApprovedAt: new Date() }), card('c'), card('d', { venueId: null, location: 'the family compound' }), card('e', { venueId: 'v2' }), card('f')];
    assert.deepEqual(momentOf(scenes, 2).map((scene) => scene.id), ['a', 'd']);
    assert.deepEqual(momentOf(scenes, 5), []);
  });

  it('dresses one person and leaves everybody else and the @ pieces alone', () => {
    const ada = { name: 'Ada', costumes: [{ id: 'x', name: 'Red gele', description: 'r' }] };
    assert.equal(wear('Ada: Red gele; Tolu: White agbada; Tolu: @Cuban link chain', tolu, 'Brown shirt', false), 'Tolu: Brown shirt; Ada: Red gele; Tolu: @Cuban link chain');
    assert.equal(wear('worn grey hoodie, jeans', tolu, 'White agbada', true), 'Tolu: White agbada');
    assert.equal(wear(null, ada, 'Red gele', true), 'Ada: Red gele');
    assert.match(wornWords({ costume: 'Tolu: White agbada', characterIds: ['A'] }, [tolu]), /Tolu wears ivory aso oke agbada/);
  });

  it('the venue stays the venue: the change for one scene is added to it, never cut off', () => {
    const text = venueWords('Family compound', 'dusk', `${yard.description} ${'and more of it '.repeat(40)}`, { touch: 'rain on the zinc roof', light: 'one bulb over the door' });
    assert.ok(text.length <= 320);
    assert.match(text, /^Family compound, dusk: red earth yard, cracked cream walls/);
    assert.match(text, /in this scene: rain on the zinc roof; light: one bulb over the door$/);
    assert.equal(venueWords('Roof', undefined, 'low walls', null), 'Roof: low walls');
  });

  it('a pick sends the script back to the reader; a scene without picks keeps its check', () => {
    const base = { prompt: 'p', description: 'd', lipSync: false, characterIds: ['A'], costume: 'c', location: 'l', timeOfDay: 'dusk' };
    assert.equal(checkBasis(base), checkBasis({ ...base, timeOfDay: 'night', setting: null }));
    assert.notEqual(checkBasis(base), checkBasis({ ...base, setting: { light: 'one bulb' } }));
    assert.equal(staleIdeas({ about: 'Tolu kneels at the grave and sets down the plaque' }, { description: 'Tolu kneels by the grave, sets the plaque down slowly' }), false);
    assert.equal(staleIdeas({ about: 'Tolu kneels at the grave and sets down the plaque' }, { description: 'A crowded market wakes before sunrise' }), true);
  });
});

describe('face photo links', () => {
  const at = (shot: string) => `w/p/characters/c/identity/x-${shot}.jpg`;
  const identity: CharacterIdentity = { captureId: 'x', at: '', stills: ['front', 'left', 'right', 'waist', 'smile', 'belt', 'up'].map((shot) => ({ shot, label: shot, key: at(shot) })) };
  it('puts straight on, each side and waist up first, dropping older face photos', () => {
    const keys = withIdentity(identity, ['w/p/characters/c/old/identity/y-front.jpg', 'photo1.jpg', 'video-p0.jpg', 'photo2.jpg']);
    assert.deepEqual(keys, [at('front'), at('left'), at('right'), at('waist'), 'photo1.jpg', 'video-p0.jpg']);
    assert.deepEqual(withIdentity(null, [at('front'), 'photo1.jpg']), ['photo1.jpg']);
    assert.equal(isIdentityKey(at('front')), true);
    assert.equal(isIdentityKey('w/p/captures/1/part-0/a.jpg'), false);
  });
  it('adds the emotions after the singing stills, big note first', () => {
    assert.deepEqual(withIdentityExpressions(identity, ['w/p/captures/1/still.jpg']), ['w/p/captures/1/still.jpg', at('belt'), at('smile')]);
  });
  it('makes the straight-on photo the frontal image, then the singing still', () => {
    const keys = withIdentity(identity, ['photo1.jpg']);
    assert.deepEqual(identityImages({ name: 'A', keys, expressions: ['still.jpg'], captured: true }, 4, true), [at('front'), 'still.jpg', at('left'), at('right')]);
    assert.deepEqual(identityImages({ name: 'A', keys: ['photo1.jpg', 'photo2.jpg'], expressions: ['still.jpg'] }, 2, true), ['photo1.jpg', 'still.jpg']);
  });
});
