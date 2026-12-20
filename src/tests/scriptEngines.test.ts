/**
 * Scripts by OpenAI instead of Claude: same question, same shape of answer. Against a fake provider on this
 * computer; no real key, no database.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import type { ResolvedEngine } from '../services/ai.service.js';
import { askOpenAi, dropNulls, EngineError, errorKind, strictSchema, type Question } from '../studio/openaiEngine.js';

type Sent = Record<string, any>;
interface Reply {
  status?: number;
  body: unknown;
}

const answer = (value: unknown, extra: Record<string, unknown> = {}): Reply => ({
  body: { model: 'gpt-test', choices: [{ finish_reason: 'stop', message: { content: typeof value === 'string' ? value : JSON.stringify(value) }, ...extra }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
});
const failure = (status: number, message: string, code: string | null = null): Reply => ({ status, body: { error: { message, code } } });

let server: Server;
let engine: ResolvedEngine;
let replies: Reply[] = [];
let sent: Sent[] = [];

before(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      sent.push(JSON.parse(raw) as Sent);
      const reply = replies.shift() ?? failure(500, 'nothing left to answer');
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  engine = { provider: 'OPENAI', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'sk-secret-key', model: 'gpt-5-test', label: 'test' };
});
after(() => server.close());

const schema = z.object({
  title: z.string().max(20),
  mood: z.enum(['calm', 'bold']),
  note: z.string().optional(),
  parts: z.array(z.object({ text: z.string(), seconds: z.number().min(1).max(10), place: z.string().nullable() })).max(3),
});
const question = (): Question => ({ source: 'other', schema, system: 'Be brief.', content: [{ type: 'text', text: 'A rooftop.' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }], effort: 'low', cache: true });
const good = { title: 'Rooftop', mood: 'calm', note: null, parts: [{ text: 'She sings', seconds: 4, place: null }] };
const run = async (...next: Reply[]) => {
  replies = next;
  sent = [];
  const usage: number[] = [];
  const result = await askOpenAi(engine, question(), (item) => usage.push(item.inputTokens + item.outputTokens));
  return { result, usage };
};

/** What OpenAI's strict mode refuses. */
function lint(node: any, path = '$'): string[] {
  if (typeof node !== 'object' || node === null) return [];
  const bad: string[] = [];
  if (!node.$ref && !node.anyOf && !node.type) bad.push(`${path}: no type`);
  if (node.type === 'object') {
    if (node.additionalProperties !== false) bad.push(`${path}: extra fields allowed`);
    if (JSON.stringify(Object.keys(node.properties).sort()) !== JSON.stringify([...node.required].sort())) bad.push(`${path}: not every field is required`);
    for (const [name, item] of Object.entries(node.properties)) bad.push(...lint(item, `${path}.${name}`));
  }
  for (const option of node.anyOf ?? []) bad.push(...lint(option, `${path}|`));
  if (node.items) bad.push(...lint(node.items, `${path}[]`));
  for (const [name, item] of Object.entries(node.$defs ?? {})) bad.push(...lint(item, `#${name}`));
  return bad;
}

describe('scripts by OpenAI', () => {
  it('asks in strict mode with the words, the picture and the effort', async () => {
    const { result, usage } = await run(answer(good));
    const [body] = sent as [Sent];
    assert.deepEqual(lint(body['response_format'].json_schema.schema), []);
    assert.equal(body['response_format'].json_schema.strict, true);
    assert.equal(body['reasoning_effort'], 'low');
    assert.equal(body['messages'][0].content, 'Be brief.');
    assert.equal(body['messages'][1].content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
    // The optional note came back as null and is gone; the place may really be null.
    assert.deepEqual(result.data, { title: 'Rooftop', mood: 'calm', parts: [{ text: 'She sings', seconds: 4, place: null }] });
    assert.deepEqual(usage, [15]);
  });

  it('corrects an answer that breaks a limit once, then says so', async () => {
    const tooLong = { ...good, title: 'A title that is far too long to fit' };
    const { result } = await run(answer(tooLong), answer(good));
    assert.equal((result.data as { title: string }).title, 'Rooftop');
    assert.equal(sent.length, 2);
    assert.match(sent[1]!['messages'].at(-1).content, /title/);
    await assert.rejects(run(answer(tooLong), answer('not json')), /wrong shape/);
    assert.equal(sent.length, 2);
  });

  it('leaves out the options a service does not know', async () => {
    const { result } = await run(
      failure(400, "Unsupported parameter: 'reasoning_effort'"),
      failure(400, "Unsupported parameter: 'max_completion_tokens'. Use 'max_tokens'"),
      failure(400, 'This model does not support response_format json_schema'),
      answer(good),
    );
    assert.ok(result.data);
    const last = sent.at(-1)!;
    assert.equal('reasoning_effort' in last, false);
    assert.equal(last['max_tokens'], 16000);
    assert.equal(last['response_format'].type, 'json_object');
  });

  it('tells no credit from slow down, and never repeats the key', async () => {
    await assert.rejects(run(failure(429, 'You exceeded your current quota sk-secret-key', 'insufficient_quota')), (error: unknown) => {
      assert.ok(error instanceof EngineError);
      assert.equal(error.kind, 'no-credit');
      assert.equal(error.message.includes('sk-secret-key'), false);
      return true;
    });
    await assert.rejects(run(failure(429, 'Rate limit reached')), (error: unknown) => (error as EngineError).kind === 'busy');
    assert.equal(errorKind(400, 'Your credit balance is too low to access the Anthropic API.'), 'no-credit');
    assert.equal(errorKind(401, 'invalid x-api-key'), 'key');
    assert.equal(errorKind(529, 'Overloaded'), 'busy');
    assert.equal(errorKind(400, 'messages: too long'), 'other');
  });

  it('a refusal and a cut-off answer are told apart', async () => {
    const refused = await run({ body: { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'No.' } }] } });
    assert.deepEqual([refused.result.refused, refused.result.data], [true, null]);
    const cut = await run(answer('{"title":', { finish_reason: 'length' }));
    assert.deepEqual([cut.result.refused, cut.result.data, cut.result.stop], [false, null, 'length']);
  });

  it('keeps shared and repeated shapes', () => {
    const shape = { type: 'object', properties: { list: { type: 'array', items: { $ref: '#/$defs/one' } } }, required: ['list'], $defs: { one: { type: 'object', properties: { a: { type: 'string' }, b: { enum: ['x', 1] } }, required: ['a'] } } };
    assert.deepEqual(lint(strictSchema(shape)), []);
    assert.deepEqual(dropNulls({ list: [{ a: 'k', b: null }] }, shape), { list: [{ a: 'k' }] });
  });
});
