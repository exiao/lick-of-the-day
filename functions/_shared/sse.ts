// Shared helpers for streaming lick generation as Server-Sent Events.
//
// Wire contract (identical on Cloudflare Pages and Vercel Node):
//   data: {"text":"<delta>"}     incremental raw model text
//   event: done\ndata: {"id":"<id>"}   terminal success
//   event: error\ndata: {"error":"<msg>"}  terminal failure
//
// The server forwards OpenRouter's text deltas verbatim; the client accumulates
// them and runs the partial-JSON parser. Errors that occur AFTER the 200/SSE
// headers are sent are signalled via the `error` event (status can't change).

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
} as const;

export function sseData(text: string): string {
  return `data: ${JSON.stringify({ text })}\n\n`;
}

export function sseDone(id: string): string {
  return `event: done\ndata: ${JSON.stringify({ id })}\n\n`;
}

export function sseError(message: string): string {
  return `event: error\ndata: ${JSON.stringify({ error: message })}\n\n`;
}

// Extract complete data lines, ignoring comments and event names.
export class SSEParser {
  private buf = "";

  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    // Events are separated by a blank line. Match both \n\n and \r\n\r\n since
    // CDNs/proxies may normalize line endings to CRLF.
    let match: RegExpMatchArray | null;
    while ((match = this.buf.match(/\r?\n\r?\n/))) {
      const idx = match.index!;
      const rawEvent = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + match[0].length);
      for (const line of rawEvent.split(/\r?\n/)) {
        if (line.startsWith("data:")) out.push(line.slice(5).trim());
      }
    }
    return out;
  }
}
