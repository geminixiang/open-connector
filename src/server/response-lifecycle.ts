const transfers = new WeakSet<ReadableStream>();

export function trackTransfer(response: Response): Response {
  if (response.body) transfers.add(response.body);
  return response;
}

const streamingResponse =
  /^(?:text\/event-stream\b|application\/x-git-(?:upload|receive)-pack-(?:result|advertisement)$)/i;

/** Release ordinary responses immediately and streaming responses when their body ends or is cancelled. */
export function releaseAfterResponse(
  response: Response,
  controller: AbortController,
  release: () => void,
  onTransferError?: () => void,
): Response {
  // MCP can return an SSE response before its tool finishes. Preserve ordinary responses, including Content-Length.
  const contentType = response.headers.get("content-type") ?? "";
  const transfer = response.body && transfers.has(response.body);
  if (!response.body || (!transfer && !streamingResponse.test(contentType))) {
    release();
    return response;
  }

  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(stream) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          release();
          stream.close();
        } else stream.enqueue(chunk.value);
      } catch (error) {
        controller.abort(error);
        release();
        if (transfer && onTransferError) void Promise.try(onTransferError).catch(() => {});
        stream.error(transfer ? new Error("Transfer interrupted") : error);
      }
    },
    cancel(reason) {
      controller.abort(reason);
      release();
      return reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
