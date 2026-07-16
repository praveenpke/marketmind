/**
 * Pure sentiment aggregation over classified articles: label distribution,
 * unweighted mean score, and a recency-weighted mean with a 7-day half-life
 * so this week's news counts roughly 4x a three-week-old story.
 */
import type { SentimentDistribution, SentimentLabel } from "@marketmind/shared";

/** Half-life of an article's weight in the recency-weighted score. */
export const RECENCY_HALF_LIFE_DAYS = 7;

/** |recency-weighted score| must exceed this to call the tape non-neutral. */
export const OVERALL_THRESHOLD = 0.15;

const DAY_MS = 86_400_000;

export interface ScoredArticle {
  sentiment: SentimentLabel;
  /** -1..1 signed score. */
  score: number;
  /** ISO-8601 publication timestamp. */
  publishedAt: string;
}

export interface SentimentAggregate {
  distribution: SentimentDistribution;
  averageScore: number | null;
  recencyWeightedScore: number | null;
  overall: SentimentLabel;
}

function clamp(x: number): number {
  return Math.max(-1, Math.min(1, x));
}

/** Weight for an article published `ageDays` before the as-of time. */
export function recencyWeight(ageDays: number): number {
  return 2 ** (-Math.max(0, ageDays) / RECENCY_HALF_LIFE_DAYS);
}

export function aggregateSentiment(articles: ScoredArticle[], asOf: Date): SentimentAggregate {
  const distribution: SentimentDistribution = { bullish: 0, bearish: 0, neutral: 0 };
  if (articles.length === 0) {
    return { distribution, averageScore: null, recencyWeightedScore: null, overall: "neutral" };
  }

  let scoreSum = 0;
  let weightedSum = 0;
  let weightSum = 0;
  for (const article of articles) {
    distribution[article.sentiment] += 1;
    scoreSum += article.score;
    const ageDays = (asOf.getTime() - Date.parse(article.publishedAt)) / DAY_MS;
    const weight = recencyWeight(ageDays);
    weightedSum += weight * article.score;
    weightSum += weight;
  }

  const averageScore = clamp(scoreSum / articles.length);
  const recencyWeightedScore = clamp(weightedSum / weightSum);
  const overall: SentimentLabel =
    recencyWeightedScore > OVERALL_THRESHOLD
      ? "bullish"
      : recencyWeightedScore < -OVERALL_THRESHOLD
        ? "bearish"
        : "neutral";

  return { distribution, averageScore, recencyWeightedScore, overall };
}
