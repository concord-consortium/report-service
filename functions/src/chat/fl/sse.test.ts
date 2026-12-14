import * as fs from "fs";
import * as path from "path";

import { SseEvent, SseParser } from "./sse";

const replays = path.join(__dirname, "__fixtures__", "replays");
const read = (f: string) => fs.readFileSync(path.join(replays, f), "utf8");

const parseWhole = (text: string) => {
  const p = new SseParser();
  return [...p.push(text), ...p.end()];
};

const parseCharwise = (text: string) => {
  const p = new SseParser();
  const out: SseEvent[] = [];
  for (const ch of text) {
    out.push(...p.push(ch));
  }
  return [...out, ...p.end()];
};

const files = fs.readdirSync(replays).filter(f => f.endsWith(".sse"));

describe("SseParser", () => {
  it("finds the replays", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(files)("reads %s the same whole, character by character and with CRLF", f => {
    const text = read(f);
    const whole = parseWhole(text);
    expect(whole.length).toBeGreaterThan(1);
    expect(whole[0].type).toBe("metadata");
    expect(parseCharwise(text)).toEqual(whole);
    expect(parseCharwise(text.replace(/\n/g, "\r\n"))).toEqual(whole);
  });

  it("reads a complete reply from metadata through done", () => {
    expect(parseWhole(read("hosted-new-http-1.sse")).map(e => e.type))
      .toEqual(["metadata", "content", "display_complete", "safety_status", "quest_receipt", "done"]);
  });

  it("skips a malformed data line without losing the next event", () => {
    const text = "data: {not json\n\ndata: {\"type\":\"done\"}\n\n";
    expect(parseWhole(text)).toEqual([{ type: "done" }]);
  });

  it("reads the injected error stream as metadata, content, error", () => {
    expect(parseWhole(read("injected-post-publication-error.sse")).map(e => e.type))
      .toEqual(["metadata", "content", "error"]);
  });
});
