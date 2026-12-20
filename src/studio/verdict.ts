/**
 * When a reviewed take is flagged. A flag puts a red mark on the scene and offers a paid retake, so it is kept
 * for what a viewer would really notice: a serious problem, or a shot scored too low to use. Anything smaller on
 * a usable shot stays in the review as a note: nobody is asked to pay to film a good shot again.
 */
import type { TakeReview } from './types.js';

/** At this score or under, the shot is not usable whatever its problems are called. */
const UNUSABLE = 5;

export const needsFix = (issues: NonNullable<TakeReview['issues']>, score: number): boolean => score <= UNUSABLE || issues.some((issue) => issue.severity === 'high');
