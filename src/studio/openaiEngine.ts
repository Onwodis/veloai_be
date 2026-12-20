/**
 * Asking OpenAI, or a service that speaks its language (Groq, custom), the questions the director asks Claude:
 * the same words and pictures in, an answer of exactly the same shape out. No database and no settings here
 * (scriptEngines.ts decides who is asked and counts the usage).
 */
import type Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { UsageSource } from '../launch/wallet.js';
import type { ResolvedEngine } from '../services/ai.service.js';
import { logger } from '../utils/logger.js';

export type Content = Anthropic.Beta.BetaContentBlockParam;

export interface Question<S extends z.ZodType = z.ZodType> {
  source: UsageSource;
  schema: S;
  system: string;
  content: Content[];
  effort: 'low' | 'medium' | 'high';
  /** Marks the system prompt for prompt caching (Claude; OpenAI caches by itself). */
  cache: boolean;
}

export interface Answer {
  /** Null: refused, or cut off (`stop` says which). */
  data: unknown;
  refused: boolean;
  stop: string;
  model: string;
}

/** What went wrong at the provider, the same for all of them. */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    /** Out of credit, or the key was refused: trying again does not help, another engine does. */
    readonly kind: 'no-credit' | 'key' | 'busy' | 'other',
  ) {
    super(message);
  }
}

const NO_CREDIT = /credit balance is too low|insufficient.?(credit|funds|quota)|exceeded your current quota|billing/i;

export function errorKind(status: number | undefined, message: string): EngineError['kind'] {
  // OpenAI says "no credit" with a 429, the same code as "slow down": the words decide first.
  if (status === 402 || NO_CREDIT.test(message)) return 'no-credit';
  if (status === 401 || status === 403) return 'key';
  if (status === undefined || status === 408 || status === 429 || status >= 500) return 'busy';
  return 'other';
}

/* ------------------------------------------------------------------ OpenAI and compatible */

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const typeOf = (value: unknown): string => (value === null ? 'null' : typeof value);

/**
 * The answer's shape the way OpenAI's strict mode wants it: every field required (an optional one may be
 * null instead), no extra fields, and a type on every list of choices.
 */
export function strictSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!isObject(node)) return node;
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' || key === '$defs') out[key] = Object.fromEntries(Object.entries(value as Json).map(([name, item]) => [name, strictSchema(item)]));
    else out[key] = key === 'items' || key === 'anyOf' || key === 'allOf' ? strictSchema(value) : value;
  }
  const choices = Array.isArray(out['enum']) ? out['enum'] : 'const' in out ? [out['const']] : null;
  if (choices && !out['type']) {
    const types = [...new Set(choices.map(typeOf))];
    out['type'] = types.length === 1 ? types[0] : types;
  }
  if (isObject(out['properties'])) {
    const properties = out['properties'];
    const required = new Set(Array.isArray(node['required']) ? (node['required'] as string[]) : []);
    for (const [name, item] of Object.entries(properties)) if (!required.has(name)) properties[name] = { anyOf: [item, { type: 'null' }] };
    out['required'] = Object.keys(properties);
    out['additionalProperties'] = false;
  }
  return out;
}

/** Takes the nulls out again where a field was optional, so the answer fits our own schema. */
export function dropNulls(value: unknown, schema: unknown, root: unknown = schema): unknown {
  if (!isObject(schema)) return value;
  const ref = schema['$ref'];
  if (typeof ref === 'string') {
    const defs = isObject(root) && isObject(root['$defs']) ? root['$defs'] : {};
    return dropNulls(value, ref === '#' ? root : defs[ref.split('/').at(-1)!], root);
  }
  if (Array.isArray(schema['anyOf'])) return schema['anyOf'].reduce<unknown>((current, option) => dropNulls(current, option, root), value);
  if (Array.isArray(value)) return value.map((item) => dropNulls(item, schema['items'], root));
  if (!isObject(value) || !isObject(schema['properties'])) return value;
  const properties = schema['properties'];
  const required = Array.isArray(schema['required']) ? (schema['required'] as string[]) : [];
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name, item]) => !(item === null && name in properties && !required.includes(name)))
      .map(([name, item]) => [name, dropNulls(item, properties[name], root)]),
  );
}

type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

/** Our words and pictures as chat parts. */
export function chatParts(content: readonly Content[]): ChatPart[] {
  return content.map((block): ChatPart => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    if (block.type === 'image' && block.source.type === 'base64') return { type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } };
    if (block.type === 'image' && block.source.type === 'url') return { type: 'image_url', image_url: { url: block.source.url } };
    throw new EngineError(`This engine cannot read a "${block.type}" block`, undefined, 'other');
  });
}

interface ChatResponse {
  model?: string;
  choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string; code?: string | null };
}

export type OnUsage = (usage: { model: string; inputTokens: number; outputTokens: number }) => void;

const TIMEOUT_MS = 5 * 60_000;

async function chat(engine: ResolvedEngine, body: Json, onUsage: OnUsage): Promise<ChatResponse> {
  let response: Response;
  try {
    response = await fetch(`${engine.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${engine.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new EngineError(error instanceof Error ? error.message : String(error), undefined, 'busy');
  }
  const data = (await response.json().catch(() => ({}))) as ChatResponse;
  if (data.usage) {
    onUsage({ model: data.model ?? engine.model, inputTokens: data.usage.prompt_tokens ?? 0, outputTokens: data.usage.completion_tokens ?? 0 });
  }
  if (!response.ok) {
    // The key is never part of what is logged or mailed, even when a provider repeats it.
    const message = `${data.error?.code ?? ''} ${data.error?.message ?? 'no detail'}`.trim().replaceAll(engine.apiKey, '***');
    throw new EngineError(message, response.status, errorKind(response.status, message));
  }
  return data;
}

/** Reasoning models: how hard to think is asked for, not left to the default. */
const THINKS = /^(?:gpt-5|o\d)/i;

export async function askOpenAi(engine: ResolvedEngine, question: Question, onUsage: OnUsage): Promise<Answer> {
  const ours = betaZodOutputFormat(question.schema).schema;
  let body: Json = {
    model: engine.model,
    max_completion_tokens: 16000,
    ...(THINKS.test(engine.model) ? { reasoning_effort: question.effort } : {}),
    messages: [
      { role: 'system', content: question.system },
      { role: 'user', content: chatParts(question.content) },
    ],
    response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: strictSchema(ours) } },
  };
  /** Not every compatible service knows every option: the one it names is left out, once each. */
  const send = async (): Promise<ChatResponse> => {
    for (;;) {
      try {
        return await chat(engine, body, onUsage);
      } catch (error) {
        if (!(error instanceof EngineError) || error.status !== 400) throw error;
        if ('reasoning_effort' in body && /reasoning/i.test(error.message)) {
          const { reasoning_effort: _effort, ...rest } = body;
          body = rest;
        } else if ('max_completion_tokens' in body && /max_(completion_)?tokens/i.test(error.message)) {
          const { max_completion_tokens: limit, ...rest } = body;
          body = { ...rest, max_tokens: limit };
        } else if ((body['response_format'] as Json)['type'] === 'json_schema' && /response_format|json_schema|schema/i.test(error.message)) {
          logger.warn({ model: engine.model, message: error.message.slice(0, 300) }, 'strict answers not accepted: asking for plain JSON');
          body = {
            ...body,
            response_format: { type: 'json_object' },
            messages: [...(body['messages'] as unknown[]), { role: 'user', content: `Answer with only one JSON object of exactly this JSON Schema:\n${JSON.stringify(ours)}` }],
          };
        } else throw error;
      }
    }
  };

  for (let attempt = 0; ; attempt += 1) {
    const data = await send();
    const choice = data.choices?.[0];
    const model = data.model ?? engine.model;
    const stop = choice?.finish_reason ?? 'no output';
    if (choice?.message?.refusal || stop === 'content_filter') return { data: null, refused: true, stop: 'refusal', model };
    const text = choice?.message?.content ?? '';
    if (!text || stop === 'length') return { data: null, refused: false, stop, model };
    let problem: string;
    try {
      const parsed = question.schema.safeParse(dropNulls(JSON.parse(text), ours));
      if (parsed.success) return { data: parsed.data, refused: false, stop, model };
      problem = z.prettifyError(parsed.error).slice(0, 1200);
    } catch {
      problem = 'It was not valid JSON.';
    }
    // Limits (a longest list, a highest number) are only words to these models: one correction, then give up.
    if (attempt) throw new EngineError(`${engine.model} answered in the wrong shape: ${problem.slice(0, 160)}`, undefined, 'other');
    body = { ...body, messages: [...(body['messages'] as unknown[]), { role: 'assistant', content: text }, { role: 'user', content: `That answer did not fit. Give the whole answer again with this corrected:\n${problem}` }] };
  }
}
