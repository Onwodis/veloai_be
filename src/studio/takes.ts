/**
 * Generates one take of one scene:
 *
 *   KEYFRAME   creator in the scene: a photoreal still from their reference
 *              photos (identity + body frame lock), conformed to the aspect.
 *              Scene photo without the creator: that photo is the frame.
 *              Neither (aerial/b-roll): no keyframe, text-to-video.
 *   ANIMATING  image-to-video from the keyframe, or text-to-video.
 *              Music-video shots with cast use the reference model: keyframe
 *              as start frame + one identity element per character.
 *   LIPSYNC    music-video performance shots: isolated vocal stem of the exact
 *              slice of the song → lip sync (cut_off) → muxed over the master
 *              mix (see lipsync.ts).
 *   STORING    original-quality MP4 + poster to R2.
 *
 * Every fal.ai request handle is saved before waiting, so a restart resumes
 * the same request. Takes requested together share one token reservation,
 * settled once the last of them finishes, for the takes that succeeded.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg, probe } from '../media/ffmpeg.js';
import { deletePrefix, downloadToFile, headObject, keys, readUrl, uploadFile } from '../services/storage.service.js';
import { releaseSystem, settleSystem, touchReservation } from '../services/token.service.js';
import { logger } from '../utils/logger.js';
import { scriptTurnsAway } from './cinema.js';
import { ASPECTS, KINETIC_SHOTS, PERFORMANCE_SHOTS, keyframePrompt, lipSafeShot, motionPrompt, negativePrompt, performancePrompt, softDelivery, type Aspect, type PromptInput } from './cinema.js';
import { beatAlign } from './beatAlign.js';
import * as fal from './fal.js';
import { bestFrame, checkFilmed, checkFrame, filmFault, FILM_REFUSED, FRAME_REFUSED, frameFilmable } from './frameCheck.js';
import { frameReferences, frameRoom } from './frameReferences.js';
import { conformImage, downloadUrl, thumbnail } from './files.js';
import { HEADS, shapeFields, wrongShape } from './pictureShape.js';
import { isReactLipSync, lipSyncInput, muxMaster, REACT_MAX_SECONDS, vocalSlice, vocalStem } from './lipsync.js';
import { getStudioSettings, pickDuration, type StudioModel, type StudioSettings } from './settings.js';
import { json, sql, withSqlRetry } from './sql.js';
import { ACTIVE_TAKE, type TakeRow, type TakeSpec, type TakeStatus } from './types.js';
import { animationRequest, getVideoModelSettings, kineticModel, seedanceReferenceRequest, videoFamily, withAvoid, withModelPicks, type PricedModel } from './videoModels.js';
import { publishProgress } from '../realtime/events.js';
import { cutMotionClip, MOTION_CLIP_MAX } from '../musicvideo/vibe.js';
import { isIdentityKey } from '../musicvideo/identityKeys.js';

class Canceled extends Error {}

type CostSpec = Pick<TakeSpec, 'featuresSubject' | 'identityKeys' | 'identityElements' | 'musicVideo' | 'sceneKey' | 'lipSync' | 'music' | 'durationSec' | 'edit'>;

/**
 * Shots with a real person in them (a music video's cast, or the creator in any other project)
 * animate through the reference model: start frame + one identity element per person, so the face
 * is held by their real photos in every frame, not only in frame one. Everything else goes through
 * plain image- or text-to-video.
 */
function usesReferences(settings: StudioSettings, spec: Pick<TakeSpec, 'identityElements' | 'musicVideo'>): boolean {
  return Boolean(spec.identityElements?.length && settings.models.referenceVideo.enabled);
}

/**
 * Shots with the cast on Kling O1's reference model are filmed straight from the people's real pictures, with
 * no first frame redrawn by the image model: an edited picture in front of the video model is where faces,
 * bodies and skin drifted (the video copies it). A drawn first frame stays only as the fallback when the
 * engine refuses a request without one.
 */
export function realFilm(settings: StudioSettings, spec: Pick<TakeSpec, 'identityElements' | 'musicVideo' | 'featuresSubject' | 'edit'>): boolean {
  return Boolean(spec.featuresSubject && !spec.edit && usesReferences(settings, spec) && /kling-video\/o1\//.test(settings.models.referenceVideo.endpoint));
}

/** The engine turned the request itself down (not overloaded, not out of credit). */
const requestRefused = (error: unknown): boolean => error instanceof fal.FalError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.kind !== 'balance';

type IdentityElement = NonNullable<TakeSpec['identityElements']>[number];

/**
 * A person's identity images for a video model: their real photos, best first. On a singing shot
 * one still of them singing, taken from a video the artist uploaded of them, takes the last photo's
 * place: real footage of the same face mid-song, so the model learns how THEIR brows, eyes, cheeks
 * and mouth move instead of inventing a generic singer. Never a generated frame.
 */
export function identityImages(person: IdentityElement, count: number, singing: boolean): string[] {
  const still = singing ? person.expressions?.[0] : undefined;
  // Their straight-on face photo (identityCapture.ts) is always the frontal image: sharp, real, taken for this.
  const lead = person.keys.slice(0, 1).filter(isIdentityKey);
  if (lead.length) return [...new Set([...lead, ...(still ? [still] : []), ...person.keys])].slice(0, count);
  // A performance capture leads: their real face singing these words is the frontal image, then the rest.
  if (person.captured) {
    const ordered = [...new Set([...(still ? [still] : []), ...person.keys])].slice(0, count);
    // One casting photo stays whenever there is room (styling and hair); the capture keeps the lead.
    const photo = person.keys.find((key) => !key.includes('/capture/'));
    return count >= 2 && photo && !ordered.includes(photo) ? [...ordered.slice(0, count - 1), photo] : ordered;
  }
  const photos = person.keys.slice(0, count);
  return still && photos.length >= 2 ? [...photos.slice(0, -1), still] : photos;
}

function animationModel(settings: StudioSettings, spec: CostSpec, hasFrame: boolean): StudioModel {
  if (!hasFrame && !realFilm(settings, spec)) return settings.models.textToVideo;
  return usesReferences(settings, spec) ? settings.models.referenceVideo : settings.models.imageToVideo;
}

/** Reference models refuse photos under 300 px a side; smaller ones are upscaled to this short side. */
const REFERENCE_MIN_SIDE = 300;
const REFERENCE_UPSCALE_SIDE = 640;
const referenceChecked = new Map<string, string>();

/**
 * A character photo as a reference the video model accepts. A photo under 300 px on a side (a small
 * upload or crop) is upscaled once and kept beside the original (`<key>.ref.jpg`), so the take is
 * not refused with "Image dimensions are too small". Any problem checking it falls back to the original.
 */
export async function referenceUrl(key: string): Promise<string> {
  const known = referenceChecked.get(key);
  if (known) return readUrl(known);
  const larger = `${key}.ref.jpg`;
  if (await headObject(larger).catch(() => null)) {
    referenceChecked.set(key, larger);
    return readUrl(larger);
  }
  const dir = await mkdtemp(join(tmpdir(), 'ref-'));
  try {
    const source = join(dir, 'source');
    await downloadToFile(key, source);
    const { width, height } = await probe(source);
    if (!width || !height || Math.min(width, height) >= REFERENCE_MIN_SIDE) {
      referenceChecked.set(key, key);
      return readUrl(key);
    }
    const output = join(dir, 'ref.jpg');
    const scale = width < height ? `${REFERENCE_UPSCALE_SIDE}:-2` : `-2:${REFERENCE_UPSCALE_SIDE}`;
    await ffmpeg(['-i', source, '-vf', `scale=${scale}:flags=lanczos,setsar=1`, '-frames:v', '1', '-q:v', '2', output]);
    await uploadFile(larger, output, 'image/jpeg');
    logger.info({ key, width, height }, 'reference photo under 300 px upscaled for the video model');
    referenceChecked.set(key, larger);
    return readUrl(larger);
  } catch (error) {
    logger.warn({ err: error, key }, 'reference photo size check failed; using the original');
    return readUrl(key);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Kling O1 reference-to-video: start frame + elements share a 7-image budget. */
const REFERENCE_IMAGE_LIMIT = 7;

/**
 * Request for the reference model. The keyframe is the exact first frame; each
 * character's photos are a separate identity reference, so faces are anchored to
 * the photos in every frame rather than only to frame one. The prompt names the
 * references and otherwise directs only light, place and camera.
 */
async function referenceRequest(
  model: StudioModel,
  input: { frameKey: string | null; elements: NonNullable<TakeSpec['identityElements']>; prompt: PromptInput; duration: string | null; aspect: Aspect; singing?: boolean },
): Promise<Record<string, unknown>> {
  /** null: filmed from the real pictures alone (realFilm). */
  const frameUrl = input.frameKey ? await readUrl(input.frameKey) : null;
  const aspectRatio = ASPECTS[input.aspect].model;
  const singing = Boolean(input.singing);
  if (/grok-imagine/.test(model.endpoint)) {
    // Grok reference mode: one flat list, tagged <IMAGE_n> in the prompt.
    const people = input.elements.slice(0, 3);
    const perPerson = Math.max(1, Math.floor((REFERENCE_IMAGE_LIMIT - 1) / people.length));
    const groups = people.map((person) => identityImages(person, perPerson, singing));
    const urls = [...(frameUrl ? [frameUrl] : []), ...(await Promise.all(groups.flat().map((key) => referenceUrl(key))))];
    let index = frameUrl ? 1 : 0;
    const named = people.map((person, i) => {
      const tags = groups[i]!.map(() => `<IMAGE_${index++}>`).join(' ');
      return `${person.name} is the person in ${tags}`;
    });
    const references = `${frameUrl ? '<IMAGE_0> is the opening frame: match its framing, place, light and wardrobe. ' : ''}${named.join('; ')}; their face, bone structure, skin tone and hair stay exactly as in those images in every frame.`;
    return {
      ...model.extra,
      // No negative prompt on Grok: the most important "avoid" items join the prompt.
      prompt: withAvoid(motionPrompt({ ...input.prompt, references }), negativePrompt(input.prompt.lipSync ?? false, { energy: input.prompt.energy, visual: input.prompt.visual, scene: input.prompt.scene, subject: input.prompt.featuresSubject, look: input.prompt.look, asked: `${input.prompt.wardrobe ?? ''} ${input.prompt.identity ?? ''}`, castPhotos: input.prompt.castPhotos })),
      reference_image_urls: urls,
      aspect_ratio: aspectRatio,
      ...(input.duration ? { duration: Math.max(1, Math.round(Number.parseFloat(input.duration))) } : {}),
    };
  }
  // Kling O1: @Image1 = start frame, @ElementN = character N (frontal + 1-3 references).
  const people = input.elements.slice(0, 3);
  const perPerson = Math.min(4, Math.max(2, Math.floor((REFERENCE_IMAGE_LIMIT - 1) / people.length)));
  const elements = await Promise.all(
    people.map(async (person) => {
      const [frontal, ...rest] = identityImages(person, perPerson, singing);
      const frontalUrl = await referenceUrl(frontal!);
      const others = await Promise.all(rest.map((key) => referenceUrl(key)));
      // The model needs at least one reference image besides the frontal one.
      return { frontal_image_url: frontalUrl, reference_image_urls: others.length ? others : [frontalUrl] };
    }),
  );
  const named = people.map((person, i) => `@Element${i + 1} is ${person.name}`).join('; ');
  const opening = frameUrl ? 'Take @Image1 as the start frame: same framing, place, light and wardrobe.' : 'Real camera footage of these real people: the place, light and wardrobe exactly as written below.';
  const references = `${opening} ${named}; each keeps exactly the face, bone structure, skin tone, hair, height, build and body proportions of their element in every frame: same age, beard and fullness, never younger, slimmer or taller${
    people.some((person) => person.captured)
      ? '. Their faces and expressions follow the frames of their real face first (the performance capture: the frontal image of their element), the photos only add styling and angles' +
          (singing ? ', and their face moves while singing exactly the way it does in those frames' : '')
      : singing && people.some((person) => person.expressions?.length)
        ? ', and their face moves while singing the way it does in their element’s singing still'
        : ''
  }.`;
  return {
    ...model.extra,
    prompt: motionPrompt({ ...input.prompt, references }),
    ...(frameUrl ? { image_urls: [frameUrl] } : {}),
    elements,
    aspect_ratio: aspectRatio,
    ...(input.duration ? { duration: input.duration } : {}),
  };
}

/** Continuations allowed after the first clip (so a 10 s model covers scenes up to ~40 s). */
const MAX_EXTENSIONS = 3;

/**
 * The clips a shot is made of. The first comes from the shot's model; when the scene is longer than
 * that model's longest clip, the shot is extended: each continuation starts from the previous
 * clip's last frame (image-to-video) until the scene is covered. Used for the price and the shoot.
 */
/**
 * The model a shot's continuations use. An identity-locked shot stays identity-locked: its
 * continuations go to the same reference model (start frame + each character's photos), so the
 * face can't drift after the first clip. Other shots continue with image-to-video.
 */
export function extensionModel(settings: StudioSettings, first: StudioModel): StudioModel {
  return first === settings.models.referenceVideo && first.enabled ? first : settings.models.imageToVideo;
}

/** Request for an audio-driven performance engine: the singer's image + their vocal in, the singing video out. */
function performanceRequest(model: StudioModel, input: { imageUrl: string; audioUrl: string; prompt: string; seconds: number }): Record<string, unknown> {
  const base = { image_url: input.imageUrl, audio_url: input.audioUrl, prompt: input.prompt };
  // OmniHuman 1.5: 1080p takes audio under 30 s, 720p under 60 s. The console's `extra` wins.
  if (/omnihuman/.test(model.endpoint)) return { ...base, resolution: input.seconds < 29.5 ? '1080p' : '720p', ...model.extra };
  return { ...base, ...model.extra };
}

export function shotPlan(settings: StudioSettings, first: StudioModel, sceneSeconds: number): { param: string | null; seconds: number }[] {
  const plan = [pickDuration(first, sceneSeconds)];
  let covered = plan[0]!.seconds;
  const extend = extensionModel(settings, first);
  while (extend.enabled && sceneSeconds - covered > 1 && plan.length <= MAX_EXTENSIONS) {
    const next = pickDuration(extend, sceneSeconds - covered);
    plan.push(next);
    covered += next.seconds;
  }
  return plan;
}

/** Tokens a take costs, given the settings (also used for the up-front estimate). */
export function takeCost(settings: StudioSettings, spec: CostSpec): number {
  const { models, costs } = settings;
  if (spec.edit) {
    const seconds = Math.ceil(spec.edit.seconds);
    return seconds * costs.videoEditPerSecond + (spec.lipSync && spec.music && models.lipSync.enabled ? seconds * costs.lipSyncPerSecond : 0);
  }
  const real = realFilm(settings, spec);
  const usesKeyframe = !real && spec.featuresSubject && spec.identityKeys.length > 0 && models.keyframe.enabled;
  // Every clip of the shot is priced, extensions included (the hold caps the charge, so it must cover them).
  return (usesKeyframe ? costs.keyframe : 0) + videoTokens(settings, spec, Boolean(usesKeyframe || spec.sceneKey || real)) + lipSyncTokens(settings, spec);
}

/** A model's price against the standard rate (a project's own model choice can cost more or less). */
const factorOf = (model: StudioModel): number => (model as PricedModel).priceFactor ?? 1;

/** Tokens for the shot's clips: the first from the shot's model, extensions from image-to-video, each at its model's price. */
function videoTokens(settings: StudioSettings, spec: CostSpec, hasFrame: boolean, only?: (index: number) => boolean): number {
  const first = animationModel(settings, spec, hasFrame);
  const weighted = shotPlan(settings, first, spec.durationSec).reduce(
    (sum, clip, index) => sum + (only && !only(index) ? 0 : clip.seconds * (index === 0 ? factorOf(first) : factorOf(extensionModel(settings, first)))),
    0,
  );
  return Math.ceil(weighted * settings.costs.videoPerSecond);
}

function lipSyncTokens(settings: StudioSettings, spec: CostSpec): number {
  return spec.lipSync && spec.music && settings.models.lipSync.enabled ? Math.ceil(spec.durationSec) * settings.costs.lipSyncPerSecond : 0;
}

/** Tokens for the fal.ai stages a take already completed (its saved outputs), never more than a full take. */
export function paidStagesCost(settings: StudioSettings, spec: TakeRow['spec'], outputs: TakeRow['outputs'] | null): number {
  if (!outputs) return 0;
  const { costs } = settings;
  if (spec.edit) {
    const seconds = Math.ceil(spec.edit.seconds);
    return (outputs['EDIT'] ? seconds * costs.videoEditPerSecond : 0) + (outputs['LIPSYNC'] ? seconds * costs.lipSyncPerSecond : 0);
  }
  const usesKeyframe = Boolean(outputs['KEYFRAME']);
  let total = usesKeyframe ? costs.keyframe : 0;
  // Only the clips fal.ai already rendered (first clip = ANIMATING, extensions = EXTEND_n), each at its model's price.
  total += videoTokens(settings, spec, Boolean(usesKeyframe || spec.sceneKey || realFilm(settings, spec)), (index) => Boolean(index === 0 ? outputs['ANIMATING'] : outputs[`EXTEND_${index}`]));
  if (outputs['LIPSYNC']) total += Math.ceil(spec.durationSec) * costs.lipSyncPerSecond;
  // A performance sung from the vocal is priced like a filmed + lip-synced shot.
  if (outputs['PERFORMANCE']) total += Math.ceil(spec.durationSec) * (costs.videoPerSecond + costs.lipSyncPerSecond);
  return Math.min(total, takeCost(settings, spec));
}

async function load(takeId: string): Promise<TakeRow | undefined> {
  const [row] = await withSqlRetry(() => sql<TakeRow[]>`SELECT * FROM studio_takes WHERE id = ${takeId}`);
  return row;
}

export async function runTake(takeId: string): Promise<void> {
  let take = await load(takeId);
  if (!take || !ACTIVE_TAKE.includes(take.status)) return;
  const { spec } = take;
  // The project's own video models (frozen in the spec when the take was asked for), else the defaults.
  const settings = withModelPicks(await getStudioSettings(), spec.modelPicks, await getVideoModelSettings());
  const { models } = settings;
  const size = ASPECTS[spec.aspect];
  const workDir = await mkdtemp(join(tmpdir(), `take-${takeId.slice(0, 8)}-`));
  const engines: string[] = [];
  let lastTouch = 0;

  const set = async (patch: Partial<Record<string, unknown>>): Promise<void> => {
    await withSqlRetry(() => sql`UPDATE studio_takes SET ${sql(patch as Record<string, never>)} WHERE id = ${takeId}`);
  };
  const emit = (status: string, detail?: string): void => {
    if (!take) return;
    publishProgress({ kind: 'studio', workspaceId: take.workspaceId, projectId: take.projectId, take: { id: takeId, sceneId: take.sceneId, status }, ...(detail ? { detail } : {}) });
  };
  const enter = async (status: TakeStatus): Promise<void> => {
    await check();
    await set({ status });
    emit(status);
  };
  const check = async (): Promise<void> => {
    const [row] = await withSqlRetry(() => sql<{ status: TakeStatus }[]>`SELECT status FROM studio_takes WHERE id = ${takeId}`);
    if (!row || row.status === 'CANCELED') throw new Canceled('Canceled');
    if (take?.reservationId && Date.now() - lastTouch > 60_000) {
      lastTouch = Date.now();
      await withSqlRetry(() => touchReservation(take!.reservationId!)).catch(() => undefined);
    }
  };
  /** Submits (or resumes) a fal.ai request for `stage` and returns its output. */
  const run = async (stage: string, endpoint: string, input: Record<string, unknown>): Promise<unknown> => {
    // Already paid for on an earlier attempt: reuse it, don't call fal.ai again.
    const saved = take?.outputs?.[stage];
    if (saved) {
      engines.push(`${stage.toLowerCase()}: reused saved result (not charged again)`);
      return saved;
    }
    let handle: fal.FalHandle;
    if (take?.falRequest?.stage === stage && take.falRequest.endpoint === endpoint) {
      handle = take.falRequest;
    } else {
      handle = await fal.submit(endpoint, input);
      await set({ falRequest: json({ stage, ...handle }) });
    }
    const started = Date.now();
    const result = await fal.wait(handle, { onTick: check }).catch(async (error: unknown) => {
      if (error instanceof Canceled) await fal.cancel(handle);
      // A passing provider problem (overload, timeout, 5xx): send the same request once more.
      if (fal.isTransient(error)) {
        engines.push(`${stage.toLowerCase()}: retried after a temporary engine error`);
        const again = await fal.submit(endpoint, input);
        await set({ falRequest: json({ stage, ...again }) });
        return fal.wait(again, { onTick: check }).catch(async (retryError: unknown) => {
          if (retryError instanceof Canceled) await fal.cancel(again);
          throw retryError;
        });
      }
      throw error;
    });
    // Saved the moment it arrives, before anything else can fail.
    const outputs = { ...(take?.outputs ?? {}), [stage]: result };
    await set({ falRequest: null, outputs: json(outputs) });
    if (take) {
      take.falRequest = null;
      take.outputs = outputs;
    }
    engines.push(`${stage.toLowerCase()}: ${endpoint} (${Math.round((Date.now() - started) / 1000)} s)`);
    return result;
  };

  const syncing = Boolean(spec.lipSync && spec.music && models.lipSync.enabled);
  const promptInput: PromptInput = {
    scene: spec.prompt || spec.description,
    // A lip-synced face must stay large and steady: a kinetic move becomes its face-safe form.
    shot: syncing ? lipSafeShot(spec.shot) : spec.shot,
    energy: spec.energy,
    hook: spec.hook,
    visual: spec.visual,
    style: spec.style,
    identity: spec.identityProfile,
    // Their photos set skin and features (the written traits never become a complexion description).
    castPhotos: Boolean(spec.featuresSubject && spec.identityKeys.length > 0),
    featuresSubject: spec.featuresSubject,
    aspect: spec.aspect,
    rhythm: spec.rhythm,
    place: spec.place,
    creative: spec.creative,
    musicVideo: spec.musicVideo,
    lipSync: syncing,
    lyric: spec.lyric,
    performance: spec.performance,
    lessons: spec.lessons,
    look: spec.look,
    flow: spec.flow,
    venue: spec.venue,
    wardrobe: spec.wardrobe,
    venueFixed: spec.venueFixed,
    expression: spec.expression,
    singing: syncing ? spec.singing : undefined,
    movement: spec.movement,
  };

  try {
    /* KEYFRAME ---------------------------------------------------------- */
    let frameKey = take.keyframeKey;
    // A first frame saved in the wrong shape (its head cut off to fit the film) is made again, never filmed.
    if (!spec.edit && wrongShape(take.outputs?.['KEYFRAME'], size.model) && !take.outputs?.['ANIMATING'] && !take.outputs?.['PERFORMANCE']) {
      take.outputs = Object.fromEntries(Object.entries(take.outputs ?? {}).filter(([stage]) => !stage.startsWith('KEYFRAME')));
      await set({ outputs: json(take.outputs), keyframeKey: null });
      frameKey = null;
    }
    // Cast shots filmed from the real pictures alone: no drawn first frame (unless an earlier attempt already fell back to one).
    const filmReal = realFilm(settings, spec) && !take.outputs?.['KEYFRAME'];
    if (filmReal) frameKey = null;
    // A first frame made by the keyframe model on an earlier (failed, never charged) attempt is
    // reused, not made again: it is charged once, when this take finishes.
    let usedKeyframeModel = Boolean(frameKey && take.outputs?.['KEYFRAME']);
    const drawFrame = async (): Promise<void> => {
    const current = take;
    if (current && !frameKey && !spec.edit) {
      const useIdentity = spec.featuresSubject && spec.identityKeys.length > 0 && models.keyframe.enabled;
      if (useIdentity || spec.sceneKey) {
        await enter('KEYFRAME');
        const raw = join(workDir, 'frame-raw');
        /** The finished picture, already in the film's shape. */
        let made: string | null = null;
        let refused: string | null = null;
        if (useIdentity && spec.likeness && !spec.sceneKey && models.likenessImage.enabled) {
          // The creator's trained identity model renders them exactly; conformed to the aspect below.
          const long = 1536;
          const ratio = size.width / size.height;
          const imageSize = ratio >= 1 ? { width: long, height: Math.round(long / ratio / 16) * 16 } : { width: Math.round(long * ratio / 16) * 16, height: long };
          const result = await run('KEYFRAME', models.likenessImage.endpoint, {
            ...models.likenessImage.extra,
            prompt: `${spec.likeness.triggerWord} person. ${keyframePrompt(promptInput)}`,
            loras: [{ path: await readUrl(spec.likeness.loraKey), scale: 1 }],
            image_size: imageSize,
          });
          await downloadUrl(fal.outputUrl(result, 'image'), raw);
          usedKeyframeModel = true;
        } else if (useIdentity) {
          // The scene's own reference (when the artist gave one) and the cast's real photos. Never an
          // earlier generated frame: rebuilding from one copies its rendering and drifts toward an AI look.
          const references = frameReferences(spec, { singing: syncing, room: frameRoom(models.keyframe.endpoint) });
          const urls = await Promise.all(references.keys.map((key) => readUrl(key)));
          const frame = await bestFrame({
            draw: async (attempt, corrections) => {
              const result = await run(attempt ? `KEYFRAME_${attempt + 1}` : 'KEYFRAME', models.keyframe.endpoint, {
                ...models.keyframe.extra,
                prompt: keyframePrompt({ ...promptInput, referenceGuide: references.guide, corrections }),
                image_urls: urls,
                ...shapeFields(models.keyframe.endpoint, size.model),
              });
              await downloadUrl(fal.outputUrl(result, 'image'), `${raw}-${attempt}`);
              // Fitted to the film first: what is checked is exactly what is filmed.
              const file = join(workDir, `frame-${attempt}.png`);
              await conformImage(`${raw}-${attempt}`, file, size.width, size.height, HEADS);
              return file;
            },
            look: async (file) => {
              await check();
              return checkFrame(file, spec, references.people);
            },
            drawn: Boolean(spec.visual && spec.visual !== 'human'),
            stopped: (error) => error instanceof Canceled,
          });
          made = frame.file;
          if (frame.verdict) {
            engines.push(`first frame checked: face ${frame.verdict.person}/10, outfit ${frame.verdict.wardrobe}/10, real ${frame.verdict.real}/10${frame.made > 1 ? ` (best of ${frame.made})` : ''}`);
            // Everything after this frame costs the whole take: somebody else's face is never filmed on the artist's tokens.
            if (!frameFilmable(frame.verdict, Boolean(spec.visual && spec.visual !== 'human'))) {
              const why = frame.verdict.person < 7 ? `face ${frame.verdict.person}/10` : `it looks generated (${frame.verdict.real}/10)`;
              refused = `${FRAME_REFUSED} ${references.people.map((person) => person.name).join(' and ')} closely enough after ${frame.made} tries (${why}${frame.verdict.problems.length ? `: ${frame.verdict.problems.slice(0, 2).join('; ')}` : ''}), so it was not filmed and nothing was charged. Add 3 or more clear, sharp, front-facing photos in Characters (stills from a video blur the face) and generate again, or press Resume to film it from this frame anyway.`;
            }
          }
          usedKeyframeModel = true;
        } else {
          await downloadToFile(spec.sceneKey!, raw);
        }
        const framed = made ?? join(workDir, 'frame.png');
        // (A photo the artist gave for a scene with people in it keeps their heads too.)
        if (!made) await conformImage(raw, framed, size.width, size.height, spec.featuresSubject ? HEADS : 0.5);
        frameKey = keys.studioTake(current.workspaceId, current.projectId, takeId, usedKeyframeModel ? 'keyframe.png' : 'frame.png');
        await uploadFile(frameKey, framed, 'image/png');
        await set({ keyframeKey: frameKey });
        if (refused) throw new Error(refused);
      }
    }
    };
    if (!filmReal) await drawFrame();

    /**
     * The shot's isolated vocal, `seconds` long (silent between sung lines), uploaded for an engine:
     * used as Seedance's @Audio1 before animating and by the lip-sync pass after. The song and the
     * stem are fetched once per take.
     */
    let voiceSource: { song: string; source: string; isolated: boolean } | null = null;
    const owner = { workspaceId: take.workspaceId, projectId: take.projectId };
    const vocalFor = async (seconds: number, soft = softDelivery(promptInput)): Promise<{ key: string; song: string }> => {
      const music = spec.music!;
      if (!voiceSource) {
        // Isolated vocals (cached per mix), so only the voice drives the mouth.
        const song = join(workDir, 'song');
        await downloadToFile(music.key, song);
        const stem = await vocalStem(music.key, models.vocalStem, run, workDir);
        let source = song;
        if (stem) {
          source = join(workDir, 'stem.wav');
          await downloadToFile(stem.key, source);
          engines.push(`vocals: ${stem.reused ? 'cached stem' : models.vocalStem.endpoint}`);
        } else {
          engines.push('vocals: stem unavailable, band-passed mix');
        }
        voiceSource = { song, source, isolated: Boolean(stem) };
      }
      // Hums, low choruses and cool lines are sung softly: small mouth, no forced shapes.
      const slice = join(workDir, `slice-${Math.round(seconds * 1000)}.wav`);
      await vocalSlice({ source: voiceSource.source, isolated: voiceSource.isolated, start: music.start, seconds, vocals: music.vocals, out: slice, soft });
      const key = keys.studioTake(owner.workspaceId, owner.projectId, takeId, 'audio.wav');
      await uploadFile(key, slice, 'audio/wav');
      return { key, song: voiceSource.song };
    };
    /** The mix under a groove shot (dancing, vibing, playing), so an engine that takes audio moves to THIS song. */
    /** The cast member's real vibe recording at this shot's song time, cut and hosted for the model (movement only). */
    const motionFor = async (ref: NonNullable<TakeSpec['motionRef']>, seconds: number): Promise<{ url: string; name: string } | null> => {
      const length = Math.min(ref.seconds, seconds, MOTION_CLIP_MAX);
      if (length < 2) return null;
      const source = join(workDir, 'vibe-source');
      await downloadToFile(ref.key, source);
      const clip = join(workDir, 'motion.mp4');
      await cutMotionClip(source, ref.from, length, clip);
      const key = keys.studioTake(owner.workspaceId, owner.projectId, takeId, 'motion.mp4');
      await uploadFile(key, clip, 'video/mp4');
      return { url: await readUrl(key), name: ref.name };
    };
    const grooveFor = async (seconds: number): Promise<string> => {
      const groove = spec.groove!;
      const song = join(workDir, 'groove-song');
      await downloadToFile(groove.key, song);
      const slice = join(workDir, `groove-${Math.round(seconds * 1000)}.m4a`);
      await ffmpeg(['-ss', groove.start.toFixed(3), '-t', seconds.toFixed(3), '-i', song, '-vn', '-ac', '2', '-ar', '44100', '-c:a', 'aac', '-b:a', '192k', slice]);
      const key = keys.studioTake(owner.workspaceId, owner.projectId, takeId, 'audio.m4a');
      await uploadFile(key, slice, 'audio/mp4');
      return readUrl(key);
    };
    /** The video model was given the vocal itself (Seedance 2.x @Audio1). */
    let nativeVocal = false;
    /** The model that animated the shot (its price factor is charged). */
    let animatedWith: StudioModel | null = null;
    /** The shot was extended past the model's longest clip (continuations from the last frame). */
    let extended = false;

    let duration: { param: string | null; seconds: number } = { param: null, seconds: spec.durationSec };
    let videoUrl = '';

    /* PERFORMANCE: a solo singer's face-safe shot, sung FROM their vocal ------------------
     * The audio-driven engine animates the keyframe to the isolated vocal itself: mouth, jaw,
     * breath, head and expression all come from the voice (the most exact lip sync there is).
     * Anything that goes wrong falls back to filming the shot and lip-syncing it. */
    let performed: string | null = null;
    const solo = (spec.identityElements?.length ?? 0) <= 1;
    if (!spec.edit && syncing && frameKey && spec.music && spec.performanceEngine !== 'filmed' && models.performance.enabled && solo && PERFORMANCE_SHOTS.has(promptInput.shot) && spec.durationSec + 1 < 59) {
      await enter('ANIMATING');
      // A second past the scene: footage for the blend into the next shot (the cut itself stays put).
      const seconds = Math.ceil((spec.durationSec + 1) * 10) / 10;
      try {
        const { key: audioKey, song } = await vocalFor(seconds, softDelivery(promptInput));
        const result = await run(
          'PERFORMANCE',
          models.performance.endpoint,
          performanceRequest(models.performance, { imageUrl: await readUrl(frameKey), audioUrl: await readUrl(audioKey), prompt: performancePrompt(promptInput), seconds }),
        );
        const raw = join(workDir, 'performance.mp4');
        await downloadUrl(fal.outputUrl(result, 'video'), raw);
        const file = join(workDir, 'take.mp4');
        // The sung picture over the same slice of the full mix (not the acapella it was driven by).
        await muxMaster({ video: raw, song, start: spec.music.start, seconds: (await probe(raw)).durationSec || seconds, out: file });
        performed = file;
        animatedWith = models.performance;
        // Priced on the scene (the extra second is a handle for the blend, not extra film).
        duration = { param: null, seconds: spec.durationSec };
        engines.push(`performance: sung from the vocal (${models.performance.endpoint}): mouth, breath, head and expression driven by the voice`);
      } catch (error) {
        if (error instanceof Canceled) throw error;
        logger.warn({ err: error, takeId }, 'performance engine failed; filming the shot and lip-syncing it instead');
        engines.push(`performance engine unavailable (${(error instanceof Error ? error.message : String(error)).slice(0, 120)}): filmed and lip-synced instead`);
      }
    }

    /* ANIMATING (or EDIT for post-processing) --------------------------- */
    if (!performed) await enter('ANIMATING');
    if (performed) {
      // Sung already: nothing to film.
    } else if (spec.edit) {
      // Post-processing: the edit model reworks the finished take, keeping its motion.
      if (!models.videoEdit.enabled) throw new Error('Video post-processing is switched off in the console.');
      duration = { param: null, seconds: spec.edit.seconds };
      const references = await Promise.all(spec.edit.referenceKeys.slice(0, 4).map((key) => readUrl(key)));
      const result = await run('EDIT', models.videoEdit.endpoint, {
        ...models.videoEdit.extra,
        prompt: spec.edit.instruction,
        video_url: await readUrl(spec.edit.sourceVideoKey),
        ...(references.length ? { image_urls: references } : {}),
      });
      videoUrl = fal.outputUrl(result, 'video');
    } else {
      // Kinetic camera shots (FPV, orbits, whip pans…) can go to the model the admin routes them to:
      // the best camera model films the camera shots, the best identity / lip-sync model the rest.
      // A model the user chose for this project is respected: their pick is never re-routed.
      const userPicked = Boolean(spec.modelPicks?.[frameKey ? 'imageToVideo' : 'textToVideo']);
      // A shot with the cast in it (identity photos) stays on the identity model: the camera model animates
      // from the first frame alone and the face drifts away from the person. The move is still in the prompt.
      const withCast = Boolean(spec.featuresSubject && (spec.identityElements?.length ?? 0) > 0);
      const routed = !syncing && !userPicked && !withCast && KINETIC_SHOTS.has(promptInput.shot) ? await kineticModel(Boolean(frameKey)) : null;
      const model = routed ?? animationModel(settings, spec, Boolean(frameKey));
      animatedWith = model;
      if (routed) engines.push(`camera shot routed to ${routed.endpoint}`);
      if (!model.enabled) throw new Error(`The ${frameKey ? 'image' : 'text'}-to-video model is switched off in the console.`);
      duration = pickDuration(model, spec.durationSec);
      let input: Record<string, unknown>;
      if (frameKey && model === models.referenceVideo && spec.identityElements?.length && videoFamily(model.endpoint) === 'seedance2') {
        // Seedance 2.x: start frame + identity photos as @Image tags, and on a lip-synced shot the
        // shot's isolated vocal as @Audio1, so the model animates the singer to the song itself.
        const vocal = spec.lipSync && spec.music ? await vocalFor(duration.seconds) : null;
        // Not sung but danced / played / vibed: the music itself goes in, so moves land on this song's beats.
        const grooveUrl = !vocal && spec.groove ? await grooveFor(duration.seconds).catch(() => null) : null;
        if (grooveUrl) engines.push(`groove: the music under the shot as @Audio1 (${spec.groove!.kind})`);
        // Their own vibe recording at this moment of the song: the body moves like theirs.
        const motion = spec.motionRef
          ? await motionFor(spec.motionRef, duration.seconds).catch((error: unknown) => {
              logger.warn({ err: error, takeId }, 'motion reference not cut; filming from the written movement');
              return null;
            })
          : null;
        if (motion) engines.push(`motion: ${motion.name}'s own vibe recording at this moment of the song as @Video1 (body movement only)`);
        const elements = spec.identityElements;
        input = seedanceReferenceRequest(model, {
          frameUrl: await readUrl(frameKey),
          people: await Promise.all(elements.map(async (person) => ({ name: person.name, urls: await Promise.all(identityImages(person, 3, syncing).map((key) => referenceUrl(key))) }))),
          prompt: (references) => motionPrompt({ ...promptInput, references }),
          negative: negativePrompt(promptInput.lipSync ?? false, { energy: spec.energy, visual: spec.visual, subject: promptInput.featuresSubject, scene: promptInput.scene, look: spec.look, asked: `${promptInput.wardrobe ?? ''} ${promptInput.identity ?? ''}`, castPhotos: promptInput.castPhotos }),
          duration: duration.param,
          aspect: ASPECTS[spec.aspect].model,
          vocalUrl: vocal ? await readUrl(vocal.key) : null,
          grooveUrl,
          motion,
          singer: elements[0]?.name ?? null,
        });
        nativeVocal = Boolean(vocal);
        engines.push(`identity: ${elements.length} reference(s)${vocal ? ' + the vocal as @Audio1 (native lip sync)' : ''}`);
      } else if (!frameKey && filmReal && model === models.referenceVideo && spec.identityElements?.length) {
        input = await referenceRequest(model, { frameKey: null, elements: spec.identityElements, prompt: promptInput, duration: duration.param, aspect: spec.aspect, singing: syncing });
        engines.push(`identity: filmed from ${spec.identityElements.length === 1 ? 'their' : 'the cast’s'} real pictures only (no redrawn first frame)`);
      } else if (frameKey && model === models.referenceVideo && spec.identityElements?.length) {
        input = await referenceRequest(model, { frameKey, elements: spec.identityElements, prompt: promptInput, duration: duration.param, aspect: spec.aspect, singing: syncing });
        engines.push(`identity: ${spec.identityElements.length} reference element(s)${syncing && spec.identityElements.some((person) => person.expressions?.length) ? ' + singing stills from their own videos' : ''}`);
      } else {
        input = animationRequest(model, {
          prompt: motionPrompt(promptInput),
          negative: negativePrompt(promptInput.lipSync ?? false, { energy: spec.energy, visual: spec.visual, subject: promptInput.featuresSubject, scene: promptInput.scene, look: spec.look, asked: `${promptInput.wardrobe ?? ''} ${promptInput.identity ?? ''}`, castPhotos: promptInput.castPhotos }),
          duration: duration.param,
          imageUrl: frameKey ? await readUrl(frameKey) : null,
          aspect: size.model,
        });
      }
      const animate = input;
      videoUrl = fal.outputUrl(
        await run('ANIMATING', model.endpoint, animate).catch(async (error: unknown) => {
          // The engine wants a start frame after all: one is drawn from the real photos (and checked), then filmed.
          if (!frameKey && filmReal && spec.identityElements?.length && requestRefused(error)) {
            logger.warn({ err: error, takeId }, 'reference model refused a shot without a start frame; drawing one');
            engines.push('the engine needs a start frame: one was drawn from the real photos and checked');
            if (take) take.falRequest = null;
            await set({ falRequest: null });
            await drawFrame();
            if (!frameKey) throw error;
            await enter('ANIMATING');
            return run('ANIMATING', model.endpoint, await referenceRequest(model, { frameKey, elements: spec.identityElements, prompt: promptInput, duration: duration.param, aspect: spec.aspect, singing: syncing }));
          }
          // The engine refused the motion reference: filmed without it (the written movement stays).
          if (error instanceof Canceled || !('video_urls' in animate)) throw error;
          logger.warn({ err: error, takeId }, 'motion reference refused; filming without it');
          engines.push('motion reference refused by the engine: filmed from the written movement');
          const { video_urls: _motion, ...rest } = animate;
          return run('ANIMATING_PLAIN', model.endpoint, { ...rest, prompt: String(rest['prompt'] ?? '').replace(/@Video1 is [^@]*?light\.\s?/, '') });
        }),
        'video',
      );

      /* EXTENDING: the scene is longer than the model's longest clip ------ */
      const plan = shotPlan(settings, model, spec.durationSec);
      if (plan.length > 1) {
        const segments = [join(workDir, 'segment-0.mp4')];
        await downloadUrl(videoUrl, segments[0]!);
        let covered = (await probe(segments[0]!)).durationSec || duration.seconds;
        // Identity-locked shots continue identity-locked (the same reference model, each character's photos).
        const extendModel = extensionModel(settings, model);
        const locked = extendModel === models.referenceVideo && Boolean(spec.identityElements?.length);
        if (locked) engines.push('continuations identity-locked (the same reference photos in every part)');
        const continuation =
          ' This shot continues from the given frame with no cut: the same people in the same clothes, the same place and light, the camera keeps moving the same way. The action described above has ALREADY happened: show only what follows from it, never the same gesture or move again.';
        const negative = negativePrompt(promptInput.lipSync ?? false, { energy: spec.energy, visual: spec.visual, subject: promptInput.featuresSubject, scene: promptInput.scene, look: spec.look, asked: `${promptInput.wardrobe ?? ''} ${promptInput.identity ?? ''}`, castPhotos: promptInput.castPhotos });
        for (let index = 1; index < plan.length && spec.durationSec - covered > 1; index += 1) {
          const lastFrame = join(workDir, `last-${index}.png`);
          await ffmpeg(['-y', '-sseof', '-0.08', '-i', segments[index - 1]!, '-frames:v', '1', '-q:v', '2', lastFrame]);
          const frameKey = `${keys.studio(take.workspaceId, take.projectId)}/takes/${takeId}/extend-${index}.png`;
          await uploadFile(frameKey, lastFrame, 'image/png');
          const clip = plan[index]!;
          const elements = spec.identityElements ?? [];
          const request = !locked
            ? animationRequest(extendModel, { prompt: `${motionPrompt(promptInput)}${continuation}`, negative, duration: clip.param, imageUrl: await readUrl(frameKey), aspect: size.model })
            : videoFamily(extendModel.endpoint) === 'seedance2'
              ? seedanceReferenceRequest(extendModel, {
                  frameUrl: await readUrl(frameKey),
                  people: await Promise.all(elements.map(async (person) => ({ name: person.name, urls: await Promise.all(identityImages(person, 3, syncing).map((key) => referenceUrl(key))) }))),
                  prompt: (references) => `${motionPrompt({ ...promptInput, references })}${continuation}`,
                  negative,
                  duration: clip.param,
                  aspect: ASPECTS[spec.aspect].model,
                  vocalUrl: null,
                  grooveUrl: null,
                  singer: elements[0]?.name ?? null,
                })
              : await referenceRequest(extendModel, { frameKey, elements, prompt: { ...promptInput, scene: `${promptInput.scene}${continuation}` }, duration: clip.param, aspect: spec.aspect, singing: syncing });
          const result = await run(`EXTEND_${index}`, extendModel.endpoint, request);
          const segment = join(workDir, `segment-${index}.mp4`);
          await downloadUrl(fal.outputUrl(result, 'video'), segment);
          segments.push(segment);
          covered += (await probe(segment)).durationSec || clip.seconds;
        }
        // Joined into one continuous clip (re-encoded to one format; the first frame of each continuation repeats the last frame before it, so it is skipped).
        const joined = join(workDir, 'extended.mp4');
        const inputs = segments.flatMap((file) => ['-i', file]);
        const parts = segments.map((_, index) => `[${index}:v]${index ? 'trim=start_frame=1,' : ''}scale=${size.width}:${size.height}:force_original_aspect_ratio=increase,crop=${size.width}:${size.height},fps=30,setsar=1,setpts=PTS-STARTPTS[v${index}]`);
        await ffmpeg(['-y', ...inputs, '-filter_complex', `${parts.join(';')};${segments.map((_, index) => `[v${index}]`).join('')}concat=n=${segments.length}:v=1:a=0[out]`, '-map', '[out]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', joined]);
        const joinedKey = `${keys.studio(take.workspaceId, take.projectId)}/takes/${takeId}/extended.mp4`;
        await uploadFile(joinedKey, joined, 'video/mp4');
        videoUrl = await readUrl(joinedKey);
        duration = { param: null, seconds: covered };
        extended = true;
        engines.push(`extended to ${covered.toFixed(1)} s in ${segments.length} continuous parts`);
      }
    }

    /* CHECKED: the filmed clip against their real photos, before lip sync and before any charge ---- */
    if (!performed && !spec.edit && spec.featuresSubject && spec.identityElements?.length && videoUrl) {
      const clip = join(workDir, 'filmed.mp4');
      await downloadUrl(videoUrl, clip);
      const people = spec.identityElements.slice(0, 3).map((person) => ({ name: person.name, keys: identityImages(person, 3, false) }));
      const filmed = await checkFilmed(clip, spec, people, workDir);
      if (filmed) {
        engines.push(`video checked: face ${filmed.person}/10, body ${filmed.build}/10, real ${filmed.real}/10${filmed.facesAway ? ', turns away' : ''}`);
        // A singer always faces the camera; anyone else unless the script itself turns them away.
        const mustFace = Boolean(spec.lipSync) || !scriptTurnsAway(spec.prompt || spec.description);
        const fault = filmFault(filmed, { mustFace, drawn: Boolean(spec.visual && spec.visual !== 'human') });
        if (fault) {
          // Not kept for a retry: generating again films a new clip.
          if (take) {
            take.outputs = Object.fromEntries(Object.entries(take.outputs ?? {}).filter(([stage]) => !/^(ANIMATING|EXTEND)/.test(stage)));
            await set({ outputs: json(take.outputs) });
          }
          throw new Error(`${FILM_REFUSED} ${fault}${filmed.problems.length ? ` (${filmed.problems.slice(0, 2).join('; ')})` : ''}. It was not lip-synced and nothing was charged. Generate again; if it keeps happening, make the script one simple action facing the camera or add sharper front photos.`);
        }
      }
    }

    /* LIPSYNC ----------------------------------------------------------- */
    let lipSynced = false;
    /** Set when the take's final file is already on disk (lip-synced + muxed). */
    let finalFile: string | null = null;
    const trustNative = nativeVocal && !extended && (await getVideoModelSettings()).nativeLipSync === 'native';
    if (performed) {
      // Sung from the vocal already, over the master mix: the lip sync is in the performance itself.
      finalFile = performed;
      lipSynced = true;
    } else if (spec.lipSync && spec.music && trustNative) {
      // The video model already sang to the vocal (Seedance @Audio1) and the admin trusts it:
      // no lip-sync pass, just the mastered mix under the picture.
      await enter('LIPSYNC');
      const base = join(workDir, 'base.mp4');
      await downloadUrl(videoUrl, base);
      const seconds = (await probe(base)).durationSec || duration.seconds;
      const song = join(workDir, 'song');
      await downloadToFile(spec.music.key, song);
      finalFile = join(workDir, 'take.mp4');
      await muxMaster({ video: base, song, start: spec.music.start, seconds, out: finalFile });
      engines.push('lip sync: native (the video model, no separate pass)');
    } else if (spec.lipSync && spec.music && models.lipSync.enabled) {
      await enter('LIPSYNC');
      const music = spec.music;
      // The base clip's real length (models render 5.04 s for "5"): the audio is cut to exactly this.
      const base = join(workDir, 'base.mp4');
      await downloadUrl(videoUrl, base);
      const seconds = (await probe(base)).durationSec || duration.seconds;
      // Music-video performance shots use the expressive model (face moves with the emotion);
      // it takes ≤ 15 s, so longer clips (and other takes) use the standard one.
      const expressive = spec.musicVideo && models.lipSyncExpressive.enabled && seconds <= REACT_MAX_SECONDS;
      const syncModel = expressive ? models.lipSyncExpressive : models.lipSync;
      if (isReactLipSync(syncModel.endpoint) && seconds > REACT_MAX_SECONDS) throw new Error(`react-1 lip sync takes clips up to ${REACT_MAX_SECONDS} s; this one is ${seconds.toFixed(1)} s.`);

      // 1-2. The isolated vocal under this shot, exactly as long as the clip, silent between sung lines.
      const soft = softDelivery(promptInput);
      const { key: audioKey, song } = await vocalFor(seconds, soft);
      if (nativeVocal) engines.push('lip sync: refined over the native sync');

      // 3. Lip sync, frame-exact (cut_off); expressive: the scene's emotion + intensity.
      const synced = await run('LIPSYNC', syncModel.endpoint, lipSyncInput(syncModel, videoUrl, await readUrl(audioKey), spec.performance, soft));
      if (expressive) engines.push(`performance: ${spec.performance?.emotion ?? 'neutral'} · intensity ${soft ? '1 (soft passage)' : (spec.performance?.intensity ?? 2)}`);
      const syncedFile = join(workDir, 'synced.mp4');
      await downloadUrl(fal.outputUrl(synced, 'video'), syncedFile);

      // 4. The synced picture over the mastered stereo mix (not the acapella the model heard).
      finalFile = join(workDir, 'take.mp4');
      await muxMaster({ video: syncedFile, song, start: music.start, seconds: (await probe(syncedFile)).durationSec || seconds, out: finalFile });
      lipSynced = true;
    }

    /* STORING ----------------------------------------------------------- */
    await enter('STORING');
    const video = finalFile ?? join(workDir, 'take.mp4');
    const thumb = join(workDir, 'thumb.jpg');
    if (!finalFile) await downloadUrl(videoUrl, video);
    const media = await probe(video);
    // Every music-video shot that isn't lip-synced (dance, instruments, story, camera moves): start the
    // scene where the clip's movement lands on the song's beats (a trim-in of up to 0.6 s; nothing
    // changes unless clearly better), so motion and cuts ride the music.
    const align =
      !lipSynced && !spec.edit && spec.musicVideo && (spec.rhythm?.hits?.length ?? 0) >= 3
        ? await beatAlign({ video, sceneSeconds: spec.durationSec, beats: spec.rhythm!.hits!, downbeats: spec.rhythm?.bars })
        : null;
    if (align) {
      engines.push(`beat-aligned: starts ${align.trimIn.toFixed(2)} s in (${Math.round(align.gain * 100)}% more movement on the beat)`);
      await withSqlRetry(() => sql`UPDATE studio_takes SET spec = spec || ${json({ align })} WHERE id = ${takeId}`);
    }
    await thumbnail(video, thumb, Math.min(1, media.durationSec / 3));
    const videoKey = keys.studioTake(take.workspaceId, take.projectId, takeId, 'video.mp4');
    const thumbKey = keys.studioTake(take.workspaceId, take.projectId, takeId, 'thumb.jpg');
    await Promise.all([uploadFile(videoKey, video, 'video/mp4'), uploadFile(thumbKey, thumb, 'image/jpeg')]);
    // Stopped while uploading: honour it (READY would overwrite CANCELED).
    await check();

    const { costs } = settings;
    const cost =
      (usedKeyframeModel ? costs.keyframe : 0) +
      (spec.edit ? Math.ceil(duration.seconds) * costs.videoEditPerSecond : Math.ceil(Math.ceil(duration.seconds) * costs.videoPerSecond * (animatedWith ? factorOf(animatedWith) : 1))) +
      (lipSynced ? Math.ceil(duration.seconds) * costs.lipSyncPerSecond : 0);
    await set({
      status: 'READY',
      videoKey,
      thumbKey,
      durationSec: media.durationSec,
      cost,
      engine: engines.join(' · ').slice(0, 300),
      error: null,
      finishedAt: new Date(),
    });
    emit('READY');
    logger.info({ takeId, cost, seconds: media.durationSec, size: (await stat(video)).size }, 'studio take ready');
  } catch (error) {
    const canceled = error instanceof Canceled;
    const message = error instanceof Error ? error.message : String(error);
    if (!canceled) logger.error({ err: error, takeId }, 'studio take failed');
    emit(canceled ? 'CANCELED' : 'FAILED', canceled ? undefined : message.slice(0, 200));
    await set({ status: canceled ? 'CANCELED' : 'FAILED', error: canceled ? null : message.slice(0, 990), engine: engines.join(' · ').slice(0, 300) || null, finishedAt: new Date() }).catch(
      (writeError: unknown) => logger.error({ err: writeError, takeId }, 'could not record the failed take'),
    );
    // Stopped (or its scene deleted): nothing will ever show these files, so they leave the bucket.
    // Failed takes keep theirs: Resume reuses the stages already paid for.
    if (canceled && take) {
      await deletePrefix(`${keys.studio(take.workspaceId, take.projectId)}/takes/${takeId}/`).catch((deleteError: unknown) =>
        logger.warn({ err: deleteError, takeId }, 'canceled take files not deleted'),
      );
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }

  take = await load(takeId);
  if (take?.reservationId) await settleBatch(take.reservationId, take.workspaceId).catch((error: unknown) => logger.error({ err: error, takeId }, 'take batch settlement failed'));
  // Music video "I trust your judgement": pick + approve the shot, master when the last one lands.
  if (take?.spec.kind === 'MUSIC_VIDEO') {
    await import('../musicvideo/service.js')
      .then((director) => director.onTakeFinished(takeId))
      .catch((error: unknown) => logger.error({ err: error, takeId }, 'music video auto-shoot step failed'));
  } else if (take?.status === 'READY') {
    // Commercials: VeloBot checks every finished ad shot in the background.
    const [project] = await sql<{ kind: string }[]>`SELECT kind FROM studio_projects WHERE id = ${take.projectId}`;
    if (project?.kind === 'COMMERCIAL') void import('../commercials/review.js').then((review) => review.reviewAdTake(takeId)).catch(() => undefined);
  }
}

/**
 * Once every take sharing a reservation has finished, charges the ones that
 * succeeded (one ledger entry) or releases the hold. The UPDATE … RETURNING
 * claim makes this run exactly once even when takes finish together.
 */
export async function settleBatch(reservationId: string, workspaceId: string): Promise<void> {
  const rows = await withSqlRetry(() => sql<{ status: TakeStatus }[]>`SELECT status FROM studio_takes WHERE reservation_id = ${reservationId}`);
  if (rows.some((row) => ACTIVE_TAKE.includes(row.status))) return;
  const claimed = await withSqlRetry(
    () => sql<{ projectId: string; status: TakeStatus; cost: number; spec: TakeRow['spec']; outputs: TakeRow['outputs'] | null }[]>`
      UPDATE studio_takes SET settled = true WHERE reservation_id = ${reservationId} AND settled = false RETURNING project_id, status, cost, spec, outputs`,
  );
  if (claimed.length === 0) return;
  const [settings, vms] = await Promise.all([getStudioSettings(), getVideoModelSettings()]);
  const ready = claimed.filter((row) => row.status === 'READY');
  // Stopped by the user after fal.ai already rendered something: those stages were paid
  // for, so they are charged. Failed takes stay free (they can be resumed at no fal cost).
  const canceled = claimed.map((row) => (row.status === 'CANCELED' ? paidStagesCost(withModelPicks(settings, row.spec.modelPicks, vms), row.spec, row.outputs) : 0));
  const charge = ready.reduce((sum, row) => sum + row.cost, 0) + canceled.reduce((sum, value) => sum + value, 0);
  const projectId = claimed[0]!.projectId;
  if (charge === 0) {
    await releaseSystem(reservationId, workspaceId).catch(() => undefined);
    return;
  }
  const [project] = await sql<{ title: string }[]>`SELECT title FROM studio_projects WHERE id = ${projectId}`;
  const settled = await settleSystem(reservationId, workspaceId, charge, `AI video · ${(project?.title ?? 'project').slice(0, 60)}: ${ready.length} take(s) generated`);
  await sql`UPDATE studio_projects SET tokens_charged = tokens_charged + ${settled.actual ?? charge}, updated_at = now() WHERE id = ${projectId}`;
}
