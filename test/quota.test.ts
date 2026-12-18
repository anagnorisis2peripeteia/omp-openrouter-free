import { expect, test } from "bun:test";
import extension from "../index";

type Adapter = {
  fetchUsage: (
    args: { provider: string; credential: typeof credential; signal?: AbortSignal },
    ctx: { fetch: (url: string, init: RequestInit) => Promise<Response> },
  ) => Promise<{
    fetchedAt: number;
    metadata?: { balanceUsd: number };
    limits: { amount: unknown; window: { resetsAt: number } }[];
  } | null>;
};
type Report = {
  metadata: { credentialId: number } | undefined;
  limits: { id: string; label: string; status: string; window: { resetsAt: number | undefined } }[];
};
type Context = {
  model: { id: string; provider: string; baseUrl: string };
  modelRegistry: {
    authStorage: {
      usage: { reports: (args: { provider: string }) => Promise<Report[]> };
      sessions: { sticky: () => { credentialId: number } | undefined };
    };
  };
  sessionManager: { getSessionId: () => string };
  ui: { notify: () => void };
  abort: () => void;
};
type Handler = (event: unknown, ctx: Context) => Promise<unknown>;

function setup() {
  let adapter!: Adapter;
  let handler!: Handler;
  extension({
    registerProvider: (_name: string, config: { usage: Adapter }) => {
      adapter = config.usage;
    },
    on: (_event: string, callback: Handler) => {
      handler = callback;
    },
  } as unknown as Parameters<typeof extension>[0]);
  return { adapter, handler };
}

const credential = { type: "api_key", apiKey: "fake" };
const report = (id: string, resetsAt?: number, credentialId?: number) => ({
  metadata: credentialId === undefined ? undefined : { credentialId },
  limits: [{ id, label: id, status: "exhausted", window: { resetsAt } }],
});

async function aborted(provider: string, id: string, reports: Report[], credentialId?: number) {
  let stopped = false;
  const { handler } = setup();
  await handler(
    {},
    {
      model: { id, provider, baseUrl: "https://example.test" },
      modelRegistry: {
        authStorage: {
          usage: {
            reports: async ({ provider: requested }: { provider: string }) =>
              requested === provider ? reports : [],
          },
          sessions: { sticky: () => (credentialId === undefined ? undefined : { credentialId }) },
        },
      },
      sessionManager: { getSessionId: () => "session" },
      ui: { notify: () => {} },
      abort: () => {
        stopped = true;
      },
    },
  );
  return stopped;
}

test("OpenRouter uses request counts, not credit amounts, and resets at UTC midnight", async () => {
  const { adapter } = setup();
  let calls = 0;
  const fetchUsage = (data: object) =>
    adapter.fetchUsage(
      { provider: "openrouter", credential },
      {
        fetch: async (url) => {
          calls++;
          if (url === "https://openrouter.ai/api/v1/credits")
            return Response.json({ data: { total_credits: 10, total_usage: 3 } });
          return Response.json({ data });
        },
      },
    );
  expect(await fetchUsage({ limit: 100, usage: 100, limit_remaining: 0 })).toBeNull();
  expect(calls).toBe(1);
  const result = await fetchUsage({
    limit: 100,
    usage: 100,
    limit_remaining: 0,
    free_model_daily_requests: { limit: 50, used: 12 },
  });
  if (!result) throw new Error("Expected a request quota report");
  expect(calls).toBe(3);
  expect(result.metadata?.balanceUsd).toBe(7);
  expect(result.limits[0].amount).toMatchObject({
    used: 12,
    limit: 50,
    remaining: 38,
    unit: "requests",
  });
  const date = new Date(result.fetchedAt);
  expect(result.limits[0].window.resetsAt).toBe(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  );
});

test("account balance includes zero and negative values, not the per-key cap", async () => {
  const { adapter } = setup();
  for (const [credits, usage, expected] of [
    [10, 10, 0],
    [5, 8, -3],
  ]) {
    const requests: { url: string; init: RequestInit }[] = [];
    const result = await adapter.fetchUsage(
      { provider: "openrouter", credential },
      {
        fetch: async (url, init) => {
          requests.push({ url, init });
          return Response.json({
            data: url.endsWith("/key")
              ? { limit: 999, usage: 1, free_model_daily_requests: { limit: 50, used: 12 } }
              : { total_credits: credits, total_usage: usage },
          });
        },
      },
    );
    expect(result?.metadata?.balanceUsd).toBe(expected);
    expect(requests.map(({ url }) => url)).toEqual([
      "https://openrouter.ai/api/v1/key",
      "https://openrouter.ai/api/v1/credits",
    ]);
    expect(requests[1].init.headers).toBe(requests[0].init.headers);
    expect(requests[1].init.headers).toEqual({ Authorization: "Bearer fake" });
    expect(requests[1].init.redirect).toBe("error");
  }
});

test("optional balance failures and invalid data preserve the free quota", async () => {
  const { adapter } = setup();
  for (const balance of [
    new Response(null, { status: 403 }),
    Response.json({ data: { total_credits: "10", total_usage: 3 } }),
    new Response('{"data":{"total_credits":1e999,"total_usage":3}}'),
    Response.json({ data: { total_credits: 10, total_usage: null } }),
    new Response("{", { headers: { "content-type": "application/json" } }),
    null,
  ]) {
    const result = await adapter.fetchUsage(
      { provider: "openrouter", credential },
      {
        fetch: async (url) => {
          if (url.endsWith("/key"))
            return Response.json({ data: { free_model_daily_requests: { limit: 50, used: 12 } } });
          if (balance === null) throw new Error("credits unavailable");
          return balance;
        },
      },
    );
    expect(result?.limits[0].amount).toMatchObject({ used: 12, limit: 50 });
    expect(result?.metadata?.balanceUsd).toBeUndefined();
  }
});

test("parent cancellation interrupts the optional balance request", async () => {
  const { adapter } = setup();
  const controller = new AbortController();
  const cancelled = new Error("cancelled");
  await expect(
    adapter.fetchUsage(
      { provider: "openrouter", credential, signal: controller.signal },
      {
        fetch: async (url, init) => {
          if (url.endsWith("/key"))
            return Response.json({ data: { free_model_daily_requests: { limit: 50, used: 12 } } });
          expect(init.signal).not.toBe(controller.signal);
          controller.abort(cancelled);
          throw init.signal?.reason;
        },
      },
    ),
  ).rejects.toBe(cancelled);
});

test("only affected models are stopped by exhausted quota", async () => {
  const future = Date.now() + 60_000;
  for (const [provider, id, expected] of [
    ["openrouter", "vendor/model:free", true],
    ["openrouter", "openrouter/free", true],
    ["openrouter", "vendor/model", false],
    ["opencode-go", "openrouter/free", false],
    ["anthropic", "vendor/model:free", false],
  ] as const)
    expect(await aborted(provider, id, [report("free-model-daily", future)])).toBe(expected);
});

test("missing or expired quota and other credentials do not stop a request", async () => {
  const future = Date.now() + 60_000;
  const run = (reports: Report[], credentialId?: number) =>
    aborted("openrouter", "vendor/model:free", reports, credentialId);
  expect(await run([])).toBe(false);
  expect(await run([report("free-model-daily")])).toBe(false);
  expect(await run([report("free-model-daily", Date.now() - 1)])).toBe(false);
  expect(await run([report("weekly", future)])).toBe(false);
  expect(await run([report("free-model-daily", future, 1), report("weekly", future, 2)], 2)).toBe(
    false,
  );
  expect(await run([report("weekly", future, 1), report("free-model-daily", future, 2)], 2)).toBe(
    true,
  );
  expect(
    await run([report("free-model-daily", future, 1), report("free-model-daily", future, 2)], 3),
  ).toBe(false);
  expect(
    await run([report("free-model-daily", future), report("free-model-daily", future, 2)], 1),
  ).toBe(false);
  expect(
    await run([report("free-model-daily", future, 1), report("free-model-daily", future, 2)]),
  ).toBe(false);
});
