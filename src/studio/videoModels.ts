/**
 * Video models: what the app can film with, how each one is called, how each has performed, and
 * which the super admin has switched on.
 *
 *   catalog      Kling 2.1 Master, Kling O1 (reference), Seedance 1.0 Pro, 2.0, 2.5, Grok Imagine 1.5
 *                (+ Lite): endpoints per
 *                job, clip lengths, resolution, native audio, lip sync, references, price
 *   jobs         imageToVideo (a shot from its first frame), textToVideo (no first frame),
 *                referenceVideo (music-video shots with cast: start frame + identity photos, and
 *                for Seedance 2.x the shot's vocal as @Audio1 so the mouth follows the song)
 *   requests     each family's body (Seedance takes no negative_prompt; durations are strings)
 *   measured     from the takes themselves: success, render time, picked by the artist, the
 *                director's review score and flags, cost
 *   advice       the best switched-on model per job, from the measurements when there are enough,
 *                else from what each model is built for (and it says so)
 * The model in use for a job is still settings.models[job] (studio settings); "use this model"
 * writes the catalog entry there, so every renderer keeps reading one place.
 */
import { z } from 'zod';
import { getStudioSettings, saveStudioSettings, type StudioModel } from './settings.js';
import { json, sql } from './sql.js';

export const VIDEO_JOBS = ['imageToVideo', 'textToVideo', 'referenceVideo'] as const;
export type VideoJob = (typeof VIDEO_JOBS)[number];
export const JOB_LABEL: Record<VideoJob, string> = {
  imageToVideo: 'Image → video (shots from a first frame)',
  textToVideo: 'Text → video (shots without a first frame)',
  referenceVideo: 'Performance shots with cast (identity references, lip sync)',
};

export type VideoFamily = 'kling' | 'seedance1' | 'seedance2' | 'grok' | 'other';
export const videoFamily = (endpoint: string): VideoFamily =>
  /seedance-2\./.test(endpoint) ? 'seedance2' : /seedance\/v1\//.test(endpoint) ? 'seedance1' : /kling/.test(endpoint) ? 'kling' : /grok-imagine/.test(endpoint) ? 'grok' : 'other';

export interface VideoModelInfo {
  id: string;
  name: string;
  vendor: string;
  jobs: Partial<Record<VideoJob, Pick<StudioModel, 'endpoint' | 'durations' | 'extra'>>>;
  maxSeconds: number;
  resolution: string;
  /** Generates sound (effects, ambience, speech) with the picture. */
  nativeAudio: boolean;
  lipSync: string;
  /** Reference images it takes (identity / style). */
  references: number;
  /** USD per second at the resolution set, as published by fal (null = not published; check fal.ai/pricing). */
  usdPerSecond: number | null;
  priceNote: string;
  strengths: string[];
  watchOuts: string[];
}

const KLING_I2V = 'fal-ai/kling-video/v2.1/master/image-to-video';
const S2 = (version: '2.0' | '2.5', job: 'image' | 'text' | 'reference'): string => `bytedance/seedance-${version}/us/${job}-to-video`;
/** xAI Grok Imagine Video 1.5 on fal (durations are whole seconds; picture only: our own song is the sound). */
const GROK = 'xai/grok-imagine-video/v1.5';
const GROK_SECONDS = ['4', '5', '6', '8', '10', '12', '15'];

export const VIDEO_MODELS: VideoModelInfo[] = [
  {
    id: 'kling-2.1-master',
    name: 'Kling 2.1 Master',
    vendor: 'Kuaishou',
    jobs: {
      imageToVideo: { endpoint: KLING_I2V, durations: ['5', '10'], extra: { cfg_scale: 0.5 } },
      textToVideo: { endpoint: 'fal-ai/kling-video/v2.1/master/text-to-video', durations: ['5', '10'], extra: { cfg_scale: 0.5 } },
    },
    maxSeconds: 10,
    resolution: '1080p',
    nativeAudio: false,
    lipSync: 'None built in: the lip-sync pass draws the mouth afterwards',
    references: 1,
    usdPerSecond: 0.28,
    priceNote: 'about $1.40 per 5 s clip (fal list price; confirm on fal.ai/pricing)',
    strengths: ['Very stable faces and bodies from a first frame', 'Realistic motion and physics', 'The current default: proven in this app'],
    watchOuts: ['5 or 10 s only', 'No sound', 'Honours negative prompts (Seedance does not)'],
  },
  {
    id: 'kling-o1-reference',
    name: 'Kling O1 reference',
    vendor: 'Kuaishou',
    jobs: { referenceVideo: { endpoint: 'fal-ai/kling-video/o1/reference-to-video', durations: ['3', '4', '5', '6', '7', '8', '9', '10'], extra: {} } },
    maxSeconds: 10,
    resolution: '1080p',
    nativeAudio: false,
    lipSync: 'None built in: the lip-sync pass draws the mouth afterwards',
    references: 7,
    usdPerSecond: null,
    priceNote: 'not shown here: check fal.ai/pricing',
    strengths: ['Each character’s photos ride along as an identity element: faces hold to the last frame', 'Start frame + up to 3 people'],
    watchOuts: ['7 images in all (start frame included)', 'Lip sync only from the separate pass'],
  },
  {
    id: 'seedance-1-pro',
    name: 'Seedance 1.0 Pro',
    vendor: 'ByteDance',
    jobs: {
      imageToVideo: { endpoint: 'fal-ai/bytedance/seedance/v1/pro/image-to-video', durations: ['3', '4', '5', '6', '8', '10', '12'], extra: { resolution: '1080p', camera_fixed: false } },
      textToVideo: { endpoint: 'fal-ai/bytedance/seedance/v1/pro/text-to-video', durations: ['3', '4', '5', '6', '8', '10', '12'], extra: { resolution: '1080p', camera_fixed: false } },
    },
    maxSeconds: 12,
    resolution: '1080p',
    nativeAudio: false,
    lipSync: 'None built in: the lip-sync pass draws the mouth afterwards',
    references: 1,
    usdPerSecond: null,
    priceNote: 'not shown on the model page: check fal.ai/pricing',
    strengths: ['Sharp 1080p', 'Any length from 2 to 12 s', 'Strong camera language (dolly, tracking, handheld)'],
    watchOuts: ['No negative prompt', 'No sound'],
  },
  {
    id: 'seedance-2.0',
    name: 'Seedance 2.0',
    vendor: 'ByteDance',
    jobs: {
      imageToVideo: { endpoint: S2('2.0', 'image'), durations: ['4', '5', '6', '8', '10', '12', '15'], extra: { resolution: '1080p', generate_audio: false } },
      textToVideo: { endpoint: S2('2.0', 'text'), durations: ['4', '5', '6', '8', '10', '12', '15'], extra: { resolution: '1080p', generate_audio: false } },
      referenceVideo: { endpoint: S2('2.0', 'reference'), durations: ['4', '5', '6', '8', '10', '12', '15'], extra: { resolution: '1080p', generate_audio: false } },
    },
    maxSeconds: 15,
    resolution: 'up to 4K',
    nativeAudio: true,
    lipSync: 'Native: the shot’s vocal goes in as @Audio1 and the mouth follows it (fal: "test lip-sync quality against your standards")',
    references: 9,
    usdPerSecond: 0.3,
    priceNote: '$0.30/s at 720p (fal guide, Apr 2026); 1080p costs more',
    strengths: ['Picture and sound generated together', 'Multi-shot prompts ("Shot 1:", "Shot 2:")', 'Up to 9 reference images + 3 audio clips'],
    watchOuts: ['No negative prompt', 'Native lip sync is unproven for singing: keep the lip-sync pass on until compared', 'Reference audio ≤ 15 s in all'],
  },
  {
    id: 'seedance-2.5',
    name: 'Seedance 2.5',
    vendor: 'ByteDance',
    jobs: {
      imageToVideo: { endpoint: S2('2.5', 'image'), durations: ['4', '5', '6', '8', '10', '12', '15', '20', '30'], extra: { resolution: '1080p', generate_audio: false } },
      textToVideo: { endpoint: S2('2.5', 'text'), durations: ['4', '5', '6', '8', '10', '12', '15', '20', '30'], extra: { resolution: '1080p', generate_audio: false } },
      referenceVideo: { endpoint: S2('2.5', 'reference'), durations: ['4', '5', '6', '8', '10', '12', '15', '20', '30'], extra: { resolution: '1080p', generate_audio: false } },
    },
    maxSeconds: 30,
    resolution: 'up to 4K',
    nativeAudio: true,
    lipSync: 'Native: performers lip-sync to the track given as an audio reference (vendor showcase); the shot’s vocal goes in as @Audio1',
    references: 30,
    usdPerSecond: null,
    priceNote: 'separate pricing, not published on the model page: check fal.ai/pricing',
    strengths: ['Native 30-second shots', 'Timed shot lists in one prompt', 'Up to 30 reference images and 10 audio clips', 'Lip sync in major languages (vendor claim)'],
    watchOuts: ['No negative prompt', 'Image-to-video takes the frame’s aspect only', 'Newest: measure it here before making it the default'],
  },
  {
    id: 'grok-imagine-1.5',
    name: 'Grok Imagine 1.5',
    vendor: 'xAI',
    jobs: {
      imageToVideo: { endpoint: `${GROK}/image-to-video`, durations: GROK_SECONDS, extra: { resolution: '1080p', generate_audio: false } },
      textToVideo: { endpoint: `${GROK}/text-to-video`, durations: GROK_SECONDS, extra: { resolution: '1080p', generate_audio: false } },
      // Reference mode tops out at 720p: the start frame is <IMAGE_0>, the cast photos follow (7 images in all).
      referenceVideo: { endpoint: `${GROK}/reference-to-video`, durations: ['4', '5', '6', '8', '10'], extra: { resolution: '720p', generate_audio: false } },
    },
    maxSeconds: 15,
    resolution: '1080p (720p with cast references)',
    nativeAudio: true,
    lipSync: 'None for a given vocal: the lip-sync pass draws the mouth afterwards',
    references: 7,
    usdPerSecond: 0.25,
    priceNote: '$0.25/s at 1080p, $0.14/s at 720p, +$0.01 per input image (fal list price; confirm on fal.ai/pricing)',
    strengths: ['Cinematic camera moves and lighting with strong motion', 'Any whole-second length up to 15 s in one clip', 'Cast photos as references (up to 7 images, tagged in the prompt)'],
    watchOuts: ['No negative prompt (the avoid list goes into the prompt)', 'Image → video takes the frame’s shape', 'Cast references at 720p only', 'Newest here: measure it before making it the default'],
  },
  {
    id: 'grok-imagine-1.5-lite',
    name: 'Grok Imagine 1.5 Lite',
    vendor: 'xAI',
    jobs: { imageToVideo: { endpoint: `${GROK}/lite/image-to-video`, durations: GROK_SECONDS, extra: { resolution: '720p', generate_audio: false } } },
    maxSeconds: 15,
    resolution: '720p',
    nativeAudio: true,
    lipSync: 'None built in: the lip-sync pass draws the mouth afterwards',
    references: 1,
    usdPerSecond: 0.03,
    priceNote: '$0.03/s at 720p, +$0.01 per input image (fal list price; confirm on fal.ai/pricing)',
    strengths: ['Very cheap image → video: drafts and B-roll', 'Up to 15 s in one clip'],
    watchOuts: ['Image → video only', 'Lighter model: less detail than full 1.5', 'No negative prompt'],
  },
];

export const modelById = (id: string): VideoModelInfo | undefined => VIDEO_MODELS.find((model) => model.id === id);
/** The catalog model behind an endpoint (null = a custom endpoint the admin typed). */
export const modelByEndpoint = (endpoint: string): VideoModelInfo | null => VIDEO_MODELS.find((model) => Object.values(model.jobs).some((job) => job?.endpoint === endpoint)) ?? null;

/* ------------------------------------------------------------------ requests */

/** Seedance has no negative prompt: the most important "avoid" items join the prompt instead. */
export function withAvoid(prompt: string, negative: string): string {
  const avoid = negative
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 10);
  return avoid.length ? `${prompt} Avoid: ${avoid.join(', ')}.` : prompt;
}

/** The body for a plain animation call (a first frame, or none), in the model's own shape. */
export function animationRequest(model: Pick<StudioModel, 'endpoint' | 'extra'>, input: { prompt: string; negative: string; duration: string | null; imageUrl: string | null; aspect: string }): Record<string, unknown> {
  const family = videoFamily(model.endpoint);
  const duration = input.duration ? { duration: input.duration } : {};
  if (family === 'grok') {
    // Grok: no negative prompt, whole-second integer durations, image-to-video takes the frame's shape.
    return {
      ...model.extra,
      prompt: withAvoid(input.prompt, input.negative),
      ...(input.duration ? { duration: Math.max(1, Math.round(Number.parseFloat(input.duration))) } : {}),
      ...(input.imageUrl ? { image_url: input.imageUrl } : { aspect_ratio: input.aspect }),
    };
  }
  if (family === 'seedance1' || family === 'seedance2') {
    return {
      ...model.extra,
      prompt: withAvoid(input.prompt, input.negative),
      ...duration,
      // Seedance image-to-video takes its shape from the frame (2.5 accepts only "auto").
      ...(input.imageUrl ? { image_url: input.imageUrl } : { aspect_ratio: input.aspect }),
    };
  }
  return { ...model.extra, prompt: input.prompt, negative_prompt: input.negative, ...duration, ...(input.imageUrl ? { image_url: input.imageUrl } : { aspect_ratio: input.aspect }) };
}

/**
 * Seedance 2.x reference-to-video: the start frame and each character's photos as @Image tags,
 * and (performance shots) the shot's isolated vocal as @Audio1 so the singer's mouth follows it.
 */
export function seedanceReferenceRequest(
  model: Pick<StudioModel, 'endpoint' | 'extra'>,
  input: {
    frameUrl: string;
    people: { name: string; urls: string[] }[];
    prompt: (references: string) => string;
    negative: string;
    duration: string | null;
    aspect: string;
    vocalUrl: string | null;
    singer: string | null;
    /** Dance / vibe / instrument shot (not sung): the music under it, so the moves land on its beats. */
    grooveUrl?: string | null | undefined;
    /** A real recording of a cast member moving to this very moment of the song (their vibe capture): movement only. */
    motion?: { url: string; name: string } | null | undefined;
  },
): Record<string, unknown> {
  const limit = /seedance-2\.0/.test(model.endpoint) ? 9 : 12;
  const people = input.people.slice(0, 4);
  const per = Math.max(1, Math.min(3, Math.floor((limit - 1) / Math.max(1, people.length))));
  const urls = [input.frameUrl];
  const named = people.map((person) => {
    const tags = person.urls.slice(0, per).map((url) => {
      urls.push(url);
      return `@Image${urls.length}`;
    });
    return `${person.name} is the person in ${tags.join(', ')}`;
  });
  const references = [
    '@Image1 is the opening frame: keep its framing, place, light and wardrobe.',
    named.length ? `${named.join('; ')}; each keeps exactly that face, bone structure, skin tone and hair in every frame: same age, beard and fullness, never younger or slimmer.` : '',
    input.vocalUrl ? `@Audio1 is the vocal of this moment of the song: ${input.singer ?? 'the lead'} sings it on camera, lips, jaw and breath matching every word exactly in time; nobody else sings.` : '',
    !input.vocalUrl && input.grooveUrl
      ? '@Audio1 is the music playing under this shot: every step, hit, strum, key press and head nod lands exactly on its beats and accents, at its tempo; nobody sings or mouths words.'
      : '',
    input.motion
      ? `@Video1 is a real recording of ${input.motion.name} moving to this exact moment of the song: copy only their body movement, rhythm, bounce, sway, arm and head movement and energy; never its clothes, room, framing, camera or light.`
      : '',
  ]
    .filter(Boolean)
    .join(' ');
  const audio = input.vocalUrl ?? input.grooveUrl ?? null;
  return {
    ...model.extra,
    prompt: withAvoid(input.prompt(references), input.negative),
    image_urls: urls,
    ...(audio ? { audio_urls: [audio] } : {}),
    ...(input.motion ? { video_urls: [input.motion.url] } : {}),
    ...(input.duration ? { duration: input.duration } : {}),
    aspect_ratio: input.aspect,
  };
}

/* ------------------------------------------------------------------ switches */

const KEY = 'video-models';
export const videoModelSettingsSchema = z.strictObject({
  /** Catalog models the super admin allows (the job's model must be one of them). */
  available: z.array(z.string().max(60)).max(40),
  /**
   * Performance shots on a model with native lip sync (Seedance 2.x): 'refine' also runs the
   * lip-sync pass over it (safe while comparing), 'native' trusts the model's own mouth.
   */
  nativeLipSync: z.enum(['refine', 'native']),
  /**
   * Kinetic camera shots (FPV, fast orbits, whip pans, crash zooms…) that aren't lip-synced go to
   * this model when set (null = the job's normal model): combine the best camera model with the
   * best identity / lip-sync model.
   */
  kineticModel: z.string().max(60).nullable(),
  /**
   * Users may choose the video models of their own projects (a banner explains each model for their
   * project). Off = every project uses the defaults above, and their own choices are ignored.
   */
  userChoice: z.boolean().default(true),
  /** Each model's token price against the standard rate (videoPerSecond × factor); missing = from its fal price. */
  priceFactors: z.record(z.string().max(60), z.number().min(0.2).max(20)).default({}),
});
export type VideoModelSettings = z.infer<typeof videoModelSettingsSchema>;
const DEFAULTS: VideoModelSettings = { available: VIDEO_MODELS.map((model) => model.id), nativeLipSync: 'refine', kineticModel: null, userChoice: true, priceFactors: {} };

/** The standard rate's model (Kling 2.1 Master, $0.28/s): factors are measured against it. */
const BASE_USD_PER_SECOND = 0.28;
/** A model's price factor: the admin's, else its published fal price against the standard one, else 1. */
export function priceFactorOf(modelId: string | null | undefined, settings: Pick<VideoModelSettings, 'priceFactors'>): number {
  if (!modelId) return 1;
  const set = settings.priceFactors[modelId];
  if (set) return set;
  const usd = modelById(modelId)?.usdPerSecond;
  return usd ? Math.max(1, Math.round((usd / BASE_USD_PER_SECOND) * 100) / 100) : 1;
}

/** A project's own model per job (catalog ids); missing jobs use the platform default. */
export type ModelPicks = Partial<Record<VideoJob, string>>;
/** A job's model as a take uses it: the settings' entry plus what one second costs against the standard rate. */
export type PricedModel = StudioModel & { priceFactor?: number; modelId?: string | null };

/**
 * The studio settings a project's takes run with: its own picks applied (when the super admin
 * allows user choice and the model is switched on and can do the job), and every video job's model
 * carrying its price factor. Pure: the caller passes both settings in.
 */
export function withModelPicks<T extends { models: Record<VideoJob, StudioModel> }>(settings: T, picks: ModelPicks | null | undefined, vms: VideoModelSettings): T {
  const models = { ...settings.models } as Record<VideoJob, PricedModel>;
  for (const job of VIDEO_JOBS) {
    const pick = vms.userChoice ? picks?.[job] : undefined;
    const chosen = pick && vms.available.includes(pick) ? modelById(pick) : undefined;
    const spec = chosen?.jobs[job];
    const base: StudioModel = spec ? { endpoint: spec.endpoint, durations: [...spec.durations], extra: { ...spec.extra }, enabled: true } : settings.models[job];
    const modelId = spec ? chosen!.id : (modelByEndpoint(base.endpoint)?.id ?? null);
    models[job] = { ...base, modelId, priceFactor: priceFactorOf(modelId, vms) };
  }
  return { ...settings, models };
}

/** Super admin: every project back on the default models (their own choices are cleared). */
export async function resetAllModelPicks(): Promise<number> {
  const rows = await sql`UPDATE studio_projects SET model_picks = '{}'::jsonb WHERE model_picks <> '{}'::jsonb RETURNING id`;
  return rows.length;
}

/** The model that films a kinetic camera shot (with or without a first frame), or null = the normal one. */
export async function kineticModel(hasFrame: boolean): Promise<StudioModel | null> {
  const { kineticModel: id, available } = await getVideoModelSettings();
  const model = id && available.includes(id) ? modelById(id) : undefined;
  const spec = model?.jobs[hasFrame ? 'imageToVideo' : 'textToVideo'];
  return spec ? { endpoint: spec.endpoint, durations: [...spec.durations], extra: { ...spec.extra }, enabled: true } : null;
}

let cache: { value: VideoModelSettings; at: number } | null = null;
export async function getVideoModelSettings(): Promise<VideoModelSettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.value;
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM platform_settings WHERE key = ${KEY}`;
  const parsed = videoModelSettingsSchema.safeParse({ ...DEFAULTS, ...(row?.value as object | undefined) });
  const value = parsed.success ? parsed.data : DEFAULTS;
  cache = { value, at: Date.now() };
  return value;
}

/** The catalog model filling a job now (null = a custom endpoint). */
export async function activeModels(): Promise<Record<VideoJob, { endpoint: string; enabled: boolean; modelId: string | null }>> {
  const { models } = await getStudioSettings();
  return Object.fromEntries(VIDEO_JOBS.map((job) => [job, { endpoint: models[job].endpoint, enabled: models[job].enabled, modelId: modelByEndpoint(models[job].endpoint)?.id ?? null }])) as Record<
    VideoJob,
    { endpoint: string; enabled: boolean; modelId: string | null }
  >;
}

/** Puts a catalog model on a job (its endpoint, lengths and defaults go into the studio settings). */
export async function useModel(job: VideoJob, modelId: string, actorId: string): Promise<void> {
  const model = modelById(modelId);
  const spec = model?.jobs[job];
  if (!model || !spec) throw new Error(`${model?.name ?? modelId} can't do “${JOB_LABEL[job]}”.`);
  const { available } = await getVideoModelSettings();
  if (!available.includes(modelId)) throw new Error(`${model.name} is switched off: switch it on first.`);
  const settings = await getStudioSettings();
  await saveStudioSettings({ ...settings, models: { ...settings.models, [job]: { endpoint: spec.endpoint, durations: [...spec.durations], extra: { ...spec.extra }, enabled: true } } }, actorId);
}

/**
 * Saves the switches. A job whose model was just switched off moves to the best switched-on model
 * for it (never left pointing at a model the admin turned off); returns what moved.
 */
export async function saveVideoModelSettings(input: VideoModelSettings, actorId: string): Promise<{ moved: { job: VideoJob; to: string }[] }> {
  const available = input.available.filter((id) => modelById(id));
  // A kinetic route to a model that's off (or can't film from a frame) is dropped.
  const kinetic = input.kineticModel && available.includes(input.kineticModel) && modelById(input.kineticModel)?.jobs.imageToVideo ? input.kineticModel : null;
  const value = videoModelSettingsSchema.parse({ ...input, available, kineticModel: kinetic });
  if (!VIDEO_JOBS.every((job) => value.available.some((id) => modelById(id)?.jobs[job]))) {
    throw new Error('Keep at least one model switched on for every job (image → video, text → video, performance shots).');
  }
  await sql`
    INSERT INTO platform_settings (key, value, updated_by_id, updated_at) VALUES (${KEY}, ${json(value)}, ${actorId}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`;
  cache = { value, at: Date.now() };
  const moved: { job: VideoJob; to: string }[] = [];
  const active = await activeModels();
  const advice = await videoModelAdvice();
  for (const job of VIDEO_JOBS) {
    const current = active[job].modelId;
    if (current && !value.available.includes(current)) {
      const next = advice.recommendations[job]?.modelId;
      if (next) {
        await useModel(job, next, actorId);
        moved.push({ job, to: next });
      }
    }
  }
  return { moved };
}

/* ------------------------------------------------------------------ measured + advice */

export interface ModelStats {
  endpoint: string;
  modelId: string | null;
  takes: number;
  ready: number;
  failed: number;
  successRate: number | null;
  renderSeconds: number | null;
  reviewScore: number | null;
  flagRate: number | null;
  pickRate: number | null;
  avgTokens: number | null;
}

/** What each video model did over the last `days`: from the takes it animated. */
export async function videoModelStats(days = 90): Promise<ModelStats[]> {
  const rows = await sql<{ endpoint: string; takes: number; ready: number; failed: number; renderSeconds: number | null; reviewScore: number | null; reviewed: number; flagged: number; picked: number; avgTokens: number | null }[]>`
    WITH t AS (
      SELECT t.*, COALESCE(
          substring(t.engine from 'animating: ([^ ]+)'),
          CASE WHEN t.fal_request ->> 'stage' = 'ANIMATING' THEN t.fal_request ->> 'endpoint' END) AS endpoint,
        NULLIF(substring(t.engine from 'animating: [^ ]+ \\((\\d+) s\\)'), '')::int AS render_seconds
      FROM studio_takes t
      WHERE t.created_at >= now() - make_interval(days => ${days}) AND t.status IN ('READY', 'FAILED'))
    SELECT endpoint, count(*)::int AS takes,
      count(*) FILTER (WHERE status = 'READY')::int AS ready,
      count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
      avg(render_seconds) FILTER (WHERE status = 'READY')::float AS render_seconds,
      avg((review ->> 'score')::float) FILTER (WHERE review ->> 'score' IS NOT NULL)::float AS review_score,
      count(*) FILTER (WHERE review ->> 'verdict' IS NOT NULL)::int AS reviewed,
      count(*) FILTER (WHERE review ->> 'verdict' = 'FLAG')::int AS flagged,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM studio_scenes s WHERE s.selected_take_id = t.id))::int AS picked,
      avg(cost) FILTER (WHERE status = 'READY')::float AS avg_tokens
    -- "animating: reused saved result" = a resumed take, not a model.
    FROM t WHERE endpoint IS NOT NULL AND endpoint <> 'reused' GROUP BY endpoint`.catch(() => []);
  return rows.map((row) => ({
    endpoint: row.endpoint,
    modelId: modelByEndpoint(row.endpoint)?.id ?? null,
    takes: row.takes,
    ready: row.ready,
    failed: row.failed,
    successRate: row.takes ? row.ready / row.takes : null,
    renderSeconds: row.renderSeconds === null ? null : Math.round(row.renderSeconds),
    reviewScore: row.reviewScore === null ? null : +row.reviewScore.toFixed(1),
    flagRate: row.reviewed ? row.flagged / row.reviewed : null,
    pickRate: row.ready ? row.picked / row.ready : null,
    avgTokens: row.avgTokens === null ? null : Math.round(row.avgTokens),
  }));
}

/** Enough takes to judge a model by its results. */
const MEASURED = 8;

export interface Recommendation {
  modelId: string;
  measured: boolean;
  score: number | null;
  reason: string;
}

/** What the app thinks each model is built for, when there aren't enough takes to judge. */
const BUILT_FOR: Record<VideoJob, string[]> = {
  imageToVideo: ['kling-2.1-master', 'seedance-2.5', 'seedance-2.0', 'grok-imagine-1.5', 'seedance-1-pro', 'grok-imagine-1.5-lite'],
  textToVideo: ['kling-2.1-master', 'seedance-2.5', 'seedance-2.0', 'grok-imagine-1.5', 'seedance-1-pro'],
  referenceVideo: ['kling-o1-reference', 'seedance-2.5', 'seedance-2.0', 'grok-imagine-1.5'],
};

export async function videoModelAdvice(days = 90): Promise<{ stats: ModelStats[]; recommendations: Partial<Record<VideoJob, Recommendation>>; warnings: string[] }> {
  const [stats, { available }] = await Promise.all([videoModelStats(days), getVideoModelSettings()]);
  const byModel = new Map<string, ModelStats[]>();
  for (const row of stats) if (row.modelId) byModel.set(row.modelId, [...(byModel.get(row.modelId) ?? []), row]);
  const recommendations: Partial<Record<VideoJob, Recommendation>> = {};
  const warnings: string[] = [];

  for (const job of VIDEO_JOBS) {
    const candidates = VIDEO_MODELS.filter((model) => model.jobs[job] && available.includes(model.id));
    const scored = candidates
      .map((model) => {
        const row = stats.find((item) => item.endpoint === model.jobs[job]!.endpoint);
        if (!row || row.takes < MEASURED) return { model, row, score: null as number | null };
        const speed = row.renderSeconds === null ? 0.5 : Math.max(0, Math.min(1, (300 - row.renderSeconds) / 210));
        const score = 0.35 * (row.successRate ?? 0) + 0.25 * (row.pickRate ?? 0) + 0.25 * ((row.reviewScore ?? 6) / 10) + 0.15 * speed;
        return { model, row, score: +score.toFixed(3) };
      })
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const best = scored.find((item) => item.score !== null);
    if (best?.row) {
      recommendations[job] = {
        modelId: best.model.id,
        measured: true,
        score: best.score,
        reason: `${best.model.name}: ${Math.round((best.row.successRate ?? 0) * 100)}% of ${best.row.takes} takes finished, ${Math.round((best.row.pickRate ?? 0) * 100)}% kept by artists${best.row.reviewScore !== null ? `, review ${best.row.reviewScore}/10` : ''}${best.row.renderSeconds !== null ? `, ~${best.row.renderSeconds} s to render` : ''}.`,
      };
    } else {
      const fallback = BUILT_FOR[job].find((id) => candidates.some((model) => model.id === id));
      if (fallback) {
        const model = modelById(fallback)!;
        recommendations[job] = {
          modelId: fallback,
          measured: false,
          score: null,
          reason: `Not enough takes yet to compare by results (${MEASURED}+ per model). ${model.name} is built for this: ${model.strengths[0]!.toLowerCase()}.`,
        };
      }
    }
  }
  for (const row of stats) {
    const name = row.modelId ? modelById(row.modelId)!.name : row.endpoint;
    if (row.takes >= MEASURED && (row.successRate ?? 1) < 0.85) warnings.push(`${name}: ${Math.round((1 - (row.successRate ?? 0)) * 100)}% of its last ${row.takes} takes failed.`);
    if ((row.flagRate ?? 0) > 0.25 && row.takes >= MEASURED) warnings.push(`${name}: the director flagged ${Math.round((row.flagRate ?? 0) * 100)}% of its takes (faces, hands, glitches).`);
    if ((row.renderSeconds ?? 0) > 300) warnings.push(`${name}: takes average ${Math.round((row.renderSeconds ?? 0) / 60)} min to render.`);
  }
  return { stats, recommendations, warnings };
}

/* ------------------------------------------------------------------ per-project choice */

/** What the project's scenes ask of a model (the "task" the banners are written for). */
interface ProjectNeeds {
  scenes: number;
  filmed: number;
  /** Performance shots with cast (identity references + lip sync). */
  performances: number;
  lipSynced: number;
  /** FPV, orbits, whip pans, crash zooms…: camera-led shots. */
  kinetic: number;
  /** Longer than 10 s: models with shorter clips have to extend them (identity can drift). */
  long: number;
  longest: number;
  /** Models used by the videos already made (catalog id → count). */
  usedModels: Record<string, number>;
}

/** Same list as cinema.ts KINETIC_SHOTS. */
const KINETIC_SHOT_IDS = new Set(['fpv-dive', 'fpv-flythrough', 'orbit-360', 'whip-pan', 'crash-zoom', 'overhead-spin', 'dolly-zoom', 'push-through', 'speed-ramp']);

async function projectNeeds(projectId: string): Promise<ProjectNeeds> {
  const scenes = await sql<{ id: string; shot: string; durationSec: number; lipSync: boolean; cast: number; filmed: boolean }[]>`
    SELECT s.id, s.shot, s.duration_sec, s.lip_sync, cardinality(s.character_ids) AS cast,
      EXISTS (SELECT 1 FROM studio_takes t WHERE t.scene_id = s.id AND t.status = 'READY') AS filmed
    FROM studio_scenes s WHERE s.project_id = ${projectId}`;
  const engines = await sql<{ endpoint: string | null }[]>`
    SELECT substring(engine from 'animating: ([^ ]+)') AS endpoint FROM studio_takes WHERE project_id = ${projectId} AND status = 'READY'`;
  const usedModels: Record<string, number> = {};
  for (const row of engines) {
    const id = row.endpoint ? modelByEndpoint(row.endpoint)?.id : undefined;
    if (id) usedModels[id] = (usedModels[id] ?? 0) + 1;
  }
  return {
    scenes: scenes.length,
    filmed: scenes.filter((scene) => scene.filmed).length,
    performances: scenes.filter((scene) => scene.cast > 0).length,
    lipSynced: scenes.filter((scene) => scene.lipSync).length,
    kinetic: scenes.filter((scene) => KINETIC_SHOT_IDS.has(scene.shot)).length,
    long: scenes.filter((scene) => Number(scene.durationSec) > 10).length,
    longest: Math.max(0, ...scenes.map((scene) => Number(scene.durationSec))),
    usedModels,
  };
}

/** How well a model fits this project's job, with the reasons its banner shows. */
function fitFor(model: VideoModelInfo, job: VideoJob, needs: ProjectNeeds, stats: ModelStats | undefined): { score: number; why: string[] } {
  const why: string[] = [];
  let score = 0;
  if (job === 'referenceVideo' && needs.performances) {
    if (model.references >= 7) {
      score += 2;
      why.push(`${needs.performances} scene${needs.performances === 1 ? '' : 's'} with your cast: it takes up to ${model.references} reference photos, so faces hold to the last frame.`);
    }
    if (needs.lipSynced && /Native/.test(model.lipSync)) {
      score += 1;
      why.push(`${needs.lipSynced} lip-synced scene${needs.lipSynced === 1 ? '' : 's'}: it can sing to the vocal itself (the lip-sync pass still checks it).`);
    }
  }
  const camera = model.strengths.find((item) => /camera|motion|physics/i.test(item));
  if (job !== 'referenceVideo' && needs.kinetic && camera) {
    score += 1.5;
    why.push(`${needs.kinetic} camera-led shot${needs.kinetic === 1 ? '' : 's'} (FPV, orbits, whip pans): ${camera.toLowerCase()}.`);
  }
  if (needs.long && model.maxSeconds >= needs.longest) {
    score += 1;
    why.push(`Your longest scene is ${Math.round(needs.longest)} s: it films it in one clip (no joined parts that can drift).`);
  }
  if (stats && stats.takes >= 8) {
    score += (stats.successRate ?? 0) * 2 + ((stats.reviewScore ?? 6) / 10) * 1.5;
    why.push(`On this platform: ${Math.round((stats.successRate ?? 0) * 100)}% of ${stats.takes} videos finished${stats.reviewScore !== null ? `, review ${stats.reviewScore}/10` : ''}.`);
  }
  return { score, why };
}

/** What switching to a model means for this project (the consequences banner). */
function consequencesOf(model: VideoModelInfo, job: VideoJob, needs: ProjectNeeds, current: string | null, factor: number, tokensPer5s: number): string[] {
  const out: string[] = [];
  if (needs.filmed && current && current !== model.id) {
    out.push(`Videos already made keep their look; only new ones use ${model.name}. Mixing models can change faces, colour and motion between scenes: regenerate earlier scenes for one consistent look.`);
  }
  out.push(`About ${tokensPer5s} tokens per 5-second shot${factor !== 1 ? ` (${factor}× the standard rate)` : ' (the standard rate)'}.`);
  if (needs.longest > model.maxSeconds) out.push(`Scenes longer than ${model.maxSeconds} s are filmed in parts and joined (each part starts from the last frame).`);
  if (/^(seedance|grok)/.test(videoFamily(model.jobs[job]!.endpoint))) out.push('It has no separate “avoid” list: the most important things to avoid are written into the prompt instead.');
  for (const item of model.watchOuts) out.push(/[.!?]$/.test(item) ? item : `${item}.`);
  return out;
}

export async function projectModelChoice(projectId: string) {
  const [[project], vms, studio, needs, stats] = await Promise.all([
    sql<{ modelPicks: ModelPicks | null }[]>`SELECT model_picks FROM studio_projects WHERE id = ${projectId}`,
    getVideoModelSettings(),
    getStudioSettings(),
    projectNeeds(projectId),
    videoModelStats(90),
  ]);
  const picks: ModelPicks = vms.userChoice ? (project?.modelPicks ?? {}) : {};
  const effective = withModelPicks(studio, picks, vms);
  const jobs = VIDEO_JOBS.map((job) => {
    const defaultId = modelByEndpoint(studio.models[job].endpoint)?.id ?? null;
    const currentId = (effective.models[job] as PricedModel).modelId ?? null;
    const scored = VIDEO_MODELS.filter((model) => model.jobs[job] && vms.available.includes(model.id)).map((model) => {
      const factor = priceFactorOf(model.id, vms);
      const tokensPer5s = Math.ceil(5 * studio.costs.videoPerSecond * factor);
      const row = stats.find((item) => item.endpoint === model.jobs[job]!.endpoint);
      const fit = fitFor(model, job, needs, row);
      return {
        score: fit.score,
        option: {
          id: model.id,
          name: model.name,
          vendor: model.vendor,
          resolution: model.resolution,
          maxSeconds: model.maxSeconds,
          nativeAudio: model.nativeAudio,
          lipSync: model.lipSync,
          references: model.references,
          strengths: model.strengths,
          priceFactor: factor,
          tokensPer5s,
          measured: row && row.takes > 0 ? { takes: row.takes, successRate: row.successRate, reviewScore: row.reviewScore, renderSeconds: row.renderSeconds, pickRate: row.pickRate } : null,
          isDefault: model.id === defaultId,
          /** Why it suits this project. */
          fit: fit.why,
          /** What choosing it means here. */
          consequences: consequencesOf(model, job, needs, currentId, factor, tokensPer5s),
        },
      };
    });
    const best = [...scored].sort((a, b) => b.score - a.score || (a.option.isDefault ? -1 : 1))[0];
    return {
      job,
      label: JOB_LABEL[job],
      /** What this job films in this project, so the banner speaks to it. */
      usedFor:
        job === 'referenceVideo'
          ? `${needs.performances} scene${needs.performances === 1 ? '' : 's'} with your cast${needs.lipSynced ? `, ${needs.lipSynced} lip-synced` : ''}`
          : job === 'imageToVideo'
            ? 'shots that start from a first frame, and every extra part of a long scene'
            : 'shots without people or a first frame (places, objects, atmosphere)',
      defaultId,
      currentId,
      chosen: Boolean(picks[job]),
      recommendedId: best && best.score > 0 ? best.option.id : defaultId,
      options: scored.map((item) => item.option),
    };
  });
  return { userChoice: vms.userChoice, picks, needs, jobs };
}

/** Saves a project's own models (null = back to the default for that job). */
export async function setProjectModelPicks(projectId: string, input: Partial<Record<VideoJob, string | null>>) {
  const vms = await getVideoModelSettings();
  if (!vms.userChoice) throw new ModelChoiceError(403, 'The team has set the video models for every project: choosing your own is switched off.');
  const [project] = await sql<{ modelPicks: ModelPicks | null }[]>`SELECT model_picks FROM studio_projects WHERE id = ${projectId}`;
  const next: ModelPicks = { ...(project?.modelPicks ?? {}) };
  for (const job of VIDEO_JOBS) {
    if (!(job in input)) continue;
    const id = input[job];
    if (!id) {
      delete next[job];
      continue;
    }
    const model = modelById(id);
    if (!model?.jobs[job]) throw new ModelChoiceError(400, `${model?.name ?? id} can’t do “${JOB_LABEL[job]}”.`);
    if (!vms.available.includes(id)) throw new ModelChoiceError(400, `${model.name} is switched off by the team.`);
    next[job] = id;
  }
  await sql`UPDATE studio_projects SET model_picks = ${json(next)}, updated_at = now() WHERE id = ${projectId}`;
  return projectModelChoice(projectId);
}

export class ModelChoiceError extends Error {
  constructor(
    readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
  }
}
