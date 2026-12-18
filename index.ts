import type { UsageProvider } from "@oh-my-pi/pi-ai";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import {
  buildUsageAmount,
  DAY_MS,
  throwOnUsageAuthFailure,
  usageStatus,
} from "@oh-my-pi/pi-ai/usage/shared";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { isRecord } from "@oh-my-pi/pi-utils";

const ORIGIN = "https://openrouter.ai";
const DAILY = "free-model-daily";

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const openRouter: UsageProvider = {
  id: "openrouter",
  validatesCredentials: true,
  supports: ({ provider, credential }) =>
    provider === "openrouter" && credential.type === "api_key",
  async fetchUsage({ provider, credential, baseUrl, signal }, ctx) {
    if (!credential.apiKey || (baseUrl && URL.parse(baseUrl)?.origin !== ORIGIN)) return null;
    const fetchedAt = Date.now();
    const headers = { Authorization: `Bearer ${credential.apiKey}` };
    const response = await ctx.fetch(`${ORIGIN}/api/v1/key`, {
      headers,
      redirect: "error",
      signal,
    });
    throwOnUsageAuthFailure(response, "OpenRouter");
    if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
    if (!response.ok) return null;

    const body: unknown = await response.json();
    const quota = isRecord(body) && isRecord(body.data) && body.data.free_model_daily_requests;
    if (!isRecord(quota) || !isCount(quota.limit) || !quota.limit) return null;
    const { limit, remaining } = quota;
    const used = quota.used === undefined && isCount(remaining) ? limit - remaining : quota.used;
    if (!isCount(used)) return null;
    const left = Math.max(0, limit - used);
    if (remaining !== undefined && remaining !== left) return null;
    const amount = buildUsageAmount({ used, limit, remaining: left, unit: "requests" });
    const resetsAt = (Math.floor(fetchedAt / DAY_MS) + 1) * DAY_MS;
    let metadata: { balanceUsd: number } | undefined;
    try {
      const balanceSignal = AbortSignal.timeout(2500);
      const creditsResponse = await ctx.fetch(`${ORIGIN}/api/v1/credits`, {
        headers,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, balanceSignal]) : balanceSignal,
      });
      if (creditsResponse.ok) {
        const credits: unknown = await creditsResponse.json();
        if (isRecord(credits) && isRecord(credits.data)) {
          const { total_credits, total_usage } = credits.data;
          if (
            typeof total_credits === "number" &&
            Number.isFinite(total_credits) &&
            typeof total_usage === "number" &&
            Number.isFinite(total_usage)
          ) {
            const balanceUsd = total_credits - total_usage;
            if (Number.isFinite(balanceUsd)) metadata = { balanceUsd };
          }
        }
      }
    } catch {
      // Account balance is optional; a failed credits request must not hide a valid quota.
    }
    signal?.throwIfAborted();
    return {
      provider,
      fetchedAt,
      ...(metadata && { metadata }),
      limits: [
        {
          id: DAILY,
          label: "Daily free requests",
          scope: { provider, tier: "free", windowId: "1d" },
          window: { id: "1d", label: "Daily", durationMs: DAY_MS, resetsAt },
          amount,
          status: usageStatus(amount.usedFraction),
        },
      ],
    };
  },
};

export default function openRouterFree(pi: ExtensionAPI) {
  if (!defaultUsageProvider("openrouter")) pi.registerProvider("openrouter", { usage: openRouter });

  // Stock omp can register usage providers, but not credential ranking strategies.
  pi.on("before_provider_request", async (_, ctx) => {
    if (ctx.model?.provider !== "openrouter") return;
    const { provider, id, baseUrl } = ctx.model;
    if (!id.endsWith(":free") && id !== "openrouter/free") return;

    const { sessions, usage } = ctx.modelRegistry.authStorage;
    const credentialId = sessions.sticky?.(
      provider,
      ctx.sessionManager.getSessionId(),
    )?.credentialId;
    const reports = await usage.reports({ provider, baseUrlResolver: () => baseUrl });
    if (!reports?.length || (credentialId === undefined && reports.length !== 1)) return;
    const report =
      credentialId === undefined
        ? reports[0]
        : reports.find((row) => row.metadata?.credentialId === credentialId);
    const limit = report?.limits.find((row) => row.id === DAILY);
    const reset = limit?.window?.resetsAt;
    if (limit?.status !== "exhausted" || !reset || reset <= Date.now()) return;
    const message = `${provider}: ${limit.label} exhausted until ${new Date(reset).toISOString()}`;
    if (ctx.mode === "print") process.stderr.write(`${message}\n`);
    else ctx.ui.notify(message, "warning");
    ctx.abort();
  });
}
