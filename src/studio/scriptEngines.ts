/**
 * Which AI writes: the engines behind every director / writer / reviewer call (director.ts `parse`).
 *
 * A super admin picks the main engine and, if they want, a backup on the AI models page. Both can be Claude
 * or any OpenAI-compatible service (OpenAI, Groq, custom). The backup answers when the main engine is out of
 * credit, its key is refused, or it stays down; an engine without credit is then skipped for ten minutes, so
 * not every request pays a failed call first.
 *
 *   nothing chosen  → Claude, as before (the hooks engine when it is Claude, else ANTHROPIC_API_KEY), else
 *                     whatever runs hooks & captions
 */
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { env } from '../config/env.js';
import { redis } from '../config/redis.js';
import { recordLlmUsage } from '../launch/wallet.js';
import { PROVIDER_LABEL, resolveEngine, type ResolvedEngine } from '../services/ai.service.js';
import { secret } from '../vault/secrets.js';
import { askOpenAi, EngineError, errorKind, type Answer, type Question } from './openaiEngine.js';

/* ------------------------------------------------------------------ which engines */

export interface Engines {
  main: ResolvedEngine | null;
  backup: ResolvedEngine | null;
}

export async function scriptEngines(): Promise<Engines> {
  const [chosen, hooks, backup] = await Promise.all([
    resolveEngine('director').catch(() => null),
    resolveEngine('hooks').catch(() => null),
    resolveEngine('directorBackup').catch(() => null),
  ]);
  const key = secret('ANTHROPIC_API_KEY');
  const main =
    chosen ??
    (hooks?.provider === 'ANTHROPIC' ? hooks : null) ??
    (key ? { provider: 'ANTHROPIC' as const, baseUrl: null, apiKey: key, model: env.CLAUDE_MODEL, label: `${env.CLAUDE_MODEL} · ${PROVIDER_LABEL.ANTHROPIC} (.env)` } : null) ??
    hooks;
  return main ? { main, backup } : { main: backup, backup: null };
}

const REST_SECONDS = 10 * 60;
const restKey = (engine: ResolvedEngine): string => `${env.APP_SLUG}:ai-rest:${createHash('sha256').update(`${engine.provider}|${engine.apiKey}`).digest('hex').slice(0, 24)}`;

/** Skips an engine for ten minutes (no credit, or its key is refused). */
export const restEngine = (engine: ResolvedEngine, why: string): Promise<unknown> => redis.set(restKey(engine), why, 'EX', REST_SECONDS).catch(() => undefined);
export const isResting = (engine: ResolvedEngine): Promise<string | null> => redis.get(restKey(engine)).catch(() => null);
export const wakeEngine = (engine: ResolvedEngine): Promise<unknown> => redis.del(restKey(engine)).catch(() => undefined);

/* ------------------------------------------------------------------ Claude */

/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5-5']);

async function askClaude(engine: ResolvedEngine, question: Question): Promise<Answer> {
  // authToken: null stops the SDK picking up an ANTHROPIC_AUTH_TOKEN from the shell.
  const client = new Anthropic({ apiKey: engine.apiKey, authToken: null });
  try {
    const response = await client.beta.messages.parse({
      model: engine.model,
      max_tokens: 16000,
      ...(FALLBACK_MODELS.has(engine.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      thinking: { type: 'adaptive' },
      output_config: { effort: question.effort, format: betaZodOutputFormat(question.schema) },
      system: question.cache ? [{ type: 'text' as const, text: question.system, cache_control: { type: 'ephemeral' as const } }] : question.system,
      messages: [{ role: 'user', content: question.content }],
    });
    const usage = response.usage;
    void recordLlmUsage({
      source: question.source,
      provider: 'ANTHROPIC',
      model: response.model,
      inputTokens: usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
    });
    return { data: response.parsed_output ?? null, refused: response.stop_reason === 'refusal', stop: response.stop_reason ?? 'no output', model: response.model };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof Anthropic.APIError ? error.status : undefined;
    const kind = error instanceof Anthropic.APIError ? errorKind(status, message) : 'other';
    throw new EngineError(message, status, kind);
  }
}

export const askEngine = (engine: ResolvedEngine, question: Question): Promise<Answer> => (engine.provider === 'ANTHROPIC' ? askClaude(engine, question) : askOpenAi(engine, question, (usage) => void recordLlmUsage({ source: question.source, provider: engine.provider, ...usage })));

/** For the AI models page: one tiny real request, the way scripts are asked for. Proves key, model and credit. */
export async function testEngine(engine: ResolvedEngine): Promise<{ ok: boolean; detail: string }> {
  const started = Date.now();
  try {
    const schema = z.object({ title: z.string(), mood: z.enum(['calm', 'bold']), note: z.string().optional() });
    const answer = await askEngine(engine, { source: 'handshake', schema, system: 'You name music video scenes.', content: [{ type: 'text', text: 'A singer on a rooftop at dusk. Give a title of two words and the mood.' }], effort: 'low', cache: false });
    if (!answer.data) return { ok: false, detail: `It answered nothing usable (${answer.stop}).` };
    await wakeEngine(engine);
    return { ok: true, detail: `${answer.model} answered in ${((Date.now() - started) / 1000).toFixed(1)} s.` };
  } catch (error) {
    const kind = error instanceof EngineError ? error.kind : 'other';
    const message = (error instanceof Error ? error.message : String(error)).replaceAll(engine.apiKey, '***').slice(0, 240);
    return { ok: false, detail: kind === 'no-credit' ? `Out of credit: top up this account. ${message}` : kind === 'key' ? `The key was refused. ${message}` : message };
  }
}
