/**
 * Rules deciding whether a pull-request review may be posted (#1335), kept alone in this file so
 * gdp-wired can read it. Checked by `__tests__/tools/github-app.test.ts`.
 *
 * `hasBody`: 1 when the review body has non-whitespace text, else 0.
 * `sameHead`: 1 when a non-empty review by the same reviewer already exists on the same PR and head, else 0.
 * `sameVerdict`: 1 when that existing non-empty review has the same effective verdict, else 0.
 *
 * Result: 0 = allow post, 1 = refuse missing/empty body, 2 = refuse duplicate review.
 */
// gdp: law an empty body is always refused: hasBody == 0 implies result == 1
// gdp: law a repeat non-empty review on the same head and verdict is refused: hasBody == 1 and sameHead == 1 and sameVerdict == 1 implies result == 2
// gdp: law a non-empty review with a changed verdict on the same head is allowed: hasBody == 1 and sameHead == 1 and sameVerdict == 0 implies result == 0
// gdp: law a non-empty review on a new head is allowed: hasBody == 1 and sameHead == 0 implies result == 0
// gdp: law the decision is always one of the three codes: result >= 0 and result <= 2
export function decideReviewPost(hasBody: number, sameHead: number, sameVerdict: number): number {
  if (hasBody !== 1) return 1;
  if (sameHead === 1 && sameVerdict === 1) return 2;
  return 0;
}
