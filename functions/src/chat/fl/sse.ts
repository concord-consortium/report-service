// Reads ForeverLearning's Activity Player stream: Server-Sent Events over HTTPS, each event one
// `data:` line holding a JSON object whose `type` says what it is. The reply arrives as a single
// `content` event (part `display`) holding the whole ap.response_packet.v1 as JSON text; there is
// no token streaming and no conversation part. The parser is ported from CLUE's
// shared/fl-packet/sse.ts; none of CLUE's packet or event mapping is.

export interface SseEvent {
  type: string;
  [key: string]: unknown;
}

function parseBlock(block: string): SseEvent | undefined {
  // `event:`, `id:`, `retry:` and comment lines are ignored rather than rejected.
  const data = block.split("\n")
    .filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).trimStart())
    .join("\n");
  if (!data) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === "object" && typeof parsed.type === "string"
      ? parsed as SseEvent : undefined;
  } catch (e) {
    // A malformed event is skipped; anything it carried that mattered fails the stream's checks later.
    return undefined;
  }
}

// A network read does not arrive in event-sized pieces, so an event split across reads is
// reassembled rather than dropped.
export class SseParser {
  private buffer = "";

  // Feeds one chunk and returns the events it completed.
  push(chunk: string): SseEvent[] {
    // CRLF is normalized after appending, and a trailing CR is held back, because a CR and its LF can
    // land in different reads; normalizing per chunk would lose the blank line between two events.
    this.buffer += chunk;
    const heldCr = this.buffer.endsWith("\r");
    const scan = heldCr ? this.buffer.slice(0, -1) : this.buffer;
    const blocks = scan.replace(/\r\n/g, "\n").split("\n\n");
    this.buffer = (blocks.pop() ?? "") + (heldCr ? "\r" : "");
    const events: SseEvent[] = [];
    for (const block of blocks) {
      const event = parseBlock(block);
      if (event) {
        events.push(event);
      }
    }
    return events;
  }

  // Flushes a last event that arrived without its separator.
  end(): SseEvent[] {
    const block = this.buffer;
    this.buffer = "";
    const event = block.trim() ? parseBlock(block) : undefined;
    return event ? [event] : [];
  }
}
