import type { Response } from "express";

/**
 * Server-sent events over a plain POST/GET response (the browser reads it with fetch, because EventSource cannot
 * send an Authorization header). A comment line every 15 s keeps proxies from closing a quiet stream.
 */
export function openSse(res: Response) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // tell nginx-style proxies not to buffer
  });
  res.flushHeaders?.();
  res.write(": connected\n\n");
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
  let closed = false;
  res.on("close", () => {
    closed = true;
    clearInterval(heartbeat);
  });
  return {
    send(event: string, data: unknown) {
      if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      clearInterval(heartbeat);
      if (!closed) res.end();
    },
    get closed() {
      return closed;
    },
  };
}
