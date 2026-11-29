// The proposition bar: who is winning the argument, right now.
//
// It used to count verdicts — SUPPORTED*2 - REFUTED*3 per debater, with a base
// of 1 for anyone not yet scored, sharpened toward the extremes. That had three
// faults, all of which players could feel:
//
//   - Silence beat speaking. One refuted claim scored 0, which is BELOW the 1 a
//     silent opponent kept, so a single slip put the bar at 2/98.
//   - Arguments didn't count. Most of what's said about a contested claim is
//     judged CONTESTED, which scored nothing. The bar was decided by whoever
//     happened to state a checkable fact, not by who argued better.
//   - It saturated almost at once. One supported fact against silence read
//     85/15; three read 98/2, and there was no coming back.
//
// Meanwhile the evaluator already grades every message on accuracy, relevance,
// evidence, logic and impact (claimEvaluator's 0-100 `score`), and the old bar
// threw all of it away. This uses it.
//
// The model is a tug-of-war in log-odds. Each judged message pulls the bar
// toward its author by how good it was, and an argument scoring below par
// pulls it toward the OPPONENT — being wrong costs you, but less than being
// right earns, so one slip doesn't end a round. The pull is weighted by
// relevance squared, so on-topic argument is what moves the bar and a stream of
// true-but-irrelevant trivia barely nudges it. Working in log-odds means the bar
// never pins at 0 or 100 and gets harder to push the further it's gone, which
// is what leaves room for a comeback.
//
// It's a pure function of the judged claims, so it can be recomputed at any
// moment and comes out the same — order-independent, and a re-judged claim
// (after a challenge) simply changes its term.

export const BAR_PAR_SCORE = 50;     // rubric score that moves the bar neither way
export const BAR_GAIN = 1.0;         // log-odds per full-strength, fully relevant argument
export const BAR_MIN = 0.03;
export const BAR_MAX = 0.97;

export interface JudgedClaim {
  claimantId: string;
  score: number;      // 0-100, claimEvaluator's composite
  relevance: number;  // 0-1
}

// How hard one judged message pulls, in [-1, 1]. Positive pulls toward its
// author; negative toward their opponent.
export function claimPull(score: number, relevance: number): number {
  const quality = Math.max(-1, Math.min(1, (score - BAR_PAR_SCORE) / (100 - BAR_PAR_SCORE)));
  const rel = Math.max(0, Math.min(1, relevance));
  return quality * rel * rel;
}

// Side A's share of the bar, in [BAR_MIN, BAR_MAX]. Claims by anyone on
// neither side (a spectator, a bot) don't count.
export function barPrice(claims: JudgedClaim[], sideA: string[], sideB: string[]): number {
  let pull = 0;
  for (const c of claims) {
    if (sideA.includes(c.claimantId)) pull += claimPull(c.score, c.relevance);
    else if (sideB.includes(c.claimantId)) pull -= claimPull(c.score, c.relevance);
  }
  const p = 1 / (1 + Math.exp(-BAR_GAIN * pull));
  return Math.min(BAR_MAX, Math.max(BAR_MIN, p));
}
