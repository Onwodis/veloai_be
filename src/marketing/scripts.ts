/**
 * Script room (super admin): the scripts behind the platform's own marketing, written by the admin
 * or worked out with the bot (name from env.BOT_NAME), before anything is made.
 *
 *   FLYER   a background brief and 1–3 word variants (badge, headline, line, call to action, text
 *           template, accent) to A/B test. Produced, each variant becomes a Meta flyer set
 *           (adFlyers.ts: every placement size, the live logo).
 *   PROMO   a short promo video (10–60 s): a hook, scenes (what is seen, the words on screen, the
 *           voice-over line, seconds), a music cue, a voice, the end card. A scene either is
 *           generated (Create, no watermark) or shows a real app screen the admin uploads (a
 *           generated UI looks fake). Produced: the generated scenes are made, then the film is cut:
 *           clips trimmed to their seconds, screens with a slow push-in, the words on screen in the
 *           chosen text template, captions, the voice-over, a ducked soundtrack, an end card with the
 *           live logo. It lands in the promo studio's library as a VIDEO.
 *
 *   discuss    one turn with the bot: a short reply, the running summary (agreed / open / next) and,
 *              when the admin asked for a change or the talk has settled, the whole revised script
 *   write      the bot writes (or rewrites) the full script from the brief, the talk and the notes
 *   save       the admin's own edits (they may write the whole thing themselves)
 *   produce    from the saved script; producing again remakes only what changed or failed
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { ffmpeg, mediaDuration, subtitlesFilter } from '../media/ffmpeg.js';
import { assHeader, TEXT_TEMPLATE_IDS, TEXT_TEMPLATES, templateStyle, textEvent, type TextStyle } from '../media/textfx.js';
import { WATERMARK_FILE, watermarkAvailable } from '../media/watermark.js';
import type { AuthContext } from '../middleware/authenticate.js';
import { deleteObject, downloadToFile, headObject, presignPut, readUrl, uploadFile } from '../services/storage.service.js';
import { parse } from '../studio/director.js';
import * as fal from '../studio/fal.js';
import { downloadUrl } from '../studio/files.js';
import { getStudioSettings } from '../studio/settings.js';
import { json, sql } from '../studio/sql.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import { NARRATORS } from '../youtube/catalog.js';
import { getYoutubeSettings } from '../youtube/settings.js';
import { createFlyers, FLYER_SIZES, flyersView, type FlyerSize } from './adFlyers.js';
import { activeLogoKey } from './brandLogo.js';
import { platformKnowledge } from './knowledge.js';
import { startCreation } from './service.js';

export const SCRIPT_KINDS = ['FLYER', 'PROMO'] as const;
export type ScriptKind = (typeof SCRIPT_KINDS)[number];
const ASPECTS = ['9:16', '1:1', '16:9'] as const;
type Aspect = (typeof ASPECTS)[number];
const SIZE_IDS = Object.keys(FLYER_SIZES) as [FlyerSize, ...FlyerSize[]];
const HEX = /^#[0-9a-fA-F]{6}$/;
const ACCENT = '#FF4D8D';
const MAX_SCRIPTS = 60;
const MAX_CHAT = 60;
/** Spoken English, words per second (a voice-over longer than its scene stretches the scene). */
const WORDS_PER_SECOND = 2.5;
/** The end card's length. */
const END_CARD = 3.5;
const FRAME: Record<Aspect, { width: number; height: number }> = { '9:16': { width: 1080, height: 1920 }, '1:1': { width: 1080, height: 1080 }, '16:9': { width: 1920, height: 1080 } };

/* ------------------------------------------------------------------ the scripts (as saved and edited) */

export const flyerVariantSchema = z.strictObject({
  badge: z.string().trim().max(18).default(''),
  headline: z.string().trim().min(2).max(70),
  subline: z.string().trim().max(140).default(''),
  cta: z.string().trim().max(32).default(''),
  template: z.enum(TEXT_TEMPLATE_IDS).default('impact'),
  accent: z.string().regex(HEX).default(ACCENT),
});
export const flyerScriptSchema = z.strictObject({
  brief: z.string().trim().min(5).max(800),
  variants: z.array(flyerVariantSchema).min(1).max(3),
  sizes: z.array(z.enum(SIZE_IDS)).min(1),
});
export const promoSceneSchema = z.strictObject({
  seconds: z.number().min(1.5).max(10),
  source: z.enum(['GENERATE', 'SCREEN']),
  visual: z.string().trim().min(3).max(1200),
  onScreen: z.string().trim().max(80).default(''),
  voiceover: z.string().trim().max(400).default(''),
  imageKey: z.string().max(300).nullable().default(null),
});
export const promoScriptSchema = z.strictObject({
  aspect: z.enum(ASPECTS),
  hook: z.string().trim().max(200).default(''),
  scenes: z.array(promoSceneSchema).min(1).max(12),
  textTemplate: z.enum(TEXT_TEMPLATE_IDS).default('impact'),
  accent: z.string().regex(HEX).default(ACCENT),
  captions: z.boolean().default(true),
  voice: z.enum(NARRATORS).nullable().default(null),
  music: z.string().trim().max(300).default(''),
  endCard: z.strictObject({ headline: z.string().trim().max(70).default(''), cta: z.string().trim().max(60).default('') }),
});
type FlyerScript = z.infer<typeof flyerScriptSchema>;
type PromoScript = z.infer<typeof promoScriptSchema>;
type Script = FlyerScript | PromoScript;

interface Summary {
  agreed: string[];
  open: string[];
  next: string;
}
interface ChatEntry {
  role: 'ADMIN' | 'BOT';
  content: string;
  at: string;
  /** BOT: this turn revised the script. */
  revised?: boolean;
}
interface Production {
  /** FLYER: one Meta flyer set per variant. */
  flyerSetIds?: string[];
  /** PROMO: the generated scenes (by scene index) and the prompt each was made from. */
  clips?: { scene: number; prompt: string; creationId: string }[];
  /** PROMO: the cut is queued or running. */
  cutting?: boolean;
  /** PROMO: the finished video (marketing_assets). */
  assetId?: string | null;
  startedAt?: string;
}
interface ScriptRow {
  id: string;
  kind: ScriptKind;
  title: string;
  brief: string;
  targetSec: number | null;
  script: Script | null;
  summary: Summary | null;
  chat: ChatEntry[];
  production: Production;
  status: 'DRAFT' | 'PRODUCING' | 'READY' | 'FAILED';
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const isPromo = (row: ScriptRow): row is ScriptRow & { script: PromoScript | null } => row.kind === 'PROMO';
const cut = (value: string | null | undefined, max: number): string => (value ?? '').trim().slice(0, max).trim();
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
/** Seconds a voice-over line needs when spoken. */
const speechSeconds = (text: string): number => (text.trim() ? words(text) / WORDS_PER_SECOND + 0.4 : 0);
const screenPrefix = (scriptId: string): string => `marketing/scripts/${scriptId}/`;

/* ------------------------------------------------------------------ what the bot answers with */

const SummarySchema = z.object({
  agreed: z.array(z.string()).describe('What the admin and you have agreed, short phrases'),
  open: z.array(z.string()).describe('Questions still open, short'),
  next: z.string().describe('The single next step, one sentence'),
});
const FlyerDraft = z.object({
  title: z.string().describe('A short working title for this script'),
  brief: z.string().describe('The background image: ONE photoreal scene (subject, action, place, light) with calm space for the words. No text, letters, logos or app screens in it.'),
  variants: z
    .array(
      z.object({
        badge: z.string().describe('Optional tiny badge, max 18 characters, e.g. "NEW", "FREE TRIAL"; empty for none'),
        headline: z.string().describe('Max 7 words: the one benefit, concrete'),
        subline: z.string().describe('One supporting line, max ~18 words'),
        cta: z.string().describe('The button: 2–4 words, max 32 characters'),
        template: z.enum(TEXT_TEMPLATE_IDS).describe('The headline text template'),
        accent: z.string().describe('Accent colour #RRGGBB'),
      }),
    )
    .describe('1–3 variants, each a different angle to test (benefit / pain / moment), not synonyms'),
  sizes: z.array(z.enum(SIZE_IDS)).describe('The Meta placements to make; all four unless the admin said otherwise'),
});
const PromoDraft = z.object({
  title: z.string().describe('A short working title for this script'),
  aspect: z.enum(ASPECTS).describe('9:16 for Reels / TikTok / Shorts, 1:1 feed, 16:9 YouTube'),
  hook: z.string().describe('What stops the scroll in the first 2 seconds, one line'),
  scenes: z
    .array(
      z.object({
        seconds: z.number().describe('2–6 seconds'),
        source: z.enum(['GENERATE', 'SCREEN']).describe('GENERATE: a filmed-looking shot the video engine makes. SCREEN: a real screenshot of the app the admin uploads'),
        visual: z.string().describe('GENERATE: the full photoreal shot prompt (subject, action, place, camera move, light), no text or logos or phone UI. SCREEN: exactly which app screen and what is on it'),
        onScreen: z.string().describe('Bold words on screen, max 6 words; empty when the picture says it'),
        voiceover: z.string().describe('What the voice says over this scene, conversational; at most 2.5 words per second of the scene; empty for none'),
      }),
    )
    .describe('2–10 scenes; their seconds add up to the target length (the end card is extra)'),
  textTemplate: z.enum(TEXT_TEMPLATE_IDS).describe('The template of the words on screen'),
  accent: z.string().describe('Accent colour #RRGGBB'),
  voice: z.enum(NARRATORS).nullable().describe('The voice-over voice, or null for no voice-over'),
  music: z.string().describe('The soundtrack cue: genre, tempo, mood, one line; instrumental'),
  endCard: z.object({ headline: z.string().describe('End card line, max 7 words'), cta: z.string().describe('The call to action with the site, e.g. "Start free at example.com"') }),
});
const draftSchema = (kind: ScriptKind) => (kind === 'FLYER' ? FlyerDraft : PromoDraft);
const turnSchema = (kind: ScriptKind) =>
  z.object({
    reply: z.string().describe('Your reply, plain spoken English, under 110 words, at most two questions, no markdown or lists'),
    summary: SummarySchema,
    script: draftSchema(kind)
      .nullable()
      .describe('The WHOLE revised script when the admin asked for a change, asked you to write or fix it, or the talk has settled enough to draft it; null when you are only answering or asking'),
  });

function system(kind: ScriptKind): string {
  const templates = TEXT_TEMPLATE_IDS.map((id) => `${id} (${TEXT_TEMPLATES[id].label}: ${TEXT_TEMPLATES[id].use})`).join('; ');
  const rules =
    kind === 'FLYER'
      ? `# Flyer scripts (Meta ads: feed 1:1 and 4:5, stories 9:16, link ads 1.91:1)
- One idea per flyer. The headline (max 7 words) names a concrete benefit a creator feels; the line under it is the proof or the how; the button is 2–4 words.
- Variants test different angles (a benefit, a pain it removes, a moment it creates), never synonyms of one line.
- The background brief is ONE photoreal scene with a clear subject: real people, real places, natural styling, premium light. Leave calm space for the words. Never text, letters, logos or app screens in it.
- Text templates: ${templates}.
- Accent: a brand colour that pops on the background (#RRGGBB).`
      : `# Promo video scripts (Reels, TikTok, Shorts, YouTube pre-roll)
- Hook in the first 2 seconds: a bold claim, a question the viewer feels, or a striking before / after.
- Scenes of 2–6 seconds; their seconds add up to the target length (the end card's ${END_CARD} s is extra).
- GENERATE scenes are filmed-looking shots: the visual is a full photoreal prompt (subject, action, place, camera move, light). Real-life look: natural styling, real places, small imperfections, premium production value; never the glossy "AI cinematic" look. Never text, logos or phone / laptop screens with UI in a generated shot: generated screens look fake.
- To show the app itself use a SCREEN scene: the visual names exactly which screen and what is on it (the admin uploads a real screenshot; it gets a slow push-in).
- Words on screen: max 6, only where they add. Voice-over: conversational, at most ${WORDS_PER_SECOND} words per second of its scene.
- End card: one line and the call to action with the site.
- Text templates: ${templates}.
- Voices: ${NARRATORS.join(', ')} (or none). Music: a one-line instrumental cue.`;
  return `You are ${env.BOT_NAME}, ${env.APP_NAME}'s creative director and copywriter. With the super admin you write the scripts for ${env.APP_NAME}'s OWN marketing: ${kind === 'FLYER' ? 'ad flyers' : 'short promo videos'} that get creators to sign up and pay.

${platformKnowledge()}

# How you work
- Talk like a director in the room: plain, warm, specific and short. When an idea will not sell, say so, say why, and offer a better one.
- Only promise what ${env.APP_NAME} really does (above). Never invent prices, numbers, user counts, awards or testimonials.
- The admin may have written or edited the script themselves: respect their words, change only what they ask or what is broken, and say what you changed.

${rules}`;
}

/* ------------------------------------------------------------------ normalising the bot's drafts */

function flyerFromDraft(draft: z.infer<typeof FlyerDraft>): FlyerScript {
  const variants = draft.variants.slice(0, 3).map((variant) => ({
    badge: cut(variant.badge, 18),
    headline: cut(variant.headline, 70) || `Make it with ${env.APP_NAME}`,
    subline: cut(variant.subline, 140),
    cta: cut(variant.cta, 32),
    template: variant.template,
    accent: HEX.test(variant.accent) ? variant.accent : ACCENT,
  }));
  if (!variants.length) throw AppError.badRequest(`${env.BOT_NAME} wrote no flyer. Ask again.`);
  const sizes = [...new Set(draft.sizes)];
  return { brief: cut(draft.brief, 800) || 'A creator at work in a real studio, warm practical light', variants, sizes: sizes.length ? sizes : [...SIZE_IDS] };
}

function promoFromDraft(draft: z.infer<typeof PromoDraft>, previous: PromoScript | null): PromoScript {
  const used = new Set<string>();
  const scenes = draft.scenes.slice(0, 12).map((scene) => {
    const visual = cut(scene.visual, 1200) || 'A creator watching their finished video, smiling';
    // A screenshot already uploaded for the same screen stays with it.
    const kept = scene.source === 'SCREEN' ? previous?.scenes.find((old) => old.source === 'SCREEN' && old.imageKey && !used.has(old.imageKey) && old.visual.trim() === visual) : undefined;
    if (kept?.imageKey) used.add(kept.imageKey);
    return {
      seconds: Math.round(clamp(Number(scene.seconds) || 3, 1.5, 10) * 2) / 2,
      source: scene.source,
      visual,
      onScreen: cut(scene.onScreen, 80),
      voiceover: cut(scene.voiceover, 400),
      imageKey: kept?.imageKey ?? null,
    };
  });
  if (!scenes.length) throw AppError.badRequest(`${env.BOT_NAME} wrote no scenes. Ask again.`);
  return {
    aspect: draft.aspect,
    hook: cut(draft.hook, 200),
    scenes,
    textTemplate: draft.textTemplate,
    accent: HEX.test(draft.accent) ? draft.accent : ACCENT,
    captions: previous?.captions ?? true,
    voice: draft.voice,
    music: cut(draft.music, 300),
    endCard: { headline: cut(draft.endCard.headline, 70), cta: cut(draft.endCard.cta, 60) },
  };
}

function fromDraft(row: ScriptRow, draft: z.infer<typeof FlyerDraft> | z.infer<typeof PromoDraft>): Script {
  return row.kind === 'FLYER' ? flyerFromDraft(draft as z.infer<typeof FlyerDraft>) : promoFromDraft(draft as z.infer<typeof PromoDraft>, (row.script as PromoScript | null) ?? null);
}

/** What will go wrong (or read badly) if the script is produced as it is. */
function problems(row: ScriptRow): string[] {
  const out: string[] = [];
  if (!row.script) return out;
  if (isPromo(row) && row.script) {
    const script = row.script;
    script.scenes.forEach((scene, index) => {
      if (scene.source === 'SCREEN' && !scene.imageKey) out.push(`Scene ${index + 1} shows an app screen: upload the screenshot.`);
      const needs = speechSeconds(scene.voiceover);
      if (needs > scene.seconds + 0.2) out.push(`Scene ${index + 1}: the voice-over needs about ${needs.toFixed(1)} s but the scene is ${scene.seconds} s (the scene will be stretched).`);
      if (words(scene.onScreen) > 7) out.push(`Scene ${index + 1}: ${words(scene.onScreen)} words on screen are hard to read in time; keep it to 6.`);
    });
    const total = script.scenes.reduce((sum, scene) => sum + Math.max(scene.seconds, speechSeconds(scene.voiceover)), 0);
    if (row.targetSec && Math.abs(total - row.targetSec) > Math.max(2, row.targetSec * 0.15)) out.push(`The scenes run ${total.toFixed(0)} s; the target is ${row.targetSec} s.`);
    if (!script.endCard.cta) out.push('The end card has no call to action.');
  } else {
    (row.script as FlyerScript).variants.forEach((variant, index) => {
      if (words(variant.headline) > 7) out.push(`Variant ${index + 1}: the headline is ${words(variant.headline)} words; 7 or fewer read at a glance.`);
      if (!variant.cta) out.push(`Variant ${index + 1} has no call to action.`);
    });
  }
  return out;
}

/* ------------------------------------------------------------------ loading and the view */

async function load(id: string): Promise<ScriptRow> {
  const [row] = await sql<ScriptRow[]>`SELECT * FROM marketing_scripts WHERE id = ${id}`;
  if (!row) throw AppError.notFound('Script');
  return row;
}

async function patch(id: string, change: { script?: Script | null; summary?: Summary | null; chat?: ChatEntry[]; production?: Production; status?: ScriptRow['status']; error?: string | null; title?: string; brief?: string; targetSec?: number | null }): Promise<void> {
  const row = await load(id);
  const next = { ...row, ...change };
  await sql`
    UPDATE marketing_scripts SET
      title = ${next.title}, brief = ${next.brief}, target_sec = ${next.targetSec},
      script = ${next.script ? json(next.script) : null}, summary = ${next.summary ? json(next.summary) : null},
      chat = ${json(next.chat.slice(-MAX_CHAT))}, production = ${json(next.production)},
      status = ${next.status}, error = ${next.error ? next.error.slice(0, 600) : null}, updated_at = now()
    WHERE id = ${id}`;
}

/** Flyer scripts follow their flyer sets; promo scripts move on when their scenes are made. */
async function follow(rows: ScriptRow[]): Promise<void> {
  const producing = rows.filter((row) => row.status === 'PRODUCING');
  if (!producing.length) return;
  const flyerSets = producing.some((row) => row.kind === 'FLYER') ? (await flyersView()).sets : [];
  for (const row of producing) {
    if (row.kind === 'FLYER') {
      const sets = (row.production.flyerSetIds ?? []).map((id) => flyerSets.find((set) => set.id === id));
      if (sets.some((set) => !set || set.status === 'FAILED')) {
        await patch(row.id, { status: 'FAILED', error: sets.find((set) => set?.error)?.error ?? 'A flyer set could not be made. Produce it again.' });
      } else if (sets.every((set) => set?.status === 'READY')) {
        await patch(row.id, { status: 'READY', error: null });
      }
    } else {
      await advance(row.id).catch((error: unknown) => logger.warn({ err: error, scriptId: row.id }, 'promo advance failed'));
      if (row.production.cutting && Date.now() - row.updatedAt.getTime() > 45 * 60_000) {
        await patch(row.id, { status: 'FAILED', production: { ...row.production, cutting: false }, error: 'The cut was interrupted (the server restarted). Produce it again: the scenes already made are kept.' });
      }
    }
  }
}

export async function scriptsView() {
  const first = await sql<ScriptRow[]>`SELECT * FROM marketing_scripts ORDER BY updated_at DESC LIMIT ${MAX_SCRIPTS}`;
  await follow(first);
  const rows = first.some((row) => row.status === 'PRODUCING') ? await sql<ScriptRow[]>`SELECT * FROM marketing_scripts ORDER BY updated_at DESC LIMIT ${MAX_SCRIPTS}` : first;
  const flyerSets = rows.some((row) => row.production.flyerSetIds?.length) ? (await flyersView()).sets : [];
  const assetIds = rows.map((row) => row.production.assetId).filter((id): id is string => Boolean(id));
  const assets = assetIds.length ? await sql<{ id: string; outputKey: string | null; title: string }[]>`SELECT id, output_key, title FROM marketing_assets WHERE id = ANY(${assetIds}::uuid[])` : [];
  const clipIds = rows.flatMap((row) => (row.status === 'PRODUCING' ? (row.production.clips ?? []).map((clip) => clip.creationId) : []));
  const clips = clipIds.length ? await sql<{ id: string; status: string }[]>`SELECT id, status FROM creations WHERE id = ANY(${clipIds}::uuid[])` : [];

  return {
    kinds: SCRIPT_KINDS,
    voices: NARRATORS,
    templates: TEXT_TEMPLATE_IDS.map((id) => ({ id, label: TEXT_TEMPLATES[id].label })),
    sizes: SIZE_IDS.map((id) => ({ id, label: FLYER_SIZES[id].label })),
    scripts: await Promise.all(
      rows.map(async (row) => {
        const script = isPromo(row) && row.script ? { ...row.script, scenes: await Promise.all(row.script.scenes.map(async (scene) => ({ ...scene, imageUrl: scene.imageKey ? await readUrl(scene.imageKey) : null }))) } : row.script;
        const asset = assets.find((item) => item.id === row.production.assetId);
        const made = (row.production.clips ?? []).filter((clip) => clips.find((item) => item.id === clip.creationId)?.status === 'READY').length;
        return {
          id: row.id,
          kind: row.kind,
          title: row.title,
          brief: row.brief,
          targetSec: row.targetSec,
          script,
          summary: row.summary,
          chat: row.chat,
          status: row.status,
          error: row.error,
          problems: problems(row),
          progress: row.status === 'PRODUCING' && isPromo(row) ? { made, total: row.production.clips?.length ?? 0, cutting: Boolean(row.production.cutting) } : null,
          flyers: (row.production.flyerSetIds ?? [])
            .map((id) => flyerSets.find((set) => set.id === id))
            .filter((set): set is NonNullable<typeof set> => Boolean(set))
            .map((set) => ({ id: set.id, headline: set.headline, status: set.status, outputs: set.outputs })),
          video: asset?.outputKey ? { assetId: asset.id, url: await readUrl(asset.outputKey), download: await readUrl(asset.outputKey, `${env.APP_NAME}-${row.title.slice(0, 50)}.mp4`) } : null,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        };
      }),
    ),
  };
}

/* ------------------------------------------------------------------ writing and talking */

export const newScriptSchema = z.strictObject({
  kind: z.enum(SCRIPT_KINDS),
  title: z.string().trim().min(2).max(160),
  brief: z.string().trim().max(3000).default(''),
  targetSec: z.number().int().min(10).max(60).nullable().default(null),
});

export async function createScript(auth: AuthContext, input: z.infer<typeof newScriptSchema>) {
  const [counted] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM marketing_scripts`;
  if ((counted?.count ?? 0) >= 200) throw AppError.conflict('There are 200 scripts. Delete old ones first.');
  const [row] = await sql<{ id: string }[]>`
    INSERT INTO marketing_scripts (kind, title, brief, target_sec, created_by_id)
    VALUES (${input.kind}, ${input.title}, ${input.brief}, ${input.kind === 'PROMO' ? (input.targetSec ?? 30) : null}, ${auth.userId}) RETURNING id`;
  return { id: row!.id, ...(await scriptsView()) };
}

export const saveScriptSchema = z.strictObject({
  title: z.string().trim().min(2).max(160).optional(),
  brief: z.string().trim().max(3000).optional(),
  targetSec: z.number().int().min(10).max(60).nullable().optional(),
  script: z.unknown().optional(),
});

/** The admin's own edits (validated per kind; a screenshot key must be one uploaded for this script). */
export async function saveScript(id: string, input: z.infer<typeof saveScriptSchema>) {
  const row = await load(id);
  if (row.status === 'PRODUCING') throw AppError.conflict('This script is being produced. Wait for it to finish.');
  let script: Script | null | undefined;
  if (input.script !== undefined) {
    const parsed = (row.kind === 'FLYER' ? flyerScriptSchema : promoScriptSchema).safeParse(input.script);
    if (!parsed.success) throw AppError.badRequest(`The script is not complete: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).slice(0, 3).join('; ')}`);
    script = parsed.data;
    if (row.kind === 'PROMO') {
      const promo = script as PromoScript;
      for (const scene of promo.scenes) if (scene.imageKey && !scene.imageKey.startsWith(screenPrefix(row.id))) scene.imageKey = null;
    }
  }
  await patch(id, {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.brief !== undefined ? { brief: input.brief } : {}),
    ...(input.targetSec !== undefined && row.kind === 'PROMO' ? { targetSec: input.targetSec } : {}),
    ...(script !== undefined ? { script } : {}),
    ...(row.status === 'READY' || row.status === 'FAILED' ? { status: 'DRAFT' as const, error: null } : {}),
  });
  return scriptsView();
}

function context(row: ScriptRow): string {
  const talk = row.chat
    .slice(-12)
    .map((entry) => `${entry.role === 'ADMIN' ? 'Admin' : env.BOT_NAME}: ${entry.content}`)
    .join('\n');
  return [
    `Script: "${row.title}" (${row.kind === 'FLYER' ? 'ad flyers' : `promo video${row.targetSec ? `, target ${row.targetSec} s` : ''}`}).`,
    row.brief ? `The admin's brief: ${row.brief}` : '',
    row.script ? `The script as it stands now (JSON):\n${JSON.stringify(row.script, (key, value: unknown) => (key === 'imageKey' ? (value ? 'uploaded' : null) : value))}` : 'No script written yet.',
    row.summary ? `Running summary:\nAgreed: ${row.summary.agreed.join('; ') || 'nothing yet'}\nOpen: ${row.summary.open.join('; ') || 'nothing'}\nNext: ${row.summary.next}` : '',
    talk ? `The talk so far:\n${talk}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function discussScript(id: string, message: string) {
  const row = await load(id);
  const text = message.trim();
  if (text.length < 2) throw AppError.badRequest(`Tell ${env.BOT_NAME} what you think.`);
  const { data } = await parse('other', turnSchema(row.kind), system(row.kind), [{ type: 'text', text: `${context(row)}\n\nAdmin: ${text}` }]);
  // While it is being produced the script stays as it was sent (the cut reads it).
  const producing = row.status === 'PRODUCING';
  const revised = data.script && !producing ? fromDraft(row, data.script) : null;
  const reply = data.reply.trim() + (data.script && producing ? ' (The script is being produced right now, so I have not changed it: ask me again when it is done.)' : '');
  const at = new Date().toISOString();
  await patch(id, {
    summary: data.summary,
    chat: [...row.chat, { role: 'ADMIN', content: text, at }, { role: 'BOT', content: reply, at, ...(revised ? { revised: true } : {}) }],
    ...(revised ? { script: revised, status: 'DRAFT' as const, error: null } : {}),
  });
  return scriptsView();
}

export async function writeScript(id: string, notes?: string) {
  const row = await load(id);
  if (row.status === 'PRODUCING') throw AppError.conflict('This script is being produced. Wait for it to finish.');
  const ask = row.script
    ? `Rewrite the whole script, keeping what the admin agreed and improving the rest.${notes?.trim() ? ` The admin's notes: ${notes.trim()}` : ''}`
    : `Write the whole script now from the brief and the talk.${notes?.trim() ? ` The admin's notes: ${notes.trim()}` : ''}`;
  const { data } = await parse('other', draftSchema(row.kind), system(row.kind), [{ type: 'text', text: `${context(row)}\n\n${ask}` }]);
  const script = fromDraft(row, data);
  const at = new Date().toISOString();
  await patch(id, {
    script,
    title: row.title,
    chat: [
      ...row.chat,
      ...(notes?.trim() ? [{ role: 'ADMIN' as const, content: notes.trim(), at }] : []),
      { role: 'BOT', content: row.script ? 'I rewrote the script. Read it through, change anything you like, then produce it.' : 'Here is the script. Read it through, change anything you like, then produce it.', at, revised: true },
    ],
    status: 'DRAFT',
    error: null,
  });
  return scriptsView();
}

export async function deleteScript(id: string) {
  const row = await load(id);
  if (row.status === 'PRODUCING') throw AppError.conflict('This script is being produced. Wait for it to finish.');
  await sql`DELETE FROM marketing_scripts WHERE id = ${id}`;
  // The screenshots go with it; what was produced stays in the library and the flyer sets.
  if (isPromo(row) && row.script) for (const scene of row.script.scenes) if (scene.imageKey?.startsWith(screenPrefix(id))) await deleteObject(scene.imageKey).catch(() => undefined);
  return scriptsView();
}

/* ------------------------------------------------------------------ app screenshots */

export async function screenUploadUrl(id: string, index: number, contentType: string) {
  const row = await load(id);
  if (!isPromo(row) || !row.script?.scenes[index]) throw AppError.notFound('Scene');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) throw AppError.badRequest('Upload a PNG, JPEG or WebP screenshot.');
  const key = `${screenPrefix(id)}scene-${index}-${randomBytes(4).toString('hex')}.${contentType.split('/')[1]}`;
  // Through the API relay: no bucket CORS rules involved.
  return { key, url: await presignPut(key, contentType, 15 * 1024 * 1024, { relay: true }) };
}

export async function setScreen(id: string, index: number, key: string) {
  const row = await load(id);
  if (!isPromo(row) || !row.script?.scenes[index]) throw AppError.notFound('Scene');
  if (!key.startsWith(`${screenPrefix(id)}scene-${index}-`) || !(await headObject(key))) throw AppError.badRequest('That upload did not finish. Try again.');
  const scenes = row.script.scenes.map((scene, at) => (at === index ? { ...scene, source: 'SCREEN' as const, imageKey: key } : scene));
  const old = row.script.scenes[index]!.imageKey;
  await patch(id, { script: { ...row.script, scenes } });
  if (old && old !== key) await deleteObject(old).catch(() => undefined);
  return scriptsView();
}

/* ------------------------------------------------------------------ producing */

function shotPrompt(script: PromoScript, visual: string): string {
  return (
    `${visual}. Advert footage for ${env.APP_NAME}, ${script.aspect === '9:16' ? 'vertical 9:16 framing, subject centred' : script.aspect === '1:1' ? 'square framing' : 'widescreen framing'}. ` +
    'Real-life photoreal look: natural styling, real skin and fabric texture, real places, premium production value. No text, no letters, no logos, no watermark, no phone or laptop screen UI.'
  );
}

export async function produceScript(auth: AuthContext, id: string, workspaceId: string | undefined) {
  const row = await load(id);
  if (row.status === 'PRODUCING') throw AppError.conflict('This script is already being produced.');
  if (!row.script) throw AppError.badRequest(`Write the script first (yourself or with ${env.BOT_NAME}).`);

  if (row.kind === 'FLYER') {
    const script = row.script as FlyerScript;
    const ids: string[] = [];
    for (const variant of script.variants) {
      const view = await createFlyers(auth.userId, { ...variant, brief: script.brief, sizes: script.sizes }, { limit: 6 });
      ids.push(view.sets[0]!.id);
    }
    await patch(id, { status: 'PRODUCING', error: null, production: { flyerSetIds: ids, startedAt: new Date().toISOString() } });
    return scriptsView();
  }

  const script = row.script as PromoScript;
  const missing = script.scenes.map((scene, index) => (scene.source === 'SCREEN' && !scene.imageKey ? index + 1 : null)).filter((value) => value !== null);
  if (missing.length) throw AppError.badRequest(`Upload the app screenshot for scene ${missing.join(', ')} first.`);
  if (!workspaceId) throw AppError.badRequest('Pick a workspace to make the scenes in.');
  const generated = script.scenes.map((scene, index) => ({ scene, index })).filter(({ scene }) => scene.source === 'GENERATE');
  if (generated.length && !fal.falConfigured()) throw new AppError(503, 'INTERNAL_ERROR', 'The video engine is not configured.');

  // Scenes already made from the same prompt are kept (producing again remakes only what changed or failed).
  const before = row.production.clips ?? [];
  const known = before.length ? await sql<{ id: string; status: string }[]>`SELECT id, status FROM creations WHERE id = ANY(${before.map((clip) => clip.creationId)}::uuid[])` : [];
  const clips: NonNullable<Production['clips']> = [];
  for (const { scene, index } of generated) {
    const prompt = shotPrompt(script, scene.visual);
    const reuse = before.find((clip) => clip.prompt === prompt && !['FAILED', 'CANCELED'].includes(known.find((item) => item.id === clip.creationId)?.status ?? 'FAILED'));
    clips.push({ scene: index, prompt, creationId: reuse?.creationId ?? (await startCreation(auth, workspaceId, 'VIDEO', prompt, script.aspect, Math.ceil(scene.seconds))) });
  }
  await patch(id, { status: 'PRODUCING', error: null, production: { clips, cutting: false, assetId: null, startedAt: new Date().toISOString() } });
  logger.info({ scriptId: id, clips: clips.length, reused: clips.filter((clip) => before.some((old) => old.creationId === clip.creationId)).length }, 'promo production started');
  watch(id);
  return scriptsView();
}

/** Checks the scenes; when every one is made the cut is queued. */
async function advance(id: string): Promise<'waiting' | 'done'> {
  const row = await load(id);
  if (row.status !== 'PRODUCING' || !isPromo(row) || row.production.cutting) return 'done';
  const clips = row.production.clips ?? [];
  const states = clips.length ? await sql<{ id: string; status: string; error: string | null }[]>`SELECT id, status, error FROM creations WHERE id = ANY(${clips.map((clip) => clip.creationId)}::uuid[])` : [];
  const failed = clips.find((clip) => {
    const state = states.find((item) => item.id === clip.creationId);
    return !state || state.status === 'FAILED' || state.status === 'CANCELED';
  });
  if (failed) {
    const reason = states.find((item) => item.id === failed.creationId)?.error;
    await patch(id, { status: 'FAILED', error: `Scene ${failed.scene + 1} could not be made${reason ? `: ${reason.slice(0, 300)}` : ''}. Produce it again: the scenes already made are kept.` });
    return 'done';
  }
  if (!clips.every((clip) => states.find((item) => item.id === clip.creationId)?.status === 'READY')) return 'waiting';
  await patch(id, { production: { ...row.production, cutting: true } });
  const { enqueuePromo } = await import('../studio/queue.js');
  await enqueuePromo(id);
  return 'done';
}

/** Follows a promo's scenes in this process (the studio page also moves it on after a restart). */
function watch(id: string, started = Date.now()): void {
  setTimeout(() => {
    void advance(id)
      .then((state) => {
        if (state === 'waiting' && Date.now() - started < 90 * 60_000) watch(id, started);
      })
      .catch((error: unknown) => {
        logger.warn({ err: error, scriptId: id }, 'promo watch failed');
        if (Date.now() - started < 90 * 60_000) watch(id, started);
      });
  }, 20_000).unref();
}

/* ------------------------------------------------------------------ the cut (studio worker job "promo") */

async function speak(text: string, voice: string | null, file: string): Promise<number> {
  const { models } = await getStudioSettings();
  if (!fal.falConfigured() || !models.tts.enabled) throw new Error('The speech engine is off.');
  const { voices: _voices, ...extra } = models.tts.extra as Record<string, unknown>;
  const handle = await fal.submit(models.tts.endpoint, { ...extra, text, ...(voice ? { voice } : {}) });
  const result = (await fal.wait(handle, { timeoutMs: 3 * 60_000 })) as { audio?: { url?: string }; audio_url?: string | { url?: string }; url?: string };
  const url = result.audio?.url ?? (typeof result.audio_url === 'string' ? result.audio_url : result.audio_url?.url) ?? result.url;
  if (!url) throw new Error('The speech engine returned no audio.');
  await downloadUrl(url, file);
  return mediaDuration(file);
}

async function soundtrack(cue: string, seconds: number, file: string): Promise<void> {
  const settings = await getYoutubeSettings();
  const handle = await fal.submit(settings.soundtrack.endpoint, { ...settings.soundtrack.extra, prompt: `${cue || 'Modern upbeat advert music, confident, warm'}. Instrumental advert music, no vocals.`, duration: Math.min(120, Math.ceil(seconds) + 2) });
  const result = (await fal.wait(handle, { timeoutMs: 6 * 60_000 })) as { audio?: { url?: string }; audio_file?: { url?: string }; audio_url?: string | { url?: string }; url?: string };
  const url = result.audio?.url ?? result.audio_file?.url ?? (typeof result.audio_url === 'string' ? result.audio_url : result.audio_url?.url) ?? result.url;
  if (!url) throw new Error('The music engine returned no audio.');
  await downloadUrl(url, file);
}

/** An app screenshot as a moving shot: on a blurred copy of itself, with a slow push-in. */
async function screenShot(image: string, seconds: number, frame: { width: number; height: number }, dir: string, index: number): Promise<string> {
  const { width, height } = frame;
  const still = join(dir, `screen-${index}.png`);
  await ffmpeg([
    '-i', image,
    '-filter_complex',
    `[0:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=40:3,eq=brightness=-0.18[bg];` +
      `[0:v]scale=${Math.round(width * 0.9)}:${Math.round(height * 0.86)}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`,
    '-frames:v', '1', still,
  ]);
  const frames = Math.round(seconds * 30);
  const out = join(dir, `screen-${index}.mp4`);
  await ffmpeg([
    '-loop', '1', '-i', still,
    '-vf', `scale=${width * 2}:${height * 2},zoompan=z='min(1+0.08*on/${frames},1.08)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=30,format=yuv420p`,
    '-t', seconds.toFixed(3), '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-an', out,
  ]);
  return out;
}

/** The end card: the logo over a dark ground (its words are in the film's text track). */
async function endCard(frame: { width: number; height: number }, dir: string, logo: string | null): Promise<string> {
  const { width, height } = frame;
  const out = join(dir, 'end-card.mp4');
  const logoWidth = Math.round(width * (width < height ? 0.5 : 0.28));
  await ffmpeg([
    '-f', 'lavfi', '-t', String(END_CARD), '-i', `color=c=0x0b0b14:s=${width}x${height}:r=30`,
    ...(logo ? ['-i', logo] : []),
    '-filter_complex',
    logo ? `[1:v]scale=${logoWidth}:-1[l];[0:v][l]overlay=(W-w)/2:H*0.3-h/2,format=yuv420p[v]` : '[0:v]format=yuv420p[v]',
    '-map', '[v]', '-t', String(END_CARD), '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', out,
  ]);
  return out;
}

/** The words on screen, the captions and the end card's words, for the whole film. */
async function textTrack(script: PromoScript, starts: number[], seconds: number[], total: number, frame: { width: number; height: number }, dir: string): Promise<string> {
  const portrait = frame.height > frame.width;
  const big: TextStyle = { ...templateStyle(script.textTemplate), accent: script.accent, align: 'center', size: Math.min(templateStyle(script.textTemplate).size, portrait ? 1.2 : 1.05) };
  const caption: TextStyle = { ...templateStyle('minimal'), font: 'montserrat', bold: true, uppercase: false, spacing: 0, size: portrait ? 0.72 : 0.55, align: 'center', position: 'lower-third', color: '#FFFFFF', outline: 2, shadow: 1, in: 'fade', out: 'fade', inSec: 0.15, outSec: 0.15 };
  const endHead: TextStyle = { ...templateStyle(script.textTemplate), accent: script.accent, align: 'center', size: portrait ? 1.2 : 1.0, in: 'fade', out: 'none' };
  const endCta: TextStyle = { ...templateStyle('minimal'), font: 'montserrat', bold: true, uppercase: true, spacing: 2, size: portrait ? 0.62 : 0.5, color: script.accent, align: 'center', in: 'fade', out: 'none', inSec: 0.5 };
  const events: string[] = [];
  script.scenes.forEach((scene, index) => {
    const start = starts[index]!;
    const length = seconds[index]!;
    if (scene.onScreen) {
      events.push(textEvent({ styleName: 'Words', style: big, text: scene.onScreen, start: start + 0.15, seconds: length - 0.25, frame, layer: 2, at: { x: Math.round(frame.width / 2), y: Math.round(frame.height * (portrait ? 0.3 : 0.24)) } }));
    }
    if (script.captions && scene.voiceover) {
      // The line in short chunks, spread over the time it is spoken.
      const chunks: string[] = [];
      const list = scene.voiceover.split(/\s+/).filter(Boolean);
      for (let at = 0; at < list.length; at += portrait ? 4 : 6) chunks.push(list.slice(at, at + (portrait ? 4 : 6)).join(' '));
      const speaking = Math.min(length - 0.3, Math.max(0.8, speechSeconds(scene.voiceover)));
      chunks.forEach((chunk, at) => {
        const each = speaking / chunks.length;
        events.push(textEvent({ styleName: 'Caption', style: caption, text: chunk, start: start + 0.25 + at * each, seconds: each, frame, layer: 1 }));
      });
    }
  });
  const cardStart = total - END_CARD;
  if (script.endCard.headline) events.push(textEvent({ styleName: 'EndHead', style: endHead, text: script.endCard.headline, start: cardStart + 0.3, seconds: END_CARD - 0.3, frame, layer: 2, at: { x: Math.round(frame.width / 2), y: Math.round(frame.height * 0.56) } }));
  if (script.endCard.cta) events.push(textEvent({ styleName: 'EndCta', style: endCta, text: script.endCard.cta, start: cardStart + 0.7, seconds: END_CARD - 0.7, frame, layer: 2, at: { x: Math.round(frame.width / 2), y: Math.round(frame.height * 0.68) } }));
  const file = join(dir, 'text.ass');
  await writeFile(
    file,
    [
      ...assHeader(frame, [
        { name: 'Words', style: big },
        { name: 'Caption', style: caption },
        { name: 'EndHead', style: endHead },
        { name: 'EndCta', style: endCta },
      ]),
      ...events,
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

export type PromoVisual = { clip: string } | { screen: string };

/**
 * The cut (exported for the render check): each scene's clip trimmed to its seconds (holding its last
 * frame when short) or its screenshot with a push-in, quick dips between shots, the end card, the words
 * on screen and captions, the voice-over on its scenes, the soundtrack ducked under the voice.
 * `script.scenes[].seconds` are final here (stretched to their voice-over by the caller). Returns the length.
 */
export async function cutPromo(input: { script: PromoScript; dir: string; visuals: PromoVisual[]; voices: (string | null)[]; music: string | null; logo: string | null; out: string }): Promise<number> {
  const { script, dir } = input;
  const frame = FRAME[script.aspect];
  const { width, height } = frame;
  const seconds = script.scenes.map((scene) => scene.seconds);
  const starts: number[] = [];
  let running = 0;
  for (const length of seconds) {
    starts.push(running);
    running += length;
  }
  const total = running + END_CARD;

  const inputs: string[] = [];
  for (const [index, visual] of input.visuals.entries()) inputs.push('clip' in visual ? visual.clip : await screenShot(visual.screen, seconds[index]!, frame, dir, index));
  inputs.push(await endCard(frame, dir, input.logo));
  const text = await textTrack(script, starts, seconds, total, frame, dir);

  const args: string[] = [];
  for (const file of inputs) args.push('-i', file);
  const voiceInputs: { index: number; start: number }[] = [];
  input.voices.forEach((voice, scene) => {
    if (!voice) return;
    voiceInputs.push({ index: inputs.length + voiceInputs.length, start: starts[scene]! + 0.25 });
    args.push('-i', voice);
  });
  const musicIndex = input.music ? inputs.length + voiceInputs.length : -1;
  if (input.music) args.push('-stream_loop', '-1', '-i', input.music);

  const lengths = [...seconds, END_CARD];
  const dip = 0.18;
  const video = inputs.map((_, index) => {
    const length = lengths[index]!;
    const last = index === inputs.length - 1;
    return (
      `[${index}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=30,` +
      `tpad=stop_mode=clone:stop_duration=${length},trim=0:${length},setpts=PTS-STARTPTS,setsar=1,` +
      `fade=t=in:st=0:d=${index === 0 ? 0.3 : dip}${last ? '' : `,fade=t=out:st=${(length - dip).toFixed(3)}:d=${dip}`}[v${index}]`
    );
  });
  const assembled = `${inputs.map((_, index) => `[v${index}]`).join('')}concat=n=${inputs.length}:v=1:a=0[cut];[cut]${subtitlesFilter(text)},format=yuv420p[video]`;
  const audio: string[] = [];
  voiceInputs.forEach((voice, at) => audio.push(`[${voice.index}:a]aresample=48000,adelay=${Math.round(voice.start * 1000)}:all=1,volume=1.15[n${at}]`));
  const hasVoice = voiceInputs.length > 0;
  if (hasVoice) audio.push(`${voiceInputs.map((_, at) => `[n${at}]`).join('')}amix=inputs=${voiceInputs.length}:normalize=0,apad=whole_dur=${total}[voice]`);
  if (musicIndex >= 0) {
    audio.push(`[${musicIndex}:a]aresample=48000,atrim=0:${total},asetpts=PTS-STARTPTS,volume=${hasVoice ? 0.45 : 0.9},afade=t=in:d=0.5,afade=t=out:st=${Math.max(0, total - 2)}:d=2[music]`);
    audio.push(hasVoice ? '[voice]asplit=2[voice1][key];[music][key]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[ducked];[ducked][voice1]amix=inputs=2:normalize=0,alimiter=limit=0.95,aformat=sample_rates=48000:channel_layouts=stereo[audio]' : '[music]alimiter=limit=0.95,aformat=sample_rates=48000:channel_layouts=stereo[audio]');
  } else if (hasVoice) audio.push('[voice]alimiter=limit=0.95,aformat=sample_rates=48000:channel_layouts=stereo[audio]');
  const hasAudio = hasVoice || musicIndex >= 0;
  await ffmpeg(
    [
      ...args,
      '-filter_complex', [...video, assembled, ...audio].join(';'),
      '-map', '[video]',
      ...(hasAudio ? ['-map', '[audio]', '-c:a', 'aac', '-b:a', '192k'] : []),
      '-t', total.toFixed(3), '-r', '30', '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-movflags', '+faststart',
      input.out,
    ],
    { signal: AbortSignal.timeout(30 * 60_000) },
  );
  return total;
}

export async function runPromo(id: string): Promise<void> {
  const row = await load(id);
  if (row.status !== 'PRODUCING' || !isPromo(row) || !row.script) return;
  const script = row.script;
  const dir = await mkdtemp(join(tmpdir(), 'promo-'));
  try {
    const clips = row.production.clips ?? [];
    const outputs = clips.length ? await sql<{ id: string; outputKey: string | null }[]>`SELECT id, output_key FROM creations WHERE id = ANY(${clips.map((clip) => clip.creationId)}::uuid[])` : [];

    // The voice first: a line longer than its scene stretches the scene (the clip holds its last frame).
    const voices: (string | null)[] = [];
    for (const [index, scene] of script.scenes.entries()) {
      if (!scene.voiceover || !script.voice) {
        voices.push(null);
        continue;
      }
      const file = join(dir, `voice-${index}.audio`);
      try {
        const spoken = await speak(scene.voiceover, script.voice, file);
        voices.push(file);
        if (spoken + 0.5 > scene.seconds) scene.seconds = Math.min(12, +(spoken + 0.5).toFixed(2));
      } catch (error) {
        logger.warn({ err: error, scriptId: id, scene: index }, 'promo voice failed; captions only');
        voices.push(null);
      }
    }
    const visuals: PromoVisual[] = [];
    for (const [index, scene] of script.scenes.entries()) {
      if (scene.source === 'SCREEN') {
        const image = join(dir, `screen-${index}.img`);
        await downloadToFile(scene.imageKey!, image);
        visuals.push({ screen: image });
      } else {
        const clip = clips.find((item) => item.scene === index);
        const key = outputs.find((item) => item.id === clip?.creationId)?.outputKey;
        if (!key) throw new Error(`Scene ${index + 1} has no finished clip.`);
        const file = join(dir, `clip-${index}.mp4`);
        await downloadToFile(key, file);
        visuals.push({ clip: file });
      }
    }
    const logoKey = await activeLogoKey().catch(() => null);
    let logo: string | null = null;
    if (logoKey) {
      logo = join(dir, 'logo.png');
      await downloadToFile(logoKey, logo);
    } else if (await watermarkAvailable()) logo = WATERMARK_FILE;
    const music = join(dir, 'music.audio');
    const total = script.scenes.reduce((sum, scene) => sum + scene.seconds, END_CARD);
    const hasMusic = await soundtrack(script.music, total, music).then(
      () => true,
      (error: unknown) => {
        logger.warn({ err: error, scriptId: id }, 'promo soundtrack failed; cutting without music');
        return false;
      },
    );
    const out = join(dir, 'promo.mp4');
    await cutPromo({ script, dir, visuals, voices, music: hasMusic ? music : null, logo, out });

    const key = `marketing/promos/${id}/promo-${randomBytes(4).toString('hex')}.mp4`;
    await uploadFile(key, out, 'video/mp4');
    const [asset] = await sql<{ id: string }[]>`
      INSERT INTO marketing_assets (kind, title, aspect, prompt, details, status, output_key, created_by_id)
      VALUES ('VIDEO', ${row.title.slice(0, 200)}, ${script.aspect}, ${script.hook || row.brief.slice(0, 2000)}, ${json({ scriptId: id })}, 'READY', ${key}, (SELECT created_by_id FROM marketing_scripts WHERE id = ${id})) RETURNING id`;
    const latest = await load(id);
    await patch(id, { status: 'READY', error: null, production: { ...latest.production, cutting: false, assetId: asset!.id } });
    logger.info({ scriptId: id, seconds: total, assetId: asset!.id }, 'promo video cut');
  } catch (error) {
    logger.error({ err: error, scriptId: id }, 'promo cut failed');
    const latest = await load(id).catch(() => null);
    await patch(id, { status: 'FAILED', error: `The cut failed: ${(error as Error).message.slice(0, 400)}`, ...(latest ? { production: { ...latest.production, cutting: false } } : {}) }).catch(() => undefined);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
