import { afterEach, describe, expect, it, mock } from "bun:test";
import { approve, cancel, GET } from "./program-operations";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("console program operations API", () => {
  it("forwards snapshot requests to the broadcasting API", async () => {
    const fetchMock = mock(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ programs: [], pendingApprovals: [], reports: [] }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await GET();
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/\/api\/program-operations$/);
    expect(init?.signal).toBeDefined();
  });

  it("forwards human approval with the gate to the broadcasting API", async () => {
    const fetchMock = mock(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ ok: true }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await approve("yearly%3A1", "announcement");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(
      /\/api\/program-operations\/yearly%253A1\/approve$/,
    );
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ gate: "announcement" }));
  });

  it("rejects an invalid gate without calling the broadcasting API", async () => {
    const fetchMock = mock(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ ok: true }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await approve("yearly:1", "unknown");
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards human cancellation with an optional note", async () => {
    const fetchMock = mock(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ ok: true }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const res = await cancel("yearly:1", "やめる");
    expect(res.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(
      /\/api\/program-operations\/yearly%3A1\/cancel$/,
    );
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(JSON.stringify({ note: "やめる" }));
  });

  it("returns 502 when the broadcasting API is unavailable", async () => {
    globalThis.fetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    const res = await GET();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: "failed to fetch /api/program-operations: connection refused",
    });
  });
});
