/**
 * Music video: the rules that change what gets filmed, pinned so a refactor can't quietly break them.
 * Run: pnpm test (Node's test runner through tsx; needs be/.env for the modules that read the config,
 * no database query is made).
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { absentCast, artistAbsent, impliedCast } from '../musicvideo/impliedCast.js';
import { mentioned, withoutAt } from '../musicvideo/setPick.js';
import { sceneStarts } from '../studio/assemble.js';
import { expensiveLine, adornmentAsked, GLOSSY, keyframePrompt, motionPrompt, negativePrompt, PROMPT_BUDGET, realLife, heritageLine, skinToneLine, type PromptInput } from '../studio/cinema.js';
import { partsThatFit, passes, runScriptLoop, samePlace, shareSeconds, whatFits, type LoopScene, type Review } from '../musicvideo/scriptLoop.js';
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
    for (const must of [/Fixed traits/, /Wardrobe, exactly as written/, /top crew/, /Production design/]) assert.match(text, must);
  });
  it('motion: within budget, wardrobe, movement and polish kept', () => {
    const text = motionPrompt(base);
    assert.ok(text.length <= PROMPT_BUDGET, `${text.length} chars`);
    for (const must of [/Same wardrobe/, /A real person caught on camera, at real-time speed/, /styling team/]) assert.match(text, must);
  });
});

describe('realism always reaches the video model', () => {
  const long = 'Streamz stands at the edge of the crowded compound at dusk, one hand on the rusted gate, and watches his uncles laugh over a table of drinks while a generator hums and a child drags a plastic chair past him; he breathes out, pulls his collar straight and takes one step in. '.repeat(3);
  const shot = (patch: Partial<PromptInput>): PromptInput =>
    ({
      aspect: '16:9', shot: 'dolly-in', scene: long, featuresSubject: true, lipSync: false, musicVideo: true, energy: 'wild', visual: 'human', hook: true,
      wardrobe: 'Streamz: oversized cream-and-black leather jacket, dark trousers, gold chain, wristwatch', venue: 'The family compound, dusk', place: 'Lagos, Nigeria; Nigerian cast',
      style: 'a song about the pain his extended family put him through after his father died', references: 'Take @Image1 as the start frame: same framing, place, light and wardrobe. @Element1 is Streamz; each keeps exactly the face, bone structure, skin tone and hair of their element in every frame.',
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
