import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopRemoteRestFetch } from "./desktopRemoteRestFetch.ts";

const apiBaseUrl = "https://gateway.example.test/assignments/assignment-1/";
const requestUrl = `${apiBaseUrl}v1/workspaces/assignment-1/agent-sessions`;

test("remote REST retries GET network and allowlisted HTTP failures with bounded delay", async () => {
  const requests: Request[] = [];
  const delays: number[] = [];
  let barriers = 0;
  let canceledBodies = 0;
  const fetch = createDesktopRemoteRestFetch(
    {
      apiBaseUrl,
      async beforeRetry() {
        barriers += 1;
      }
    },
    {
      async fetch(input, init) {
        const request = new Request(input, init);
        requests.push(request);
        if (requests.length === 1) {
          throw new TypeError("temporary network failure");
        }
        if (requests.length === 2) {
          return new Response(
            new ReadableStream({
              cancel() {
                canceledBodies += 1;
              }
            }),
            { headers: { "retry-after": "1" }, status: 503 }
          );
        }
        return new Response("ok", { status: 200 });
      },
      async sleep(delayMs) {
        delays.push(delayMs);
      }
    }
  );
  const abortController = new AbortController();

  const response = await fetch(requestUrl, {
    cache: "force-cache",
    credentials: "omit",
    headers: { "x-request-id": "request-1" },
    redirect: "follow",
    signal: abortController.signal
  });

  assert.equal(response.status, 200);
  assert.equal(requests.length, 3);
  assert.equal(barriers, 2);
  assert.deepEqual(delays, [100, 1_000]);
  assert.equal(canceledBodies, 1);
  for (const request of requests) {
    assert.equal(request.method, "GET");
    assert.equal(request.credentials, "include");
    assert.equal(request.cache, "no-store");
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("x-request-id"), "request-1");
    assert.equal(request.signal.aborted, false);
  }
  abortController.abort();
  assert.equal(requests[2]?.signal.aborted, true);
});

test("remote REST never retries mutation methods", async (t) => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    await t.test(`${method} network failure`, async () => {
      let calls = 0;
      const fetch = createDesktopRemoteRestFetch(
        { apiBaseUrl, beforeRetry: async () => undefined },
        {
          async fetch() {
            calls += 1;
            throw new TypeError("network failure");
          }
        }
      );
      await assert.rejects(
        fetch(requestUrl, { body: "{}", method }),
        /network failure/u
      );
      assert.equal(calls, 1);
    });

    await t.test(`${method} retryable response`, async () => {
      let calls = 0;
      const fetch = createDesktopRemoteRestFetch(
        { apiBaseUrl, beforeRetry: async () => undefined },
        {
          async fetch() {
            calls += 1;
            return new Response("unavailable", { status: 503 });
          }
        }
      );
      assert.equal(
        (await fetch(requestUrl, { body: "{}", method })).status,
        503
      );
      assert.equal(calls, 1);
    });
  }
});

test("remote REST does not retry authorization, conflict, or validation responses", async (t) => {
  for (const status of [401, 403, 409, 422]) {
    await t.test(String(status), async () => {
      let calls = 0;
      let barriers = 0;
      const fetch = createDesktopRemoteRestFetch(
        {
          apiBaseUrl,
          async beforeRetry() {
            barriers += 1;
          }
        },
        {
          async fetch() {
            calls += 1;
            return new Response("rejected", { status });
          }
        }
      );
      assert.equal((await fetch(requestUrl)).status, status);
      assert.equal(calls, 1);
      assert.equal(barriers, 0);
    });
  }
});

test("remote REST safely parses and caps Retry-After", async (t) => {
  const now = Date.UTC(2026, 6, 12, 12, 0, 0);
  const cases = [
    { header: "999999999999999999999999", name: "oversized", want: 2_000 },
    { header: "1".repeat(129), name: "overlong", want: 100 },
    { header: "-1", name: "negative", want: 100 },
    {
      header: new Date(now + 5_000).toUTCString(),
      name: "HTTP date",
      want: 2_000
    },
    {
      header: new Date(now - 5_000).toUTCString(),
      name: "past HTTP date",
      want: 100
    },
    { header: "not-a-delay", name: "invalid", want: 100 }
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      let calls = 0;
      const delays: number[] = [];
      const fetch = createDesktopRemoteRestFetch(
        { apiBaseUrl, beforeRetry: async () => undefined },
        {
          async fetch() {
            calls += 1;
            return calls === 1
              ? new Response("retry", {
                  headers: { "retry-after": entry.header },
                  status: 429
                })
              : new Response("ok", { status: 200 });
          },
          now: () => now,
          async sleep(delayMs) {
            delays.push(delayMs);
          }
        }
      );
      assert.equal((await fetch(requestUrl)).status, 200);
      assert.deepEqual(delays, [entry.want]);
    });
  }
});

test("remote REST aborts during backoff without another request", async () => {
  const abortController = new AbortController();
  let calls = 0;
  let barriers = 0;
  let notifySleepStarted!: () => void;
  const sleepStarted = new Promise<void>((resolve) => {
    notifySleepStarted = resolve;
  });
  const fetch = createDesktopRemoteRestFetch(
    {
      apiBaseUrl,
      async beforeRetry() {
        barriers += 1;
      }
    },
    {
      async fetch() {
        calls += 1;
        throw new TypeError("temporary network failure");
      },
      sleep(_delayMs, signal) {
        notifySleepStarted();
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true
          });
        });
      }
    }
  );

  const pending = fetch(requestUrl, { signal: abortController.signal });
  await sleepStarted;
  const abortReason = new Error("request stopped");
  abortController.abort(abortReason);
  await assert.rejects(pending, abortReason);
  assert.equal(calls, 1);
  assert.equal(barriers, 0);
});

test("remote REST retries HEAD requests", async () => {
  let calls = 0;
  let barriers = 0;
  const fetch = createDesktopRemoteRestFetch(
    {
      apiBaseUrl,
      async beforeRetry() {
        barriers += 1;
      }
    },
    {
      async fetch() {
        calls += 1;
        if (calls === 1) {
          throw new TypeError("temporary network failure");
        }
        return new Response(null, { status: 200 });
      },
      sleep: async () => undefined
    }
  );

  assert.equal((await fetch(requestUrl, { method: "HEAD" })).status, 200);
  assert.equal(calls, 2);
  assert.equal(barriers, 1);
});

test("remote REST aborts an in-flight fetch without retrying", async () => {
  const abortController = new AbortController();
  let calls = 0;
  let notifyFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    notifyFetchStarted = resolve;
  });
  const fetch = createDesktopRemoteRestFetch(
    { apiBaseUrl, beforeRetry: async () => undefined },
    {
      fetch(input, init) {
        calls += 1;
        const request = new Request(input, init);
        notifyFetchStarted();
        return new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(request.signal.reason),
            { once: true }
          );
        });
      }
    }
  );

  const pending = fetch(requestUrl, { signal: abortController.signal });
  await fetchStarted;
  const abortReason = new Error("request stopped in flight");
  abortController.abort(abortReason);
  await assert.rejects(pending, (error) => error === abortReason);
  assert.equal(calls, 1);
});

test("remote REST rejects an already-aborted request before fetch", async () => {
  const abortController = new AbortController();
  const abortReason = new Error("request was already stopped");
  abortController.abort(abortReason);
  let calls = 0;
  const fetch = createDesktopRemoteRestFetch(
    { apiBaseUrl, beforeRetry: async () => undefined },
    {
      async fetch() {
        calls += 1;
        return new Response("unexpected");
      }
    }
  );

  await assert.rejects(
    fetch(requestUrl, { signal: abortController.signal }),
    (error) => error === abortReason
  );
  assert.equal(calls, 0);
});

test("remote REST rechecks authorization before every replay", async () => {
  const barrierError = new Error("remote authorization is no longer active");
  let calls = 0;
  const fetch = createDesktopRemoteRestFetch(
    {
      apiBaseUrl,
      async beforeRetry() {
        throw barrierError;
      }
    },
    {
      async fetch() {
        calls += 1;
        throw new TypeError("temporary network failure");
      },
      sleep: async () => undefined
    }
  );

  await assert.rejects(fetch(requestUrl), barrierError);
  assert.equal(calls, 1);
});

test("remote REST stops after three attempts", async () => {
  let calls = 0;
  let barriers = 0;
  const delays: number[] = [];
  const fetch = createDesktopRemoteRestFetch(
    {
      apiBaseUrl,
      async beforeRetry() {
        barriers += 1;
      }
    },
    {
      async fetch() {
        calls += 1;
        throw new TypeError("still unavailable");
      },
      async sleep(delayMs) {
        delays.push(delayMs);
      }
    }
  );

  await assert.rejects(fetch(requestUrl), /still unavailable/u);
  assert.equal(calls, 3);
  assert.equal(barriers, 2);
  assert.deepEqual(delays, [100, 200]);
});

test("remote REST rejects requests outside the assignment API prefix", async (t) => {
  for (const url of [
    "https://gateway.example.test/assignments/assignment-2/v1/health",
    "https://other.example.test/assignments/assignment-1/v1/health",
    "https://gateway.example.test/assignments/assignment-1/%252e%252e/assignment-2/v1/health",
    "https://gateway.example.test/assignments/assignment-1/scope%252fother/v1/health",
    "https://gateway.example.test/assignments/assignment-1/v1/..%2f..%2fassignment-2/files",
    "https://gateway.example.test/assignments/assignment-1/v1/%2e%2e%2fother",
    "https://gateway.example.test/assignments/assignment-1/%zz/v1/health"
  ]) {
    await t.test(url, async () => {
      let calls = 0;
      const fetch = createDesktopRemoteRestFetch(
        { apiBaseUrl, beforeRetry: async () => undefined },
        {
          async fetch() {
            calls += 1;
            return new Response("unexpected");
          }
        }
      );
      await assert.rejects(fetch(url), /escaped the assignment API prefix/u);
      assert.equal(calls, 0);
    });
  }
});

test("remote REST does not retry non-network fetch exceptions", async () => {
  let calls = 0;
  const fetch = createDesktopRemoteRestFetch(
    { apiBaseUrl, beforeRetry: async () => undefined },
    {
      async fetch() {
        calls += 1;
        throw new Error("fetch implementation failed");
      }
    }
  );
  await assert.rejects(fetch(requestUrl), /fetch implementation failed/u);
  assert.equal(calls, 1);
});
