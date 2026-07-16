/**
 * Per-article sentiment classification via the shared LLM client (Haiku,
 * batched — one structured-output call per batch of headlines, not one call
 * per headline). The classifier is injectable so unit tests exercise the
 * batching/mapping logic with synthetic classifiers and zero live calls.
 */
import { z } from "zod";
import {
  SentimentLabelSchema,
  type ClassifiedArticle,
  type NewsArticle,
} from "@marketmind/shared";
import { getModel } from "../llm.js";

export const ArticleClassificationSchema = z.object({
  /** Index of the headline within the batch it was sent in. */
  index: z.number().int().min(0),
  sentiment: SentimentLabelSchema,
  /** Signed strength: -1 (max bearish) .. +1 (max bullish). */
  score: z.number().min(-1).max(1),
  /** One short sentence of justification. */
  rationale: z.string().min(1),
});
export type ArticleClassification = z.infer<typeof ArticleClassificationSchema>;

export const BatchClassificationSchema = z.object({
  classifications: z.array(ArticleClassificationSchema),
});

/** Classifies one batch of headlines; returns one entry per batch index. */
export type HeadlineClassifier = (
  ticker: string,
  batch: NewsArticle[],
) => Promise<ArticleClassification[]>;

export const DEFAULT_BATCH_SIZE = 10;

/** Real classifier: one Haiku structured-output call per batch. */
export function llmClassifier(): HeadlineClassifier {
  return async (ticker, batch) => {
    const model = getModel("extraction").withStructuredOutput(BatchClassificationSchema, {
      name: "classify_headlines",
    });
    const headlines = batch
      .map((a, i) => `${i}. [${a.sourceName}, ${a.publishedAt}] ${a.title}`)
      .join("\n");
    const result = await model.invoke([
      [
        "system",
        "You are a financial news sentiment classifier. For each numbered headline, judge its " +
          `implication for ${ticker} shareholders: "bullish", "bearish", or "neutral", with a ` +
          "score from -1 (strongly bearish) to 1 (strongly bullish) and a one-sentence rationale. " +
          "Return exactly one classification per headline, keyed by its index.",
      ],
      ["human", `Headlines about ${ticker}:\n${headlines}`],
    ]);
    return result.classifications;
  };
}

/** Split articles into classification batches. Pure. */
export function batchArticles(articles: NewsArticle[], batchSize: number): NewsArticle[][] {
  if (batchSize < 1 || !Number.isInteger(batchSize)) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const batches: NewsArticle[][] = [];
  for (let i = 0; i < articles.length; i += batchSize) {
    batches.push(articles.slice(i, i + batchSize));
  }
  return batches;
}

export interface ClassifyOptions {
  batchSize?: number;
  /** Injectable for tests; defaults to the Haiku-backed classifier. */
  classifier?: HeadlineClassifier;
}

/**
 * Classify every article, batched. If the classifier drops a headline
 * (LLMs occasionally skip an index), that article defaults to neutral/0
 * with an explicit rationale rather than failing the whole pipeline.
 * Each result carries its { type: "article" } citation.
 */
export async function classifyArticles(
  ticker: string,
  articles: NewsArticle[],
  options: ClassifyOptions = {},
): Promise<ClassifiedArticle[]> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const classifier = options.classifier ?? llmClassifier();
  const batches = batchArticles(articles, batchSize);
  const results = await Promise.all(batches.map((batch) => classifier(ticker, batch)));

  const classified: ClassifiedArticle[] = [];
  batches.forEach((batch, b) => {
    const byIndex = new Map((results[b] ?? []).map((c) => [c.index, c]));
    batch.forEach((article, i) => {
      const c = byIndex.get(i);
      classified.push({
        ...article,
        sentiment: c?.sentiment ?? "neutral",
        score: c?.score ?? 0,
        rationale: c?.rationale ?? "Classifier returned no result for this headline; defaulted to neutral.",
        citation: {
          type: "article",
          url: article.url,
          headline: article.title,
          publishedAt: article.publishedAt,
        },
      });
    });
  });
  return classified;
}
