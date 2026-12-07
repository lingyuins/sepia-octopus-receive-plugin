[English](README.en.md) | [简体中文](README.md)

# Octopus Receive

A Sepia plugin that imports an [Octopus](https://github.com/bestruirui/octopus) backup JSON into this gateway through the management API. The sandboxed UI parses the backup and maps each entity into small management-API requests; the WASM guest forwards them through the `admin.request` host capability using the invoking administrator's session. Requires the `admin` permission and an administrator login.

## What is imported

| Octopus | Sepia | Notes |
| --- | --- | --- |
| `channel_groups` | provider groups (`octopus-<id>`) | reused if present |
| `channels` + `channel_keys` | providers + keys | type 0/5/6 → `openai`, 1 → `openai-responses`, 2 → `anthropic`, 3 → `gemini`; other types are skipped with a reason. Multiple `base_urls` become a unified channel; every address gets the full key set. `channel_keys.supported_models` → per-key model scopes (`key_models`); `custom_model` is merged into the model list; `base_urls.suffix_mode = custom` strips known OpenAI endpoint-path suffixes with Octopus semantics. |
| `groups` + `group_items` | routes + candidates | candidates ordered by `priority`; mode 1→round-robin, 2→random, 4→weighted, 3→priority, 5→p2c (load-aware approximation); `session_keep_time > 0` → sticky. Non-`chat` endpoint types are skipped. |
| `llm_infos` | model pricing | $/M tokens → integer micros/token (minimum 1 when priced); `cache_read`/`cache_write` migrate as cache-read/cache-write prices. |
| `api_keys` | client keys + policies | preserves the plaintext secret, scope, limits and future expiry; IP whitelist, per-model quotas and excluded channels are applied via `/keys/{id}/policy`. |
| `custom_header` / `param_override` / `request_rewrite` | provider request rewriting (`headers` / `param_defaults` / `prompt_replace`) | `custom_header` → static outbound `headers`; `param_override` migrates only the four defaults `max_tokens`, `max_completion_tokens`, `temperature`, `top_p` (applied only when the request omits them); `request_rewrite.header_profile = codex` expands to the 4 fixed headers; `prompt_rules` → `prompt_replace`, which only touches system/developer prompts. |
| `settings` (partial) | gateway settings | `relay_max_total_attempts` (1–16) → `max_attempts`; `relay_log_content_enabled` → `log_bodies`; `relay_log_keep_period` (retention enabled, 1–3650) → `body_retention_days`. Off by default; the preview lists every pending change before you opt in. |

## Semantic differences (disclosed)

- **v1 backup ciphertext**: `enc:`-prefixed `channel_key`/`api_key` values are source-instance ciphertext this gateway cannot decrypt; they are skipped with a hint to re-export using Octopus v2 (plaintext). Dead credentials are never stored.
- **Routing mode 5 (auto)** is success-rate driven; Sepia has no success-rate strategy, so it maps to `p2c` (in-flight load aware) as an approximation. Mode 3 (failover) maps to `priority` (saved order).
- **`session_keep_time`** maps to `sticky` (last success first); the TTL itself has no Sepia equivalent and the loss is disclosed. Per-group `first_token_time_out`/`attempt_time_out` (Sepia timeouts are gateway-wide settings), `condition` routing, `thinking_mode` and non-standard `outbound_format` values (`*_only`/`passthrough`/`raw`) are not migrated and are disclosed item by item.
- **`match_regex`** converts with Octopus's **unanchored** matching semantics: literal branches without `^`/`$` are wrapped as `*…*`, and `.*` runs become `*`. Real regex metacharacters cannot be represented; the route keeps its slug pattern and the loss is logged.
- **Channel-level `pool_id` (account pools) / `node_id` (node relay) / proxy settings** have no Sepia equivalent: the channel is still imported with its inline keys as a direct connection and each binding is disclosed; bind a Sepia proxy pool manually if needed.
- **`allowed_group_categories`** restricts which Octopus *groups* (routes) a key can see. Sepia's `allowed_groups` filters *provider groups* instead, so the two are not equivalent. Rather than grant everything, the importer narrows the key's model scope to the slugs and member models of the matching routes.
- **Expired keys** (`expire_at` in the past) are skipped — Sepia rejects past expirations.
- **Unsupported rewriting is skipped item by item and disclosed**: the `profile` message shaping (all of `openai_chat_compat`, everything except the fixed headers for `codex`), `tool_role_strategy = stringify_to_user`, `system_message_strategy = merge`, `prompt_rules` the Rust regex engine cannot compile (lookaround, backreferences, atomic groups, conditionals), reserved/sensitive headers (authorization, cookie, host, content-length, …), invalid header names or multiline values, and `param_override` keys outside the four supported fields. Skipped rewriting is never reported as migrated.
- **`prompt_rules` replacements**: ECMAScript named-group references `$<name>` become Rust `${name}`. Sepia uses the Rust regex engine, which has no lookaround or backreferences, so such rules are skipped during Analyze.
- **Gateway settings**: `relay_max_total_attempts` above 16 (including Octopus's built-in default 64) is disclosed, not migrated — Sepia's `max_attempts` range is 0–16. `relay_retry_count`, `relay_route_retries`, circuit-breaker/cooldown/key-selection settings have no per-key equivalent and are disclosed. Settings writes are idempotent: values already matching the gateway produce no request.
- **Idempotency**: providers are reused when an existing provider has the same name *and* first endpoint, or when only the first endpoint matches (compared after endpoint normalization, so addresses stored with a path suffix by an older plugin version still match, and a renamed collision such as `Dup (2)` still matches by endpoint); a reused provider with rewriting is updated in place with `PUT /providers/{id}`, writing the four rewriting arrays without sending secrets or clearing existing keys, and no request is sent when the stored rules already match. Routes are reused by slug, groups by id and keys by name. Re-importing the same backup does not create duplicates. A unique ` (n)` suffix is only appended when the name collides with an existing provider *and* the endpoint differs.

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

Pure mapping logic is covered by `mapping.test.mjs` (protocol mapping, name uniqueness, id-based candidates, multi-address keys, per-key model scopes, endpoint normalization and idempotent reuse, v1 ciphertext skipping, sticky/p2c strategies, unanchored regex conversion, cache pricing, gateway-settings mapping, key policies/expiry/categories, request rewriting and its skip disclosure).