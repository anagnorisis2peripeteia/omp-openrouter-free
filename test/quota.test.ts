import { expect, test } from "bun:test";
import extension from "../index";

type Adapter = {
  fetchUsage: (
    args: { provider: string; credential: typeof credential },
    ctx: { fetch: () => Promise<Response> },
  ) => Promise<{
    fetchedAt: number;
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
  const fetchUsage = (data: object) =>
    adapter.fetchUsage(
      { provider: "openrouter", credential },
      { fetch: async () => Response.json({ data }) },
    );
  expect(await fetchUsage({ limit: 100, usage: 100, limit_remaining: 0 })).toBeNull();
  const result = await fetchUsage({
    limit: 100,
    usage: 100,
    limit_remaining: 0,
    free_model_daily_requests: { limit: 50, used: 12 },
  });
  if (!result) throw new Error("Expected a request quota report");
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
