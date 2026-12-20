/** Which reviewed takes ask for a paid fix. Pure. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { needsFix } from '../studio/verdict.js';

const issue = (severity: 'high' | 'medium' | 'low') => ({ kind: 'OFF_STORY' as const, severity, detail: 'x' });

describe('review verdict', () => {
  it('flags a serious problem whatever the score', () => assert.equal(needsFix([issue('high')], 9), true));
  it('flags an unusable shot without a serious problem', () => assert.equal(needsFix([issue('medium')], 5), true));
  it('keeps a usable shot with smaller problems', () => assert.equal(needsFix([issue('medium'), issue('low')], 6), false));
  it('keeps a good shot', () => assert.equal(needsFix([], 8), false));
});
