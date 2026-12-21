import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { releaseClauses } from '../musicvideo/release.js';
import { buildReleasePdf, plain, utcStamp, type ReleaseTerms } from '../musicvideo/releasePdf.js';

const base = { person: 'Ada Test', producer: 'Test Films', project: 'Night Drive', artist: 'Test Artist', appName: 'App', compensation: '', extraTerms: '' };

describe('release forms', () => {
  it('words the release for this person, producer and video', () => {
    const clauses = releaseClauses(base);
    assert.equal(clauses[0]!.heading, 'Permission');
    assert.match(clauses[0]!.body, /I, Ada Test, give Test Films/);
    assert.match(clauses[0]!.body, /“Night Drive” by Test Artist/);
    assert.equal(clauses.at(-1)!.heading, 'Signing');
    assert.match(clauses.find((clause) => clause.heading === 'Payment')!.body, /without payment/);
  });

  it('adds payment and further terms only when given', () => {
    const clauses = releaseClauses({ ...base, compensation: '₦50,000 on the day', extraTerms: 'Two shoot days.' });
    assert.match(clauses.find((clause) => clause.heading === 'Payment')!.body, /₦50,000 on the day/);
    assert.equal(clauses.find((clause) => clause.heading === 'Further terms')!.body, 'Two shoot days.');
    assert.equal(releaseClauses(base).some((clause) => clause.heading === 'Further terms'), false);
  });

  it('keeps PDF text to what the standard fonts can draw', () => {
    assert.equal(plain('₦5,000 “ok” – fine'), 'NGN 5,000 “ok” – fine');
    assert.equal(plain('emoji 🎤 here'), 'emoji ?? here');
    assert.equal(utcStamp(new Date('2026-12-21T14:03:22Z')), '21 December 2026, 14:03:22 UTC');
  });

  it('builds the unsigned form and the signed form with its signing record page', async () => {
    const terms: ReleaseTerms = { title: 'Appearance & Likeness Release', appName: 'App', producer: 'Test Films', person: 'Ada Test', role: 'Lead', project: 'Night Drive', artist: 'Test Artist', issuedAt: '2026-12-21T10:00:00Z', clauses: releaseClauses(base) };
    const unsigned = await PDFDocument.load(await buildReleasePdf({ id: '0f3c9a1e-0000-0000-0000-000000000000', terms, termsHash: 'a'.repeat(64) }));
    // A 1x1 transparent PNG stands in for the drawn signature.
    const signature = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    const signed = await PDFDocument.load(
      await buildReleasePdf({ id: '0f3c9a1e-0000-0000-0000-000000000000', terms, termsHash: 'a'.repeat(64), signing: { name: 'Ada Test', signature, at: new Date('2026-12-21T14:00:00Z'), zone: 'Africa/Lagos', local: null, ip: '203.0.113.7', agent: 'test', email: '', events: [{ event: 'SIGNED', at: '2026-12-21T14:00:00Z' }] } }),
    );
    assert.equal(signed.getPageCount(), unsigned.getPageCount() + 1);
    assert.match(signed.getTitle() ?? '', /Ada Test/);
  });
});

describe('saved model options', () => {
  it('go back to the snake_case names fal expects', async () => {
    const { snakeExtras } = await import('../studio/settings.js');
    const out = snakeExtras({
      keyframe: { endpoint: 'x', durations: [], enabled: true, extra: { numImages: 1, outputFormat: 'png', resolution: '2K' } },
      lipSyncExpressive: { endpoint: 'y', durations: [], enabled: true, extra: { model_mode: 'face' } },
    });
    assert.deepEqual(out.keyframe.extra, { num_images: 1, output_format: 'png', resolution: '2K' });
    assert.deepEqual(out.lipSyncExpressive.extra, { model_mode: 'face' });
  });
});
