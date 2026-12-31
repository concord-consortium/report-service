import * as fs from "fs";
import * as path from "path";

import { FlStub, startFlStub } from "./stub";

const example = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "__fixtures__", "attention", `ap-example-attention-${name}.json`), "utf8"));

describe("the stub's Attention uploads", () => {
  let stub: FlStub;
  beforeEach(async () => {
    stub = await startFlStub();
  });
  afterEach(() => stub.close());

  const upload = (body: unknown) => fetch(`${stub.url}/v1/attention/events`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it.each([
    "01-open-activity", "02-answers-at-interval", "03-press-help-upload", "06-upload-acknowledged-afterwards",
    "07-answer-over-4000-characters",
  ])(
    "answers %s's request with that example's receipt", async name => {
      const { request, receipt } = example(name);

      const res = await upload(request.body);

      expect(res.status).toBe(receipt.status);
      const body = await res.json();
      expect(body).toEqual(receipt.body);
      expect(body.accepted).toBe(request.body.events.length);
      expect(stub.requests.map(r => r.route)).toEqual(["attention"]);
    });

  it("accepts every event of a batch no example sent", async () => {
    const res = await upload({ batch_id: "b", stream_epoch: "e", events: [{}, {}, {}] });

    expect(res.status).toBe(202);
    expect((await res.json()).accepted).toBe(3);
  });

  it("answers a scripted status with its Retry-After", async () => {
    stub.script("attention", { body: { error: true, code: "RATE_LIMITED" }, status: 429, headers: { "Retry-After": "7" } });

    const res = await upload(example("01-open-activity").request.body);

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("7");
  });
});

describe("the stub's closes", () => {
  it("answers an end with a recorded end's stream and a discard with JSON", async () => {
    const stub = await startFlStub();
    try {
      const close = (op: string) => fetch(`${stub.url}/v1/sessions/s1/${op}`, { method: "POST", body: "{}" });
      const ended = await close("end");
      expect(ended.headers.get("Content-Type")).toBe("text/event-stream");
      expect(await ended.text()).toContain("\"type\":\"session_ended\"");
      expect((await (await close("discard")).json()).status).toBe("completed");
    } finally {
      await stub.close();
    }
  });
});

describe("the stub's chats", () => {
  let stub: FlStub;
  beforeEach(async () => {
    stub = await startFlStub();
  });
  afterEach(() => stub.close());

  const chat = async (key: string) => {
    const res = await fetch(`${stub.url}/v1/chat`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: "{}",
    });
    const text = await res.text();
    return { header: res.headers.get("X-Request-Id"), named: /"request_id":"([^"]+)"/.exec(text)?.[1] };
  };

  it("names one request for each Idempotency-Key, in its header and its stream", async () => {
    const first = await chat("k1");
    const second = await chat("k2");
    const resent = await chat("k1");

    expect(first.header).toMatch(/^req_/);
    expect(first.named).toBe(first.header);
    expect(second.header).not.toBe(first.header);
    expect(resent.header).toBe(first.header);
    expect(stub.requests.map(r => r.requestId)).toEqual([first.header, second.header, first.header]);
  });
});
