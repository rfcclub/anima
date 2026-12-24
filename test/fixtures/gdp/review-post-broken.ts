// Negative control for src/tools/review-post-rules.ts: allows empty reviews and allows repeats on
// the same head and verdict, so gdp-wired must refuse both laws.
// gdp: law an empty body is always refused: hasBody == 0 implies result == 1
// gdp: law a repeat non-empty review on the same head and verdict is refused: hasBody == 1 and sameHead == 1 and sameVerdict == 1 implies result == 2
export function decideReviewPost(hasBody: number, sameHead: number, sameVerdict: number): number {
  if (hasBody === 1 && sameHead === 1 && sameVerdict === 1) return 0;
  return 0;
}
