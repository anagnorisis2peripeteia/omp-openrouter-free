# OpenRouter Free for omp

Tested with omp **19.8.2**. [Daily compatibility checks](https://github.com/anagnorisis2peripeteia/omp-openrouter-free/actions/workflows/compat.yml)

From the parent directory of your local copy:

```sh
omp install ./omp-openrouter-free
omp usage --provider openrouter --redact
```

Start a new session. The extension reports free-model requests used and remaining today. Only `:free` variants and `openrouter/free` stop when the active account reports exhaustion. Paid models are unaffected. Cached reports can lag usage. Missing, expired or ambiguous reports do not stop a request.

## Optional Tern companion

```sh
tern plugin install github.com/anagnorisis2peripeteia/omp-openrouter-free/tern
```

In **Edit widgets**, add **OpenRouter Free**. The companion uses the same account as `omp usage`; it needs no separate key. The fill shows requests used, and the tick marks the fraction of the UTC day elapsed. Hover for the difference in percentage points and the countdown to 00:00 UTC. Click to refresh. A dash means no unambiguous current free quota.

The dollar figure is [remaining account credit](https://openrouter.ai/docs/api_reference/limits), not the key's spending limit. The usage provider reads `/api/v1/credits` with the same key and reports `metadata.balanceUsd`. If the account doesn't allow that lookup, the widget shows just the free quota. Only the request counter affects routing.

## Native alternative

[Native branch](https://github.com/anagnorisis2peripeteia/oh-my-pi/tree/feat/openrouter-free) · [Release patches](https://github.com/anagnorisis2peripeteia/omp-openrouter-free/releases). Use the native branch **instead of** the extension for quota-aware routing. The Tern companion works with either.
