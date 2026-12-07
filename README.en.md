[English](README.en.md) | [简体中文](README.md)

# Octopus Receive

A Sepia plugin that imports dump v2 backups from the final maintained [lingyuins/Octopus](https://github.com/lingyuins/octopus) fork. Only that fork's backup schema is targeted. The sandboxed UI maps the backup to management-API requests, forwarded by the WASM guest through `admin.request` using the invoking administrator's session. Requires the `admin` permission and an administrator login.

## What is imported

| Octopus | Sepia | Notes |
| --- | --- | --- |
| `channel_groups` | provider groups (`octopus-<id>`) | reused if present |
| `channels` + `channel_keys` | providers + keys | type 0/5/6 → `openai`, 1 → `openai-responses`, 2 → `anthropic`, 3 → `gemini`; other types are skipped with a reason. Multiple `base_urls` become a unified channel; every address gets the full key set. `channel_keys.supported_models` → per-key model scopes (`key_models`); `custom_model` is merged into the model list; `base_urls.suffix_mode = custom` strips known OpenAI endpoint-path suffixes with Octopus semantics. |
| `groups` + `group_items` | routes + candidates | candidates ordered by `priority`; mode 1→round-robin, 2→random, 4→weighted, 3→priority, 5→latency (failure penalties and cold-start exploration approximation); `session_keep_time > 0` → sticky. Non-`chat` endpoint types are skipped. |
| `llm_infos` | model pricing | $/M tokens → integer micros/token (minimum 1 when priced); `cache_read`/`cache_write` migrate as cache-read/cache-write prices. |
| `api_keys` | client keys + policies | preserves the plaintext secret, scope, limits and future expiry; IP whitelist, per-model quotas and excluded channels are applied via `/keys/{id}/policy`. |
| `custom_header` / `param_override` / `request_rewrite` | provider request rewriting (`headers` / `param_defaults` / `prompt_replace`) | `custom_header` → static outbound `headers`; `param_override` migrates only the four defaults `max_tokens`, `max_completion_tokens`, `temperature`, `top_p` (applied only when the request omits them); `request_rewrite.header_profile = codex` expands to the 4 fixed headers; `prompt_rules` → `prompt_replace`, which only touches system/developer prompts. |
| `settings` (partial) | gateway settings | `relay_max_total_attempts` (1–16) → `max_attempts`; `relay_log_content_enabled` → `log_bodies`; `relay_log_keep_period` (retention enabled, 1–3650) → `body_retention_days`. Off by default; the preview lists every pending change before you opt in. |

## Semantic differences (disclosed)

- **v1 backup ciphertext**: `enc:`-prefixed `channel_key`/`api_key` values are source-instance ciphertext this gateway cannot decrypt; they are skipped with a hint to re-export using Octopus v2 (plaintext). Dead credentials are never stored.
- **Routing mode 5 (auto)** is success-rate driven; Sepia has no equivalent, so it maps to `latency` (EWMA first-byte latency, failure penalties and unknown candidates first), with an explicit loss notice. `p2c`, which only compares in-flight load, is not an appropriate mapping. Mode 3 (failover) maps to `priority` (saved order).
- **`session_keep_time`** maps to route-wide `sticky` (last success first), not faithful session affinity: the TTL, per-key/request-model isolation and original balancing mode are lost. Per-group timeouts, `condition`, `thinking_mode` and restrictive `outbound_format` values (`*_only`/`passthrough`/`raw`) are not migrated and are disclosed.
- **`match_regex`** converts with Octopus's **unanchored** matching semantics: literal branches without `^`/`$` are wrapped as `*…*`, and `.*` runs become `*`. Real regex metacharacters cannot be represented; the route keeps its slug pattern and the loss is logged.
- **Channel `pool_id` / `node_id` / proxy bindings** are not migrated automatically; only inline keys are imported. A node channel stores an Octopus node-local address that is unusable without Octopus and must be replaced before enabling it. Proxy pools can be bound manually in Sepia.
- **`allowed_group_categories`** restricts which Octopus *groups* (routes) a key can see. Sepia's `allowed_groups` filters *provider groups* instead, so the two are not equivalent. Rather than grant everything, the importer narrows the key's model scope to the slugs and member models of the matching routes.
- **Expired keys** (`expire_at` in the past) are skipped — Sepia rejects past expirations.
- **Unsupported rewriting is skipped item by item and disclosed**: the `profile` message shaping (all of `openai_chat_compat`, everything except the fixed headers for `codex`), `tool_role_strategy = stringify_to_user`, `system_message_strategy = merge`, `prompt_rules` the Rust regex engine cannot compile (lookaround, backreferences, atomic groups, conditionals), reserved/sensitive headers (authorization, cookie, host, content-length, …), invalid header names or multiline values, and `param_override` keys outside the four supported fields. Skipped rewriting is never reported as migrated.
- **`prompt_rules` replacements**: ECMAScript named-group references `$<name>` become Rust `${name}`. Sepia uses the Rust regex engine, which has no lookaround or backreferences, so such rules are skipped during Analyze.
- **Gateway settings**: attempt caps above 16 are not migrated. Octopus's 0 means its built-in default 64, never Sepia's unlimited 0. Unsupported retry/circuit-breaker settings are disclosed when they differ from Octopus defaults; non-sequential key selection still gets a loss notice. Unset Sepia settings are compared using their effective defaults to avoid redundant writes. Gateway-settings import remains off by default.
- **Reuse and idempotency**: providers match by name plus first endpoint or by endpoint alone, after normalization; legacy full OpenAI endpoint paths are repaired. Reuse adds missing models without pruning local models or routes. Existing rewriting is preserved when the backup supplies none, as are stored keys, other addresses, enabled state and proxy binding. Scoped keys are reapplied by backup plaintext to every matching address, never by key position and never by adding credentials. A re-import may send the same PUT again but leaves persistent state and key counts unchanged. Routes match by slug, groups by id and client keys by name. A ` (n)` name suffix is used only when the name collides and the endpoint differs.

## Build & package

```sh
cargo build --target wasm32-unknown-unknown --release
node package.mjs   # writes octopus-receive.zip (manifest + plugin.wasm + ui/)
```

`Cargo.toml` pulls `sepia-plugin-sdk` from the Sepia repository over git, pinned to rev `e912ca66f0` (which includes the bump allocator `ensure_capacity` fix), so a standalone clone builds without a sibling Sepia checkout. When developing inside a Sepia checkout, create a gitignored `.cargo/config.toml` pointing at the local path, so the build picks up the SDK from your working tree (`paths` overrides do not rewrite `Cargo.lock`, so `--locked` keeps working):

```toml
paths = ["../backend/plugin-sdk"]
```

Install the zip from Plugins → Install plugin, enable it, then Open UI. Choose a backup JSON, Analyze, review the counts and skipped items, then Import.

## Tests

```sh
node --test mapping.test.mjs
```

`mapping.test.mjs` covers additive reuse, scoped-key requests across addresses, normalized endpoints, v1 ciphertext, sticky/latency loss notices, unanchored regex, cache pricing, setting defaults, policies and rewriting. Unified-provider reuse requires a Sepia gateway containing the fix that applies plaintext-matched key scopes to every address; `backend/tests/unified_channel.rs` covers that HTTP path.