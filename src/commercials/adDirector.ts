/**
 * VeloBot as a commercial director (the AI calls of the commercials studio).
 *
 *   discuss()      one turn of the director's room: a short spoken-style reply
 *                  (it may be read aloud) AND the updated running summary
 *                  (agreed / still open / next step), in the same call, so the
 *                  conversation never re-sends a growing history to summarise.
 *   writeScript()  the ad script from company + product (with its photos) +
 *                  objective + general rules + the approved summary, held to
 *                  the ad's length (never over 60 s).
 * Token cost is charged by the caller (ads.ts) per call.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { env } from '../config/env.js';
import { budgetTable, halfUp, speechNeed, SPEECH_TAIL, splitLongLines, trimSpeech, WORDS_PER_SECOND } from '../media/speechFit.js';
import { logger } from '../utils/logger.js';
import { parse, photoBlock } from '../studio/director.js';
import type { CompanyRow } from './companies.js';
import type { ProductRow } from './products.js';
import { MAX_AD_SECONDS, scriptSchema, type AdRules, type AdScript } from './schemas.js';

export interface AdBrief {
  objective: string;
  platform: string;
  lengthSec: number;
  goal: string;
  callToAction: string;
  rules: AdRules;
}

export interface DirectorSummary {
  agreed: string[];
  open: string[];
  next: string;
}

const SummarySchema = z.object({
  agreed: z.array(z.string()).describe('Decisions the client and director agreed, short bullet phrases'),
  open: z.array(z.string()).describe('Questions still open, short'),
  next: z.string().describe('The single next step, one sentence'),
});

const TurnSchema = z.object({
  reply: z
    .string()
    .describe('The director’s reply: warm, plain spoken English (it may be read aloud), under 90 words, at most two questions, no lists or markdown'),
  summary: SummarySchema,
});

function context(company: CompanyRow, product: ProductRow, brief: AdBrief): string {
  const rules = brief.rules;
  const cast = (rules.characters ?? [])
    .map((character) => `${character.name}${character.role ? ` (${character.role})` : ''}: ${[character.age, character.gender, character.look].filter(Boolean).join(', ')}${character.voice ? `; voice ${[character.voice.language, character.voice.accent, character.voice.tone].filter(Boolean).join(', ')}` : ''}`)
    .join('\n');
  return [
    `Company: ${company.name}${company.industry ? ` (${company.industry})` : ''}. ${company.description}`.trim(),
    company.tone ? `Brand tone: ${company.tone}` : '',
    `Product: ${product.name}${product.category ? ` · ${product.category}` : ''}${product.price ? ` · ${product.price}` : ''}. ${product.description}`.trim(),
    product.usps.length ? `Selling points: ${product.usps.join('; ')}` : '',
    Object.keys(product.audience).length ? `Audience: ${Object.entries(product.audience).map(([key, value]) => `${key} ${value}`).join(', ')}` : '',
    `Objective: ${brief.objective.toLowerCase().replace('_', ' ')} · platform ${brief.platform.toLowerCase()} · length ${brief.lengthSec} s (hard limit ${MAX_AD_SECONDS} s).`,
    brief.goal ? `Goal in the client's words: ${brief.goal}` : '',
    brief.callToAction ? `Call to action: ${brief.callToAction}` : '',
    `General rules every scene follows: ${[
      rules.environment && `environment ${rules.environment}`,
      rules.location && `location ${rules.location}`,
      rules.country && `country ${rules.country}`,
      rules.castEthnicity && `cast ${rules.castEthnicity}`,
      rules.language && `language ${rules.language}`,
      rules.accent && `accent ${rules.accent}`,
      rules.education && `education / register ${rules.education}`,
      rules.composure && `composure ${rules.composure}`,
      rules.costume && `costume ${rules.costume}`,
      rules.dressSense && `dress sense ${rules.dressSense}`,
      rules.music && `music ${rules.music}`,
    ]
      .filter(Boolean)
      .join('; ') || 'none set'}`,
    cast ? `Default cast:\n${cast}` : 'No fixed cast yet.',
  ]
    .filter(Boolean)
    .join('\n');
}

const DISCUSS_SYSTEM = `You are ${env.BOT_NAME}, an award-winning commercial director, in a pre-production meeting with a client. ` +
  'Lead the conversation: understand the product, the audience and what the ad must achieve, then shape the idea (the hook in the first 2 seconds, the story, the proof, the call to action). ' +
  'Ask at most two focused questions per turn; propose concrete ideas, not generic ones; respect the general rules and the length limit. ' +
  'Keep the running summary up to date: what is agreed, what is still open, and the next step. When nothing important is open, say the summary is ready to approve.';

export async function discuss(input: { company: CompanyRow; product: ProductRow; brief: AdBrief; summary: DirectorSummary | null; recent: { author: string; content: string }[]; message: string }) {
  const history = input.recent.map((item) => `${item.author === 'CREATOR' ? 'CLIENT' : 'DIRECTOR'}: ${item.content}`).join('\n');
  const { data, engine } = await parse('commercial', TurnSchema, DISCUSS_SYSTEM, [
    { type: 'text', text: context(input.company, input.product, input.brief) },
    { type: 'text', text: `Running summary so far: ${input.summary ? JSON.stringify(input.summary) : 'none yet (first turn)'}` },
    { type: 'text', text: history ? `Recent turns:\n${history}` : 'This is the first message.' },
    { type: 'text', text: `CLIENT: ${input.message}` },
  ]);
  return { ...data, engine };
}

const SCRIPT_SYSTEM = `You are ${env.BOT_NAME}, a top commercial director and copywriter. Write a shootable ad script. ` +
  'Hook in the first 2 seconds; one clear idea; show the product exactly as it is (its real look, packaging and colours from the photos); proof or benefit; a clear call to action at the end. ' +
  `Scenes are 2-8 seconds each and the total MUST NOT exceed the requested length (never more than ${MAX_AD_SECONDS} s). ` +
  'Every visual is a concrete, filmable shot description following the general rules (setting, cast, wardrobe, language, accent); real-life look, never "AI cinematic". ' +
  `Spoken lines are natural, in the requested language and accent, and MUST be sayable in their scene's time: ${budgetTable([2, 3, 5, 8, 10])}. ` +
  'A thought longer than one scene goes over two scenes (the same speaker carries on in the next shot); never cram it into one, or the shot runs out before the words do. ' +
  'In "why", explain in plain words why this script fits the objective and audience.';

export async function writeScript(input: { company: CompanyRow; product: ProductRow; brief: AdBrief; summary: DirectorSummary | null; productPhotoKeys: string[]; notes?: string | undefined }): Promise<AdScript & { engine: string }> {
  const photos = await Promise.all(input.productPhotoKeys.slice(0, 2).map((key) => photoBlock(key).catch(() => null)));
  const content: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: 'text', text: context(input.company, input.product, input.brief) },
    { type: 'text', text: `Agreed in the director's room: ${input.summary ? JSON.stringify(input.summary) : 'nothing recorded; use the brief'}` },
    ...(input.notes ? [{ type: 'text' as const, text: `Extra notes from the client for this version: ${input.notes}` }] : []),
    ...(photos.some(Boolean) ? [{ type: 'text' as const, text: 'Product photos (show it exactly like this):' }, ...photos.filter((block): block is NonNullable<typeof block> => Boolean(block))] : []),
  ];
  const first = await parse('commercial', scriptSchema, SCRIPT_SYSTEM, content);
  let fitted = fitAdScript(first.data, input.brief.lengthSec);
  let engine = first.engine;
  if (fitted.problems.length) {
    // One repair round: the draft's lines don't fit the ad; the director shortens them knowingly.
    const retry = await parse('commercial', scriptSchema, SCRIPT_SYSTEM, [
      ...content,
      { type: 'text', text: `Your previous draft:\n${JSON.stringify(first.data)}` },
      { type: 'text', text: `It cannot be filmed as written: ${fitted.problems.join(' ')} Rewrite it so every line is sayable in its scene and all the spoken lines fit the ${Math.min(MAX_AD_SECONDS, input.brief.lengthSec)} s together. Shorter, sharper lines; keep the idea.` },
    ]);
    const again = fitAdScript(retry.data, input.brief.lengthSec);
    if (again.problems.length <= fitted.problems.length) {
      fitted = again;
      engine = retry.engine;
    }
  }
  // Still too much to say: the longest lines lose their last words (never squeezed into a short shot).
  if (fitted.problems.length) {
    logger.warn({ problems: fitted.problems }, 'ad script lines trimmed to fit the ad');
    fitted = { script: trimToFit(fitted.script, input.brief.lengthSec), problems: [], splits: fitted.splits };
  }
  return { ...fitted.script, engine };
}

/** A scene of an ad is filmed in one generation: 2-10 s (half seconds), at most 12 scenes. */
export const AD_SCENE_MIN = 2;
export const AD_SCENE_MAX = 10;
export const AD_MAX_SCENES = 12;

const lineOf = (scene: { line?: string | undefined }): string => scene.line?.trim() ?? '';
/** The shortest a scene can be: its line said in full (silent scenes 2 s). */
const floorOf = (scene: { line?: string | undefined }): number => Math.min(AD_SCENE_MAX, Math.max(AD_SCENE_MIN, halfUp(speechNeed(lineOf(scene)))));

/**
 * Holds the script to the ad length WITHOUT ever giving a line less time than it takes to say:
 *
 *   1. a line too long for one shot (over 10 s) is spread over consecutive scenes, split at its
 *      sentences / clauses (the same speaker carries on; the next shot continues the moment)
 *   2. every scene is at least as long as its line (silent scenes 2 s)
 *   3. over the ad length: only the time beyond what the lines need is taken back, then silent
 *      middle scenes go (the hook and the call to action stay)
 *
 * What still cannot fit (the lines alone need more than the ad, or more than 12 scenes) comes back
 * in `problems`, in words the creator can act on: never a line squeezed into a short shot.
 */
export function fitAdScript(script: AdScript, lengthSec: number): { script: AdScript; problems: string[]; splits: { index: number; into: number }[] } {
  const limit = Math.min(MAX_AD_SECONDS, lengthSec);
  const round = (value: number): number => Math.round(Math.min(AD_SCENE_MAX, Math.max(AD_SCENE_MIN, value)) * 2) / 2;
  const { items, splits } = splitLongLines(script.scenes, {
    line: lineOf,
    maxSpeech: () => AD_SCENE_MAX - SPEECH_TAIL,
    piece: (scene, line, index, count) => ({
      ...scene,
      line,
      seconds: scene.seconds,
      ...(index > 0
        ? {
            visual: `Continues the previous shot (same place, people, wardrobe and light)${scene.speaker ? `: ${scene.speaker} carries on speaking` : ''}. ${scene.visual}`.slice(0, 1200),
            camera: `${scene.camera ? `${scene.camera}; ` : ''}a new angle on the same moment (part ${index + 1} of ${count})`.slice(0, 200),
            onScreenText: undefined,
          }
        : {}),
    }),
  });
  let scenes = items.map((scene) => ({ ...scene, seconds: round(Math.max(scene.seconds, floorOf(scene))) }));
  const sum = (): number => scenes.reduce((total, scene) => total + scene.seconds, 0);
  if (sum() > limit + 0.01) {
    // Take back only the slack above each scene's floor, in proportion.
    const floors = scenes.map(floorOf);
    const slack = scenes.reduce((total, scene, index) => total + (scene.seconds - floors[index]!), 0);
    const excess = sum() - limit;
    if (slack > 0) {
      const share = Math.min(1, excess / slack);
      scenes = scenes.map((scene, index) => ({ ...scene, seconds: Math.max(floors[index]!, round(scene.seconds - (scene.seconds - floors[index]!) * share)) }));
    }
    // Rounding can still overshoot by a half second or two: trim from the scenes with the most slack.
    for (let guard = 0; sum() > limit + 0.01 && guard < 200; guard += 1) {
      const roomiest = scenes.reduce((best, scene, index) => (scene.seconds - floors[index]! > scenes[best]!.seconds - floors[best]! ? index : best), 0);
      if (scenes[roomiest]!.seconds - floors[roomiest]! < 0.5) break;
      scenes[roomiest] = { ...scenes[roomiest]!, seconds: scenes[roomiest]!.seconds - 0.5 };
    }
    // Still too long: silent middle scenes go (the hook and the call to action stay).
    for (let index = scenes.length - 2; index >= 1 && sum() > limit + 0.01; index -= 1) {
      if (!lineOf(scenes[index]!)) scenes.splice(index, 1);
    }
  }
  const problems: string[] = [];
  const spoken = scenes.reduce((total, scene) => total + (lineOf(scene) ? floorOf(scene) : 0), 0);
  if (sum() > limit + 0.01) {
    const over = sum() - limit;
    problems.push(
      `The spoken lines need about ${spoken.toFixed(1)} s of scenes but this ad is ${limit} s: cut about ${Math.max(1, Math.ceil(over * WORDS_PER_SECOND))} words` +
        (lengthSec < MAX_AD_SECONDS ? ` (or raise the length on the brief, up to ${MAX_AD_SECONDS} s).` : '.'),
    );
  }
  if (scenes.length > AD_MAX_SCENES) problems.push(`Said in time, the lines need ${scenes.length} scenes; an ad has at most ${AD_MAX_SCENES}. Shorten the longest lines.`);
  return { script: { ...script, scenes }, problems, splits };
}

/** Last resort for the director's own draft: the longest lines lose their last words until it fits. */
function trimToFit(script: AdScript, lengthSec: number): AdScript {
  let current = script;
  for (let guard = 0; guard < 60; guard += 1) {
    const fitted = fitAdScript(current, lengthSec);
    if (!fitted.problems.length) return fitted.script;
    const scenes = fitted.script.scenes;
    const longest = scenes.reduce((best, scene, index) => (speechNeed(lineOf(scene)) > speechNeed(lineOf(scenes[best]!)) ? index : best), 0);
    const line = lineOf(scenes[longest]!);
    if (!line) return fitted.script;
    const shorter = trimSpeech(line, Math.max(0.8, speechNeed(line) - SPEECH_TAIL - 1.2));
    current = { ...fitted.script, scenes: scenes.map((scene, index) => (index === longest ? { ...scene, line: shorter === line ? '' : shorter } : scene)) };
  }
  return fitAdScript(current, lengthSec).script;
}
