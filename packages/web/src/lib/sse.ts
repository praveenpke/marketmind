/**
 * SSE over fetch.
 *
 * `POST /api/research/:ticker` streams Server-Sent Events, but the browser's
 * `EventSource` can only issue GET requests — so we POST with `fetch` and
 * parse the `text/event-stream` body off a `ReadableStream` ourselves.
 */

export interface SseMessage {
  /** The `event:` field ("message" when the server omits it). */
  event: string;
  /** The concatenated `data:` lines. */
  data: string;
}

/** Parse one raw SSE block (the text between blank lines) into a message. */
function parseBlock(block: string): SseMessage | null {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    // Comments (":") and other fields (id/retry) are ignored.
  }
  if (data.length === 0) return null;
  return { event, data: data.join("\n") };
}

/**
 * POST `url` and yield SSE messages as they arrive. Aborting the signal
 * cancels the underlying stream (the server stops the pipeline run).
 */
export async function* streamSse(
  url: string,
  body: unknown,
  signal: AbortSignal,
): AsyncGenerator<SseMessage> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body ?? {}),
    signal,
  });
  if (!res.ok || !res.body) {
    const detail = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(detail?.error ?? `Research request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Complete SSE frames are separated by a blank line.
      for (;;) {
        const cut = buffer.search(/\r?\n\r?\n/);
        if (cut === -1) break;
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, "");
        const msg = parseBlock(block);
        if (msg) yield msg;
      }
    }
    const tail = parseBlock(buffer);
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}
