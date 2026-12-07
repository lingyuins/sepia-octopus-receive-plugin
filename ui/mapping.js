// Octopus backup → Sepia management-API request mapping (pure, testable).
// All functions run in the sandboxed plugin UI; the guest only forwards the
// resulting {path, method, body} requests through the admin.request capability.
//
// References are resolved to provider ids at execution time: mapProviders
// returns a channel→name map, the UI swaps it for channel→id once providers
// exist, and mapRoutes/mapPrices then emit id-based requests directly.

var OctopusMapping = (function () {
function slugify(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'imported'
}

function uniqueSlug(name, used) {
  const base = slugify(name)
  let slug = base
  let n = 2
  while (used.has(slug)) slug = `${base}-${n++}`
  used.add(slug)
  return slug
}

// Append " (n)" until the name is unique (providers.name is UNIQUE).
function uniqueName(name, used) {
  let candidate = name
  let n = 2
  while (used.has(candidate)) candidate = `${name} (${n++})`
  used.add(candidate)
  return candidate
}

// Octopus outbound type → Sepia provider protocol.
// 0 chat / 5 embedding / 6 mimo → openai; 1 response → openai-responses;
// 2 anthropic; 3 gemini. Types without a Sepia equivalent return null (skip).
function protocolFor(type) {
  switch (type) {
    case 0: case 5: case 6: return 'openai'
    case 1: return 'openai-responses'
    case 2: return 'anthropic'
    case 3: return 'gemini'
    default: return null
  }
}

function splitModels(value) {
  return String(value || '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean)
}

// $/M tokens → integer micros/token (round to nearest, minimum 1 when priced).
function priceMicros(value) {
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount <= 0) return 0
  return Math.max(1, Math.round(amount * 1_000_000))
}

// Octopus group mode → Sepia routing strategy id.
// 3 failover → priority (saved order). 5 auto maps to latency as an
// approximation with failure penalties and cold-start exploration. Sticky is
// route-wide last-success-first, not Octopus's per-key/model session with TTL.
function strategyFor(mode, sessionKeepTime) {
  if (Number(sessionKeepTime) > 0) return 'sticky'
  switch (mode) {
    case 1: return 'round-robin'
    case 2: return 'random'
    case 4: return 'weighted'
    case 5: return 'latency'
    default: return 'priority'
  }
}

function baseUrls(channel) {
  const urls = Array.isArray(channel.base_urls) ? channel.base_urls : []
  return urls.map((entry) => (entry && entry.url ? String(entry.url) : '')).filter(Boolean)
}

// The suffix_mode of one raw address entry (matched after trailing-slash
// trim, like Octopus getBaseURLSuffixMode).
function suffixModeOf(channel, url) {
  const target = String(url).trim().replace(/\/+$/, '')
  for (const entry of Array.isArray(channel.base_urls) ? channel.base_urls : []) {
    if (entry && String(entry.url || '').trim().replace(/\/+$/, '') === target) return entry.suffix_mode
  }
  return ''
}

// v1 backups carry source-instance enc: ciphertext that no other gateway can
// decrypt (Octopus issue #247); importing it would store dead credentials.
function isEncryptedSecret(value) {
  return String(value || '').startsWith('enc:')
}

function channelKeys(backup, channelId) {
  return (backup.channel_keys || [])
    .filter((key) => key.channel_id === channelId && key.enabled !== false && key.channel_key)
    .sort((a, b) => (a.priority || 0) - (b.priority || 0))
}

// Per-key model scopes (channel_keys.supported_models → provider key_models).
// Entries follow secret order and omit unscoped keys (NULL = every model).
function keyScopes(keys) {
  return keys
    .filter((key) => splitModels(key.supported_models).length > 0)
    .map((key) => ({ secret: key.channel_key, models: splitModels(key.supported_models) }))
}

// Octopus base_urls carry a suffix_mode that rewrites the stored address at
// relay time; Sepia stores the address verbatim and appends its own version
// segment. "custom" strips a known OpenAI endpoint path so pasted full
// endpoint URLs land on the same upstream (mirrors trimKnownOpenAIEndpointPath).
const OPENAI_ENDPOINT_SUFFIXES = ['/v1/chat/completions', '/chat/completions', '/v1/responses', '/responses', '/v1/embeddings', '/embeddings']
function normalizeEndpoint(entry, protocol) {
  let url = String((entry && entry.url) || '').trim().replace(/\/+$/, '')
  const mode = String((entry && entry.suffix_mode) || '').trim().toLowerCase()
  if (mode === 'custom' && (protocol === 'openai' || protocol === 'openai-responses')) {
    const lower = url.toLowerCase()
    for (const suffix of OPENAI_ENDPOINT_SUFFIXES) {
      if (lower.endsWith(suffix)) { url = url.slice(0, url.length - suffix.length).replace(/\/+$/, ''); break }
    }
  }
  return url
}

// Convert an Octopus match_regex into Sepia glob patterns. Octopus matches
// UNANCHORED (regexp2 MatchString), so every glob is wrapped in `*…*` unless
// the source anchors that side; literal alternations and ".*" runs are
// representable. Real regex metacharacters return null so the caller keeps
// the slug pattern and discloses the loss.
function regexToGlobs(regex) {
  let source = String(regex || '').trim()
  if (!source) return null
  const anchoredStart = source.startsWith('^')
  const anchoredEnd = source.endsWith('$') && !source.endsWith('\\$')
  if (anchoredStart) source = source.slice(1)
  if (anchoredEnd) source = source.slice(0, -1)
  if (/[+?()[\]{}\\]/.test(source)) return null
  const branches = source.split('|')
  const globs = []
  for (const branch of branches) {
    const trimmed = branch.trim()
    if (!trimmed) return null
    // ".*" runs become "*"; any other dot is a regex metacharacter.
    const body = trimmed.split('.*').join('\u0000')
    if (/[.*]/.test(body)) return null
    const glob = body.split('\u0000').join('*')
    globs.push((anchoredStart ? '' : '*') + glob + (anchoredEnd ? '' : '*'))
  }
  return globs
}

// ---------------------------------------------------------------------------
// Request rewriting: Octopus channel fields → Sepia provider/route rewrite
// arrays (headers, param_replace, prompt_replace, param_defaults).
// ---------------------------------------------------------------------------

// Headers Sepia refuses to store because they carry auth or framing. Mirrored
// here so an import discloses the loss instead of failing at the gateway.
const REWRITE_RESERVED_HEADERS = [
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'host',
  'x-api-key', 'x-goog-api-key', 'anthropic-version', 'content-length',
  'transfer-encoding', 'connection', 'keep-alive',
]

// Octopus codex header profile (internal/transformer/rewrite/config.go:58-63).
const CODEX_HEADERS = [
  { name: 'User-Agent', value: 'Codex Desktop/0.131.0 (Windows 10.0.19045; x86_64) unknown (Codex Desktop; 26.519.21041)' },
  { name: 'Origin', value: 'https://chat.openai.com' },
  { name: 'Referer', value: 'https://chat.openai.com/' },
  { name: 'Accept', value: 'application/json' },
]

// Octopus param_override honors exactly these fields
// (internal/relay/rewrite.go:70-93), all only-if-absent like Sepia defaults.
const PARAM_DEFAULT_FIELDS = [
  ['max_tokens', 'int'],
  ['max_completion_tokens', 'int'],
  ['temperature', 'number'],
  ['top_p', 'number'],
]

// Keep only the last rule per key, preserving that last rule's position.
function dedupeByKey(rules, keyOf) {
  const lastIndex = new Map()
  rules.forEach((rule, index) => lastIndex.set(keyOf(rule), index))
  return rules.filter((rule, index) => lastIndex.get(keyOf(rule)) === index)
}

// HTTP token characters (RFC 7230 tchar) — mirrors HeaderName::from_bytes so
// an invalid name is disclosed here instead of failing the whole save at the
// gateway.
function isValidHeaderName(name) {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)
}

function mapCustomHeaders(list, skipped, providerName) {
  const rules = []
  for (const entry of Array.isArray(list) ? list : []) {
    const name = String((entry && (entry.header_key != null ? entry.header_key : entry.name)) || '').trim()
    const value = entry ? String(entry.header_value != null ? entry.header_value : (entry.value != null ? entry.value : '')) : ''
    if (!name) { skipped.push({ kind: 'rewrite', name: providerName, reason: 'custom_header with an empty name' }); continue }
    if (REWRITE_RESERVED_HEADERS.indexOf(name.toLowerCase()) >= 0) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `custom_header ${name} is a reserved header and cannot be migrated` })
      continue
    }
    if (!isValidHeaderName(name)) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `custom_header ${name} is not a valid HTTP header name` })
      continue
    }
    if (/[\r\n]/.test(value)) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `custom_header ${name} value must be a single line` })
      continue
    }
    rules.push({ name, value })
  }
  return dedupeByKey(rules, (rule) => rule.name.toLowerCase())
}

// Sepia only knows 4 scalar defaults; everything else in the Octopus JSON is
// disclosed rather than silently dropped.
function mapParamDefaults(override, skipped, providerName) {
  if (override == null || override === '') return []
  let parsed = override
  if (typeof override === 'string') {
    try { parsed = JSON.parse(override) } catch (error) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: 'param_override is not valid JSON' })
      return []
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    skipped.push({ kind: 'rewrite', name: providerName, reason: 'param_override is not a JSON object' })
    return []
  }
  const rules = []
  for (const [field, kind] of PARAM_DEFAULT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, field)) continue
    const value = parsed[field]
    const valid = kind === 'int'
      ? typeof value === 'number' && Number.isInteger(value)
      : typeof value === 'number' && Number.isFinite(value)
    if (!valid) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `param_override ${field} must be a ${kind === 'int' ? 'whole number' : 'number'}` })
      continue
    }
    rules.push({ field, value })
  }
  for (const field of Object.keys(parsed)) {
    if (PARAM_DEFAULT_FIELDS.some((entry) => entry[0] === field)) continue
    skipped.push({ kind: 'rewrite', name: providerName, reason: `param_override ${field} has no Sepia equivalent (only max_tokens, max_completion_tokens, temperature, top_p)` })
  }
  return rules
}

// Rust's regex crate has no lookaround, backreferences, atomic groups or
// conditionals; such patterns must not be imported (the gateway rejects them).
function rustRegexCompatible(pattern) {
  const source = String(pattern == null ? '' : pattern)
  if (!source) return false
  return !/\(\?<?[=!]|\(\?>|\(\?\(|\\[1-9]|\\k</.test(source)
}

// ECMAScript named groups use $<name>; Rust replacement syntax is ${name}.
function rustReplacement(replacement) {
  return String(replacement == null ? '' : replacement).replace(/\$<([A-Za-z_][A-Za-z0-9_]*)>/g, '${$1}')
}

function mapPromptRules(list, skipped, providerName) {
  const rules = []
  for (const entry of Array.isArray(list) ? list : []) {
    const pattern = String((entry && entry.pattern != null) ? entry.pattern : '')
    if (!pattern) { skipped.push({ kind: 'rewrite', name: providerName, reason: 'prompt rule with an empty pattern' }); continue }
    if (!rustRegexCompatible(pattern)) {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `prompt rule ${pattern} uses regex features Sepia cannot compile (lookaround/backreference/atomic group)` })
      continue
    }
    rules.push({ pattern, replacement: rustReplacement(entry.replacement) })
  }
  return dedupeByKey(rules, (rule) => rule.pattern)
}

// Map one Octopus channel's rewriting configuration. `custom_header` and
// `param_override` apply regardless of request_rewrite.enabled; profile,
// prompt rules and the strategy flags only when enabled (Octopus semantics).
// Unsupported capabilities are disclosed, never reported as migrated.
function mapRewrite(channel, providerName) {
  const skipped = []
  let headers = mapCustomHeaders(channel.custom_header, skipped, providerName)
  const paramDefaults = mapParamDefaults(channel.param_override, skipped, providerName)
  let promptReplace = []
  const config = channel.request_rewrite
  if (config && config.enabled === true) {
    if (config.header_profile === 'codex') headers = dedupeByKey([...CODEX_HEADERS, ...headers], (rule) => rule.name.toLowerCase())
    promptReplace = mapPromptRules(config.prompt_rules, skipped, providerName)
    if (config.profile === 'openai_chat_compat') {
      skipped.push({ kind: 'rewrite', name: providerName, reason: 'request_rewrite profile openai_chat_compat not migrated (message shaping has no Sepia equivalent)' })
    } else if (config.profile === 'codex') {
      skipped.push({ kind: 'rewrite', name: providerName, reason: 'request_rewrite profile codex: only the fixed headers are migrated, message shaping is not' })
    }
    if (config.tool_role_strategy && config.tool_role_strategy !== 'keep') {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `tool_role_strategy ${config.tool_role_strategy} not migrated` })
    }
    if (config.system_message_strategy && config.system_message_strategy !== 'keep') {
      skipped.push({ kind: 'rewrite', name: providerName, reason: `system_message_strategy ${config.system_message_strategy} not migrated` })
    }
  }
  const fields = { headers, param_replace: [], prompt_replace: promptReplace, param_defaults: paramDefaults }
  return { fields, skipped, count: headers.length + promptReplace.length + paramDefaults.length }
}

// Canonical form used to decide whether a reused provider already carries the
// migrated rules (re-imports stay idempotent and issue no request).
function canonicalRewrite(source) {
  const value = source || {}
  const list = (entries) => (Array.isArray(entries) ? entries : [])
  const headers = list(value.headers)
    .map((rule) => [String(rule.name || '').toLowerCase(), String(rule.value == null ? '' : rule.value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const paramReplace = list(value.param_replace)
    .map((rule) => [String(rule.field || ''), String(rule.pattern || ''), String(rule.replacement || '')])
    .sort((a, b) => (a[0] + '\u0000' + a[1] < b[0] + '\u0000' + b[1] ? -1 : 1))
  const promptReplace = list(value.prompt_replace)
    .map((rule) => [String(rule.pattern || ''), String(rule.replacement || '')])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const paramDefaults = list(value.param_defaults)
    .map((rule) => [String(rule.field || ''), JSON.stringify(rule.value)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return JSON.stringify({ headers, param_replace: paramReplace, prompt_replace: promptReplace, param_defaults: paramDefaults })
}

// Preserve identity, addresses, existing models and credentials on reuse.
// Top-level key_models updates matching stored keys; empty secrets never add
// keys. Models are additive so an import cannot prune unrelated route members.
function providerUpdateBody(provider, fields, models = provider.models, scopes = [], endpoint = provider.endpoint) {
  const body = {
    name: provider.name,
    protocol: provider.protocol,
    endpoint,
    models,
    group_id: provider.group_id || 'official',
    enabled: provider.enabled !== false,
    mode: provider.mode || 'single',
    plugin_id: provider.plugin_id == null ? null : provider.plugin_id,
    secret: '',
    secrets: [],
    key_models: scopes,
    headers: fields.headers || [],
    param_replace: fields.param_replace || [],
    prompt_replace: fields.prompt_replace || [],
    param_defaults: fields.param_defaults || [],
  }
  if (body.mode === 'unified') {
    body.endpoints = (Array.isArray(provider.endpoints) ? provider.endpoints : [])
      .map((entry, index) => ({ endpoint: index === 0 ? endpoint : entry.endpoint, secrets: [] }))
  }
  return body
}

// channels + channel_keys + channel_groups → group/provider create requests.
// Existing providers (by name) and groups (by id) are reused, making re-imports
// idempotent in effect; reused providers gain missing models and matching key
// scopes without adding credentials. Rewriting is updated only when the backup
// supplies rules. providerMap maps Octopus channel id → Sepia provider name.
function mapProviders(backup, existingProviders, existingGroups) {
  const requests = []
  const skipped = []
  const providerMap = new Map()
  // Index by the normalized endpoint too: a provider imported by an older
  // plugin version stored the raw address (e.g. with a /chat/completions
  // suffix); re-import must reuse it, not create a duplicate.
  const endpointKey = (endpoint, protocol) => normalizeEndpoint({ url: endpoint, suffix_mode: 'custom' }, protocol || 'openai')
  const existingByKey = new Map((existingProviders || []).map((provider) => [`${provider.name}\u0000${endpointKey(provider.endpoint, provider.protocol)}`, provider]))
  // A renamed collision (e.g. "Dup (2)") no longer matches the raw channel name,
  // so also index by endpoint: one endpoint maps to exactly one provider.
  const existingByEndpoint = new Map((existingProviders || []).map((provider) => [endpointKey(provider.endpoint, provider.protocol), provider]))
  const usedNames = new Set((existingProviders || []).map((provider) => provider.name))
  const knownGroups = new Set((existingGroups || []).map((group) => group.id))
  let rewriteRules = 0
  let rewriteUpdates = 0

  for (const group of backup.channel_groups || []) {
    const id = `octopus-${group.id}`
    if (!knownGroups.has(id)) {
      requests.push({ path: '/api/v1/groups', method: 'POST', body: { id, name: group.name, description: '' }, kind: 'group' })
      knownGroups.add(id)
    }
  }

  for (const channel of backup.channels || []) {
    const rawName = String(channel.name || `channel-${channel.id}`).trim() || `channel-${channel.id}`
    const protocol = protocolFor(channel.type)
    if (protocol === null) { skipped.push({ kind: 'provider', name: rawName, reason: `unsupported channel type ${channel.type}` }); continue }
    const urls = baseUrls(channel).map((url) => normalizeEndpoint({ url, suffix_mode: suffixModeOf(channel, url) }, protocol)).filter(Boolean)
    // v1 dumps export enc: ciphertext that this gateway can never decrypt;
    // those keys are dropped with a disclosure instead of stored dead.
    const allKeys = channelKeys(backup, channel.id)
    const encrypted = allKeys.filter((key) => isEncryptedSecret(key.channel_key)).length
    if (encrypted) skipped.push({ kind: 'provider', name: rawName, reason: `${encrypted} key(s) are enc: ciphertext from a v1 backup; re-export with Octopus v2 (plaintext) to migrate them` })
    const keys = allKeys.filter((key) => !isEncryptedSecret(key.channel_key))
    const models = splitModels(channel.model).concat(splitModels(channel.custom_model))
    const uniqueModels = Array.from(new Set(models))
    if (urls.length === 0 || keys.length === 0 || uniqueModels.length === 0) { skipped.push({ kind: 'provider', name: rawName, reason: 'missing endpoint, key or model' }); continue }
    if (Number(channel.pool_id) > 0) skipped.push({ kind: 'provider', name: rawName, reason: 'pool_id account pools have no Sepia equivalent; only inline channel keys are imported' })
    if (Number(channel.node_id) > 0) skipped.push({ kind: 'provider', name: rawName, reason: 'node_id transport is not migrated; the stored node-local endpoint is unusable without Octopus and must be replaced before enabling this provider' })
    if (channel.proxy === true || (channel.proxy_mode && channel.proxy_mode !== 'direct')) skipped.push({ kind: 'provider', name: rawName, reason: 'channel proxy settings are not migrated; bind a Sepia proxy pool manually if needed' })
    const rewrite = mapRewrite(channel, rawName)
    skipped.push(...rewrite.skipped)
    rewriteRules += rewrite.count
    const scopes = keyScopes(keys)
    const reuse = existingByKey.get(`${rawName}\u0000${urls[0]}`) || existingByEndpoint.get(urls[0])
    if (reuse) {
      providerMap.set(channel.id, reuse.name)
      if (reuse.id == null || !reuse.protocol || !reuse.endpoint || !Array.isArray(reuse.models)) {
        if (rewrite.count || scopes.length) skipped.push({ kind: 'provider', name: reuse.name, reason: 'existing provider is missing protocol/models; configuration not updated' })
        continue
      }
      const models = Array.from(new Set([...reuse.models, ...uniqueModels]))
      const rewriteChanged = rewrite.count > 0 && canonicalRewrite(reuse) !== canonicalRewrite(rewrite.fields)
      const endpointChanged = reuse.endpoint !== urls[0]
      // The read API hides secrets, so scoped keys cannot be compared by
      // identity. Reapply by secret at the host; never guess from key position.
      if (!rewriteChanged && models.length === reuse.models.length && !scopes.length && !endpointChanged) continue
      if (rewriteChanged) rewriteUpdates += 1
      requests.push({
        path: `/api/v1/providers/${reuse.id}`, method: 'PUT', kind: 'provider-update', name: reuse.name,
        body: providerUpdateBody(reuse, rewrite.count ? rewrite.fields : reuse, models, scopes, urls[0]),
      })
      continue
    }
    const name = uniqueName(rawName, usedNames)
    providerMap.set(channel.id, name)
    const groupId = channel.group_id != null ? `octopus-${channel.group_id}` : 'official'
    const enabled = channel.enabled !== false
    const secrets = keys.map((key) => key.channel_key)
    if (urls.length === 1) {
      requests.push({
        path: '/api/v1/providers', method: 'POST', kind: 'provider', name,
        body: { name, protocol, endpoint: urls[0], models: uniqueModels, secret: secrets[0], secrets, key_models: scopes, group_id: groupId, enabled, mode: 'single', ...rewrite.fields },
      })
    } else {
      requests.push({
        path: '/api/v1/providers', method: 'POST', kind: 'provider', name,
        body: {
          name, protocol, endpoint: urls[0], models: uniqueModels, secret: secrets[0], secrets, key_models: scopes, group_id: groupId, enabled, mode: 'unified',
          // Every address gets the full key set (Octopus keys are channel-level).
          // Top-level secret/secrets mirror the first address (backend requires them).
          endpoints: urls.map((url) => ({ endpoint: url, secrets, key_models: scopes })),
          ...rewrite.fields,
        },
      })
    }
  }
  return {
    requests, providerMap, skipped,
    rewrite: { rules: rewriteRules, updates: rewriteUpdates, skipped: skipped.filter((item) => item.kind === 'rewrite').length },
  }
}

// groups + group_items → route create requests. providerMap holds provider ids
// at execution time, so candidates are emitted as [provider_id, model] tuples.
// Existing routes (by slug) are reused. Non-chat endpoint types are skipped.
function mapRoutes(backup, providerMap, existingRoutes) {
  const requests = []
  const skipped = []
  const existingSlugs = new Set((existingRoutes || []).map((route) => route.slug))
  const usedSlugs = new Set(existingSlugs)
  const itemsByGroup = new Map()
  for (const item of backup.group_items || []) {
    const list = itemsByGroup.get(item.group_id) || []
    list.push(item)
    itemsByGroup.set(item.group_id, list)
  }
  for (const group of backup.groups || []) {
    const endpointType = String(group.endpoint_type || 'chat')
    if (endpointType !== 'chat') { skipped.push({ kind: 'route', name: String(group.name || ''), reason: `endpoint type ${endpointType} not supported` }); continue }
    const items = (itemsByGroup.get(group.id) || []).slice().sort((a, b) => (a.priority || 0) - (b.priority || 0))
    const candidates = []
    const weights = []
    for (const item of items) {
      const providerId = providerMap.get(item.channel_id)
      if (providerId == null || !item.model_name) continue
      candidates.push([providerId, String(item.model_name)])
      weights.push(Math.min(100, Math.max(1, Number(item.weight) || 1)))
    }
    if (candidates.length === 0) { skipped.push({ kind: 'route', name: String(group.name || ''), reason: 'no resolvable candidates' }); continue }
    const baseSlug = slugify(group.name)
    if (existingSlugs.has(baseSlug)) continue
    const slug = uniqueSlug(group.name, usedSlugs)
    const label = String(group.name || slug)
    const strategy = strategyFor(group.mode, group.session_keep_time)
    // Per-route knobs with no Sepia equivalent (its budgets are gateway-wide
    // settings and it has no condition/thinking/outbound-format routing).
    if (Number(group.session_keep_time) > 0) skipped.push({ kind: 'route', name: label, reason: `session_keep_time ${group.session_keep_time}s mapped to route-wide sticky (last success first); TTL, per-key/model isolation and the underlying mode are not preserved` })
    else if (Number(group.mode) === 5) skipped.push({ kind: 'route', name: label, reason: 'auto mapped to latency (failure-penalized EWMA and cold-start exploration), not success-rate routing' })
    if (Number(group.first_token_time_out) > 0 || Number(group.attempt_time_out) > 0) skipped.push({ kind: 'route', name: label, reason: 'per-group timeouts are not migrated; Sepia timeouts are gateway-wide settings (Settings → Routing)' })
    if (String(group.condition || '').trim()) skipped.push({ kind: 'route', name: label, reason: 'condition routing has no Sepia equivalent and is not migrated' })
    if (group.thinking_mode && group.thinking_mode !== 'auto') skipped.push({ kind: 'route', name: label, reason: `thinking_mode ${group.thinking_mode} is not migrated` })
    const format = String(group.outbound_format || '')
    if (format && format !== 'chat' && format !== 'responses' && format !== 'messages') skipped.push({ kind: 'route', name: label, reason: `outbound_format ${format} is not migrated; Sepia always tries both endpoint legs` })
    let patterns = [slug]
    const globs = regexToGlobs(group.match_regex)
    if (globs && globs.length) patterns = [slug, ...globs]
    else if (String(group.match_regex || '').trim()) skipped.push({ kind: 'route', name: label, reason: 'match_regex too complex for glob; only slug pattern imported' })
    requests.push({
      path: '/api/v1/routes', method: 'POST', kind: 'route', slug,
      body: {
        slug, name: String(group.name || slug), description: '',
        patterns, candidates, strategy,
        weights: strategy === 'weighted' ? weights : undefined,
        list_members: true, enabled: true,
      },
    })
  }
  return { requests, skipped }
}

// llm_infos → pricing requests keyed by provider id + model. Cache-read and
// cache-write prices ($/M tokens) ride along when configured (0 = unset).
function mapPrices(backup, providerMap) {
  const prices = new Map()
  for (const info of backup.llm_infos || []) {
    const input = priceMicros(info.input)
    const output = priceMicros(info.output)
    if (input > 0 && output > 0) {
      prices.set(String(info.name), { input, output, cacheRead: priceMicros(info.cache_read), cacheWrite: priceMicros(info.cache_write) })
    }
  }
  const requests = []
  for (const channel of backup.channels || []) {
    const providerId = providerMap.get(channel.id)
    if (providerId == null) continue
    const models = Array.from(new Set(splitModels(channel.model).concat(splitModels(channel.custom_model))))
    for (const model of models) {
      const price = prices.get(model)
      if (!price) continue
      const body = { provider_id: providerId, model, input_price_micros: price.input, output_price_micros: price.output }
      if (price.cacheRead > 0) body.cache_read_price_micros = price.cacheRead
      if (price.cacheWrite > 0) body.cache_write_price_micros = price.cacheWrite
      requests.push({ path: '/api/v1/models/pricing', method: 'POST', kind: 'price', providerId, body })
    }
  }
  return requests
}

// Categories restrict which Octopus groups (routes) a key can see. Sepia has no
// route-category concept, so we narrow the key's model scope to the slugs and
// member models of the matching routes instead of granting everything.
function categoryModels(backup, categories) {
  const wanted = new Set(categories.map((category) => category.toLowerCase()))
  const models = new Set()
  const groupIds = new Set()
  for (const group of backup.groups || []) {
    if (group.category && wanted.has(String(group.category).toLowerCase())) {
      models.add(slugify(group.name))
      groupIds.add(group.id)
    }
  }
  for (const item of backup.group_items || []) {
    if (groupIds.has(item.group_id) && item.model_name) models.add(String(item.model_name))
  }
  return Array.from(models)
}

// api_keys → client key create requests + per-key policies. Empty supported
// models with no category restriction means all models. Expired source keys
// are skipped (Sepia rejects past expirations). Policies are applied by the UI
// after creation via POST /keys/{id}/policy.
function mapKeys(backup, providerMap, existingKeys) {
  const requests = []
  const skipped = []
  const policies = new Map()
  const now = Date.now()
  const existingNames = new Set((existingKeys || []).map((key) => key.name))
  for (const key of backup.api_keys || []) {
    const name = String(key.name || `key-${key.id}`)
    // Idempotent re-import: a key with the same name already exists (its token
    // hash is unique), so skip recreation rather than failing on UNIQUE.
    if (existingNames.has(name)) { skipped.push({ kind: 'key', name, reason: 'already exists' }); continue }
    if (isEncryptedSecret(key.api_key)) { skipped.push({ kind: 'key', name, reason: 'api_key is enc: ciphertext from a v1 backup; re-export with Octopus v2 (plaintext) to migrate it' }); continue }
    const expireAt = Number(key.expire_at) || 0
    if (expireAt > 0 && expireAt * 1000 <= now) { skipped.push({ kind: 'key', name, reason: 'already expired' }); continue }
    const supported = splitModels(key.supported_models)
    const categories = splitModels(key.allowed_group_categories)
    let models
    if (supported.length) models = supported
    else if (categories.length) { models = categoryModels(backup, categories); if (!models.length) models = ['*'] }
    else models = ['*']
    const policy = { ip_whitelist: [], model_quotas: {}, allowed_groups: [], excluded_providers: [], model_groups: [] }
    const ips = splitModels(key.allowed_ips)
    if (ips.length) policy.ip_whitelist = ips
    if (key.per_model_quota_json) {
      try {
        const parsed = JSON.parse(key.per_model_quota_json)
        if (parsed && typeof parsed === 'object') {
          for (const model of Object.keys(parsed)) {
            const quota = parsed[model] || {}
            policy.model_quotas[model] = { rpm: Number(quota.rpm) || 0, tpm: Number(quota.tpm) || 0 }
          }
        }
      } catch (error) { skipped.push({ kind: 'key', name, reason: 'invalid per_model_quota_json' }) }
    }
    // Excluded channels reference Octopus channel ids; resolve them to Sepia
    // provider ids at execution time (providerMap holds ids then). Store the
    // raw channel ids here so buildPlan stays name-based.
    const excludedChannels = splitModels(key.excluded_channels).map((id) => Number(id)).filter((id) => Number.isFinite(id))
    const hasPolicy = policy.ip_whitelist.length || Object.keys(policy.model_quotas).length || excludedChannels.length
    if (hasPolicy) policies.set(name, { policy, excludedChannels })
    requests.push({
      path: '/api/v1/keys', method: 'POST', kind: 'key', name,
      body: {
        name, models,
        token_limit: Number(key.max_tokens) || 0,
        max_amount_micros: Math.round((Number(key.max_cost) || 0) * 1_000_000),
        rpm: Number(key.rate_limit_rpm) || 0,
        tpm: Number(key.rate_limit_tpm) || 0,
        expires_at: expireAt > 0 ? new Date(expireAt * 1000).toISOString() : null,
        secret: key.api_key ? String(key.api_key) : null,
      },
      enabled: key.enabled !== false,
    })
  }
  return { requests, skipped, policies }
}

// Backup `settings` rows → one POST /settings request with only the values
// that have a Sepia equivalent AND differ from the stored gateway settings
// (re-imports stay idempotent). Everything else is disclosed.
// - relay_max_total_attempts → max_attempts (total attempt cap; 0/absent
//   means Octopus's built-in 64, beyond Sepia's 0–16 range → disclosed).
// - relay_log_content_enabled → log_bodies (request/response body capture).
// - relay_log_keep_period (with keep enabled) → body_retention_days.
const SETTING_DEFAULTS_DISCLOSED = {
  relay_retry_count: '3', relay_route_retries: '2', ratelimit_cooldown: '300',
  circuit_breaker_threshold: '5', circuit_breaker_cooldown: '60',
  retry_empty_output: 'true', rate_limit_hold_enabled: 'false',
}
const GATEWAY_SETTING_DEFAULTS = { max_attempts: 3, log_bodies: false, body_retention_days: 0 }
function mapSettings(backup, existingSettings) {
  const skipped = []
  const stored = existingSettings || {}
  const rows = new Map((backup.settings || []).map((row) => [String(row.key), String(row.value == null ? '' : row.value)]))
  const body = {}
  const changes = []
  const put = (key, value, label) => {
    const current = stored[key] === undefined ? GATEWAY_SETTING_DEFAULTS[key] : stored[key]
    if (current === value) return
    body[key] = value
    changes.push(`${label}: ${JSON.stringify(current)} → ${JSON.stringify(value)}`)
  }
  if (rows.has('relay_max_total_attempts')) {
    const raw = Number(rows.get('relay_max_total_attempts'))
    if (Number.isInteger(raw) && raw >= 1 && raw <= 16) {
      put('max_attempts', raw, 'relay_max_total_attempts → max_attempts')
    } else if (raw > 16) {
      skipped.push({ kind: 'setting', name: 'relay_max_total_attempts', reason: `value ${raw} exceeds Sepia's max_attempts range (0–16); set it manually if needed` })
    }
    // 0/absent = Octopus built-in default 64: nothing to migrate.
  }
  if (rows.has('relay_log_content_enabled')) {
    const enabled = rows.get('relay_log_content_enabled') === 'true'
    put('log_bodies', enabled, 'relay_log_content_enabled → log_bodies')
  }
  if (rows.has('relay_log_keep_period') && rows.get('relay_log_keep_enabled') !== 'false') {
    const days = Number(rows.get('relay_log_keep_period'))
    if (Number.isInteger(days) && days >= 1 && days <= 3650) {
      put('body_retention_days', days, 'relay_log_keep_period → body_retention_days')
    } else if (days > 3650) {
      skipped.push({ kind: 'setting', name: 'relay_log_keep_period', reason: `value ${days} exceeds Sepia's body_retention_days range (0–3650)` })
    }
  }
  for (const [key, defaultValue] of Object.entries(SETTING_DEFAULTS_DISCLOSED)) {
    if (rows.has(key) && rows.get(key) !== defaultValue) skipped.push({ kind: 'setting', name: key, reason: 'no Sepia equivalent; not migrated' })
  }
  if (rows.has('key_selection_strategy') && rows.get('key_selection_strategy') !== 'priority') {
    skipped.push({ kind: 'setting', name: 'key_selection_strategy', reason: 'not migrated; Sepia selects keys in saved order rather than by cost/availability/speed' })
  }
  const requests = Object.keys(body).length
    ? [{ path: '/api/v1/settings', method: 'POST', kind: 'settings', name: 'gateway settings', body }]
    : []
  return { requests, skipped, changes }
}

// Full plan: ordered phases. Providers must exist before routes/prices; the UI
// resolves providerMap names to ids after the provider phase, then runs the
// route/price phases with id-based requests. Key policies follow key creation.
function buildPlan(backup, existing) {
  const providers = mapProviders(backup, existing.providers, existing.groups)
  const keys = mapKeys(backup, providers.providerMap, existing.keys)
  const settings = mapSettings(backup, existing.settings)
  return {
    providerMap: providers.providerMap,
    policies: keys.policies,
    skipped: [...providers.skipped, ...keys.skipped, ...settings.skipped],
    rewrite: providers.rewrite,
    settings: { changes: settings.changes },
    phases: [
      { id: 'providers', requests: providers.requests },
      { id: 'routes', requests: [], source: 'routes' },
      { id: 'prices', requests: [], source: 'prices' },
      { id: 'keys', requests: keys.requests },
      { id: 'settings', requests: settings.requests },
    ],
  }
}

// Build the id-based route/price phases and resolve key policies once provider
// ids are known. excluded_providers needs real Sepia provider ids (i64).
function resolvePhases(plan, backup, providerIds, existingRoutes) {
  const routes = mapRoutes(backup, providerIds, existingRoutes)
  const prices = mapPrices(backup, providerIds)
  const policies = new Map()
  plan.policies.forEach((entry, name) => {
    const policy = { ...entry.policy, excluded_providers: entry.excludedChannels.map((id) => providerIds.get(id)).filter((id) => id != null) }
    policies.set(name, policy)
  })
  return { routes, prices, policies }
}

  return {
    slugify, uniqueSlug, uniqueName, protocolFor, splitModels, priceMicros, strategyFor, regexToGlobs,
    isEncryptedSecret, keyScopes, normalizeEndpoint, isValidHeaderName,
    REWRITE_RESERVED_HEADERS, CODEX_HEADERS, rustRegexCompatible, mapCustomHeaders, mapParamDefaults,
    mapPromptRules, mapRewrite, canonicalRewrite, providerUpdateBody,
    mapProviders, mapRoutes, mapPrices, mapKeys, mapSettings, categoryModels, buildPlan, resolvePhases,
  }
})()
if (typeof window !== 'undefined') window.OctopusMapping = OctopusMapping