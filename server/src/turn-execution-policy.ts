import type { A2AScenarioId } from "./a2a-scenarios"

export type TurnExecutionPolicy = {
  allowedSkills?: string[]
  allowedTools?: string[]
  deniedTools?: string[]
  allowedToolCapabilities?: string[]
  deniedToolCapabilities?: string[]
  allowedMcpPrefixes?: string[]
  toolResultReadOnly?: boolean
  maxToolResultReadCalls?: number
  knowledgeReadOnly?: boolean
  maxKnowledgeReadCalls?: number
  requiredInitialToolCapability?: string
  requiredInitialToolInput?: Record<string, unknown>
  /** When the required first capability itself fails, keep later tools closed
   * and let the model report that blocker. PTU intentionally leaves this off
   * because its exact request-log lookup is the documented Trace-miss path. */
  stopAfterRequiredInitialToolFailure?: boolean
  stopDocumentationLookupAfterMiss?: boolean
  /** Block shell commands that enumerate or print credential-bearing process
   * environment. Routed turns may still reference one known env variable in a
   * command (for example an Authorization header), but may not discover or
   * echo the vault wholesale. */
  protectBashSecrets?: boolean
  /** Keep CI report artifacts inside the fresh loop workdir. In particular,
   * reject shared /tmp reuse, credential-vault discovery and ad-hoc modelctl
   * installation/configuration. */
  protectCiArtifacts?: boolean
  /** Restrict Bash to the read-only internal Batch status endpoint. This is
   * used after the routed batch-task-query skill has loaded its instructions. */
  protectBatchQuery?: boolean
  maxToolCalls?: number
  maxConsecutivePolicyDenials?: number
  effort?: "low" | "medium" | "high"
  /** Machine-readable routing identity. Security and evidence decisions must
   * use this field instead of parsing the observability label. */
  scenarioId?: A2AScenarioId
  label?: string
}

export const A2A_POLICY_NO_PROGRESS_CODE = "A2A_POLICY_NO_PROGRESS"

type ExecutionPolicyScope = {
  loopId?: string
  toolResultReadCallNumber?: number
  knowledgeReadCallNumber?: number
  documentationLookupMisses?: number
  acceptedToolCapabilities?: readonly string[]
  /** Required initial capability whose current-turn invocation failed before
   * any successful invocation of that capability was accepted. */
  failedRequiredInitialToolCapability?: string
}

const TOOL_RESULT_READERS = new Set(["Bash", "Read", "Grep", "Glob"])
const DOCUMENTATION_TOOLS = new Set(["WebSearch", "WebFetch"])
const DOCUMENTATION_MISS_RE = /(?:\b404\b|not found|notfound|cannot find|unable to find|does not contain|do not contain|no (?:technical )?documentation|no (?:api-level )?parameter|parameters? (?:are|is) not (?:listed|present|available|found)|index\/landing page|navigation\/index page)/i
const OFFICIAL_DOCUMENT_LINK_RE = /(?:https?:\/\/)?(?:help\.aliyun\.com|www\.alibabacloud\.com\/help)\//i
const REMEDIATION_KNOWLEDGE_TRIGGER_RE = /(?:access\s*denied|accessdenied|authentication failed|permission denied|signature|签名|鉴权|权限|请求头|header|region-scoped|地域|x-[a-z0-9]+(?:-[a-z0-9]+)+)/i
const SAFE_JQ_OPTIONS = new Set([
  "-c",
  "-e",
  "-M",
  "-r",
  "-S",
  "-s",
  "--compact-output",
  "--exit-status",
  "--monochrome-output",
  "--raw-output",
  "--slurp",
  "--sort-keys",
])

const SECRET_ENV_NAME_RE = /(?:^|_)(?:API_?KEY|ACCESS_?KEY|AUTH|CREDENTIAL|KEY|PASSWORD|SECRET|TOKEN)(?:_|$)/i
const CREDENTIAL_VAULT_PATH_RE = /(?:\/home\/admin\/\.loopat\b|\/loopat\/context\/personal\/\.loopat\/vaults?\b|\/\.loopat\/(?:personal\/[^/]+\/)?vaults?\b)/i
const CI_TRACE_RUNNER_PATH = "/usr/local/bin/loopat-ci-trace-plan"
const CI_TRACE_RUNNER_COMMAND_RE = /^\/usr\/local\/bin\/loopat-ci-trace-plan\s+--summary\s+\.loopat-ci\/parser_output\.json\s+--workspace\s+[A-Za-z0-9][A-Za-z0-9_-]{3,127}\s+--output-dir\s+\.loopat-ci(?:\s+2>&1\s*\|\s*(?:tee\s+\.loopat-ci\/trace_runner\.log\s*\|\s*)?tail\s+-[1-9]\d{0,2})?\s*$/

/** Detect shell shapes whose purpose is credential discovery/exposure rather
 * than using one already-known credential for a read-only command. This is a
 * focused guard, not a shell parser: the normal execution allowlist remains
 * the outer boundary. */
function bashSecretExposureDenial(input: unknown): string | null {
  const command = inputStringField(input, "command")
  if (!command) return null
  if (/(?:^|[;&|()\s])(?:env|printenv)(?=$|[;&|()\s])/i.test(command)) {
    return "Bash may not enumerate the process environment in this routed turn. Use the documented credential variable directly without printing it."
  }
  if (/(?:^\s*|[;&|]\s*)(?:set|export\s+-p|declare\s+-[A-Za-z]*[px]|compgen\s+(?:-[A-Za-z]*[ev]|--variables))(?=$|[;&|\s])/im.test(command)) {
    return "Bash may not enumerate shell variables or exported credentials in this routed turn."
  }
  if (
    /\/proc\/(?:self|\d+)\/environ\b/i.test(command)
    || /\b(?:os\.(?:environ|getenv)|process\.env|Bun\.env|Deno\.env|ENVIRON|getenv\s*\()/i.test(command)
    || /(?:^|\W)%ENV(?:\W|$)/.test(command)
  ) {
    return "Bash may not inspect process environment storage in this routed turn."
  }
  if (/\b(?:echo|printf)\b[^\n]*(?:\$\{?)([A-Za-z_][A-Za-z0-9_]*)/i.test(command)) {
    const names = [...command.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1])
    if (names.some((name) => SECRET_ENV_NAME_RE.test(name))) {
      return "Bash may not print credential environment variables in this routed turn."
    }
  }
  if (/\bcurl\b[^\n]*(?:^|\s)(?:-v|--verbose|--trace(?:-ascii)?)(?:\s|=|$)/i.test(command)) {
    return "Verbose curl tracing is disabled because it can expose Authorization headers."
  }
  if (
    CREDENTIAL_VAULT_PATH_RE.test(command)
    || /\bspectrum_(?:online|dev)_key\b/i.test(command)
  ) {
    return "Bash may not search or read credential vault paths. The selected vault must explicitly provide the documented credential to the configured diagnostic tool."
  }
  return null
}

function ciArtifactAccessDenial(toolName: string, input: unknown): string | null {
  const value = toolName === "Bash"
    ? inputStringField(input, "command")
    : inputStringField(input, toolName === "Read" ? "file_path" : "path")
  if (!value) return null
  if (/(?:^|[\s'"=])\/+tmp(?:\/|\b)/i.test(value)) {
    return "CI report diagnosis may not read or write shared /tmp. Use the current loop's .loopat-ci/ directory for every report, parser and trace artifact."
  }
  if (CREDENTIAL_VAULT_PATH_RE.test(value)) {
    return "CI report diagnosis may not inspect credential vault paths. The selected vault must explicitly provide modelctl's credential."
  }
  if (toolName === "Bash" && /(?:\.modelctl\/config\.json|modelctl\/release\/install\.sh|MODELCTL_INSTALL_DIR|MODELCTL_CHANNEL)/i.test(value)) {
    return "CI report diagnosis may not install or reconfigure modelctl. The active profile/toolchain must provide it explicitly; otherwise stop with a capability blocker."
  }
  if (
    toolName === "Bash"
    && value.includes(CI_TRACE_RUNNER_PATH)
    && !CI_TRACE_RUNNER_COMMAND_RE.test(value)
  ) {
    return "Run loopat-ci-trace-plan as the only command in this Bash call. Do not append echo, ls or another shell command; retry the exact runner command so its coverage markers remain verifiable."
  }
  if (
    toolName === "Bash"
    && /\bmodelctl\s+(?:trace|ci\s+view|runtime\s+view)\b/i.test(value)
    && !/(?:^|\s)(?:--workspace|-w)(?:\s+|=)[^\s;&|]+/i.test(value)
  ) {
    return "CI report diagnosis must pass the report's exact workspace explicitly on every modelctl data query; global workspace aliases are not trusted."
  }
  return null
}

// Keep this matcher in sync with the batch-task-query skill. curl defaults to
// GET, so both the explicit and the redundant `--request GET` spellings are
// safe. `gmtCreate` is an allowed internal field used only for age checks and
// must remain inside the jq projection; no unprojected response is permitted.
const BATCH_QUERY_COMMAND_RE = /^curl --fail --silent --show-error --max-time 15 --location(?: --request GET)? "https:\/\/dashscope-admin\.aliyun-inc\.com\/api\/robot\/batches\/(?:batch_[A-Za-z0-9][A-Za-z0-9._-]*|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\?env=PROD" \| jq -c '\{success, data: \(\.data \| \{status, requestCounts, errors, batchTaskId(?:, gmtCreate)?\}\)\}'$/
const BATCH_USER_SUMMARY_COMMAND_RE = /^curl --fail --silent --show-error --max-time 15 --location --request GET "https:\/\/dashscope-admin\.aliyun-inc\.com\/api\/robot\/users\/\d{6,20}\/batch-statistics\?env=PROD&startTime=\d{13}" \| jq -c '\{success, data: \[\(\.data \/\/ \[\]\)\[\] \| \{model: \(\.model \| sub\("\^pre-"; ""\) \| split\("@"\)\[0\]\), status, batchCount, total, running, pending, completed, failed, canceled\}\]\}'$/

function batchQueryBashDenial(toolName: string, input: unknown): string | null {
  if (toolName !== "Bash") return null
  const command = inputStringField(input, "command")
  return BATCH_QUERY_COMMAND_RE.test(command) || BATCH_USER_SUMMARY_COMMAND_RE.test(command)
    ? null
    : "Batch routing only permits the exact read-only curl command produced by batch-task-query for a validated batch ID or UID summary, including the required safe projection."
}

export function toolCapability(toolName: string): string {
  if (!toolName.startsWith("mcp__")) return toolName
  return toolName.split("__").at(-1) ?? toolName
}

export function isToolResultReader(toolName: string): boolean {
  return TOOL_RESULT_READERS.has(toolName)
}

function knowledgeReadPath(toolName: string, input: unknown): string {
  if (toolName === "Read") return inputStringField(input, "file_path")
  if (toolName === "Grep" || toolName === "Glob") return inputStringField(input, "path")
  return ""
}

export function isKnowledgeReader(toolName: string, input: unknown): boolean {
  if (!["Read", "Grep", "Glob"].includes(toolName)) return false
  const path = knowledgeReadPath(toolName, input)
  return path === "/loopat/context/knowledge" || path.startsWith("/loopat/context/knowledge/")
}

function isKnowledgeAccessAttempt(toolName: string, input: unknown): boolean {
  if (isKnowledgeReader(toolName, input)) return true
  return toolName === "Bash"
    && inputStringField(input, "command").includes("/loopat/context/knowledge")
}

export function isDocumentationLookupMiss(toolName: string, result: unknown): boolean {
  const text = typeof result === "string" ? result : JSON.stringify(result ?? "")
  if (toolName === "WebSearch") {
    // The configured search tool occasionally returns only a narration of a
    // planned search. Without an official result URL there is nothing valid
    // for WebFetch to open, so repeating query variants cannot add evidence.
    return !OFFICIAL_DOCUMENT_LINK_RE.test(text)
  }
  if (toolName !== "WebFetch") return false
  return DOCUMENTATION_MISS_RE.test(text)
}

export function requiresRemediationKnowledgeLookup(toolName: string, result: unknown): boolean {
  if (toolCapability(toolName) !== "trace_request" && toolCapability(toolName) !== "trace_query") return false
  const text = typeof result === "string" ? result : JSON.stringify(result ?? "")
  return REMEDIATION_KNOWLEDGE_TRIGGER_RE.test(text)
}

function inputStringField(input: unknown, field: string): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return ""
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "string" ? value : ""
}

function isCurrentLoopToolResultPath(value: string, loopId: string, allowDirectory = false): boolean {
  if (!value || value.includes("\0") || value.split("/").includes("..")) return false
  const currentLoopPrefix = `/current-loop/${loopId}/tool-results`
  if (value === currentLoopPrefix || value.startsWith(`${currentLoopPrefix}/`)) {
    const remainder = value.slice(currentLoopPrefix.length)
    return allowDirectory
      ? remainder === "" || (remainder.startsWith("/") && remainder.length > 1)
      : remainder.startsWith("/") && remainder.length > 1
  }
  if (!/^\/loopat\/loop\/[A-Za-z0-9._/-]+$/.test(value)) return false
  const prefix = `/loopat/loop/${loopId}/.claude/projects/`
  if (!value.startsWith(prefix)) return false
  const relative = value.slice(prefix.length)
  const marker = "/tool-results"
  const markerIndex = relative.indexOf(marker)
  if (markerIndex <= 0) return false
  const remainder = relative.slice(markerIndex + marker.length)
  return allowDirectory ? remainder === "" || (remainder.startsWith("/") && remainder.length > 1) : remainder.startsWith("/") && remainder.length > 1
}

function shellWords(command: string): string[] | null {
  const words: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null
  let escaping = false
  const push = () => {
    if (!current) return
    words.push(current)
    current = ""
  }

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (escaping) {
      current += char
      escaping = false
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      else current += char
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      else if (char === "\\" && i + 1 < command.length) escaping = true
      else if (char === "$" || char === "`") return null
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "\\") {
      escaping = true
      continue
    }
    if (/\s/.test(char)) {
      if (char === "\n" || char === "\r") return null
      push()
      continue
    }
    if (";&|<>`".includes(char)) return null
    if (char === "$") return null
    current += char
  }
  if (quote || escaping) return null
  push()
  return words
}

function splitSingleShellPipe(command: string): [string, string] | null {
  let quote: "'" | '"' | null = null
  let escaping = false
  let pipeIndex = -1

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (escaping) {
      escaping = false
      continue
    }
    if (quote === "'") {
      if (char === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = null
      else if (char === "\\") escaping = true
      else if (char === "$" || char === "`") return null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "\\") {
      escaping = true
      continue
    }
    if (char === "|" && pipeIndex === -1) {
      pipeIndex = index
      continue
    }
    if (char === "|" || ";&<>`$".includes(char) || char === "\n" || char === "\r") return null
  }
  if (quote || escaping || pipeIndex <= 0 || pipeIndex >= command.length - 1) return null
  return [command.slice(0, pipeIndex).trim(), command.slice(pipeIndex + 1).trim()]
}

function safeJqFilter(filter: string): boolean {
  return filter.length > 0
    && !/(^|[^A-Za-z0-9_])(env|\$ENV)([^A-Za-z0-9_]|$)/.test(filter)
}

function safeToolResultJq(input: unknown, loopId: string): boolean {
  const command = inputStringField(input, "command")
  if (input && typeof input === "object" && !Array.isArray(input) && (input as Record<string, unknown>).run_in_background === true) {
    return false
  }

  const pipe = splitSingleShellPipe(command)
  if (pipe) {
    const sourceWords = shellWords(pipe[0])
    const jqWords = shellWords(pipe[1])
    if (!sourceWords || sourceWords.length !== 2 || sourceWords[0] !== "cat") return false
    if (!jqWords || jqWords.length < 2 || jqWords[0] !== "jq") return false
    let jqIndex = 1
    while (jqIndex < jqWords.length && SAFE_JQ_OPTIONS.has(jqWords[jqIndex])) jqIndex += 1
    return jqWords.length - jqIndex === 1
      && safeJqFilter(jqWords[jqIndex])
      && isCurrentLoopToolResultPath(sourceWords[1], loopId)
  }

  const words = shellWords(command)
  if (!words || words.length < 3 || words[0] !== "jq") return false
  let index = 1
  while (index < words.length && SAFE_JQ_OPTIONS.has(words[index])) index += 1
  if (words.length - index !== 2) return false
  const filter = words[index]
  const path = words[index + 1]
  return safeJqFilter(filter)
    && isCurrentLoopToolResultPath(path, loopId)
}

function toolResultReadDenial(toolName: string, input: unknown, loopId?: string): string | null {
  if (!loopId) return `${toolName} cannot read tool results because the current loop scope is unavailable.`
  if (toolName === "Bash") {
    return safeToolResultJq(input, loopId)
      ? null
      : "Use exactly `jq 'FILTER' CURRENT_LOOP_TOOL_RESULT_FILE` or `cat CURRENT_LOOP_TOOL_RESULT_FILE | jq 'FILTER'`. Other shell operators, redirects, Python and background commands are not allowed."
  }

  const path = inputStringField(input, toolName === "Read" ? "file_path" : "path")
  if (!isCurrentLoopToolResultPath(path, loopId, toolName === "Glob")) {
    return `${toolName} may only inspect tool-result files from the current loop.`
  }
  if (toolName === "Glob") {
    const pattern = inputStringField(input, "pattern")
    if (!pattern || pattern.includes("..") || pattern.startsWith("/")) {
      return "Glob patterns for tool results must be relative and cannot traverse parent directories."
    }
  }
  return null
}

function knowledgeReadDenial(toolName: string, input: unknown): string | null {
  if (!["Read", "Grep", "Glob"].includes(toolName)) {
    return `${toolName} cannot access the knowledge repository. Use Read, Grep or Glob.`
  }
  const path = knowledgeReadPath(toolName, input)
  if (!path || path.includes("\0") || path.split("/").includes("..")) {
    return `${toolName} must use a non-traversing path under /loopat/context/knowledge.`
  }
  const root = "/loopat/context/knowledge"
  if (path !== root && !path.startsWith(`${root}/`)) {
    return `${toolName} may only inspect the mounted knowledge repository.`
  }
  if (toolName === "Read" && path === root) {
    return "Read requires a file inside /loopat/context/knowledge."
  }
  if (toolName === "Grep" && !inputStringField(input, "pattern").trim()) {
    return "Grep requires a non-empty knowledge search pattern."
  }
  if (toolName === "Glob") {
    const pattern = inputStringField(input, "pattern")
    if (!pattern || pattern.includes("..") || pattern.startsWith("/")) {
      return "Knowledge Glob patterns must be relative and cannot traverse parent directories."
    }
  }
  return null
}

/**
 * Returns a denial message when an A2A turn-level execution policy blocks a
 * tool call. `deniedTools` blocks exact tool names, `allowedTools` optionally
 * restricts exact tool names, `allowedSkills` whitelists Skill tool ids,
 * `allowedMcpPrefixes` scopes MCP tool names by prefix, and `maxToolCalls`
 * enforces a hard per-turn budget. `toolResultReadOnly` further constrains
 * built-in readers to the current loop's SDK tool-result directory, while
 * `maxToolResultReadCalls` limits repeated inspection of those results.
 */
export function executionPolicyDenial(
  policy: TurnExecutionPolicy | undefined,
  toolName: string,
  input: unknown,
  toolCallNumber: number,
  scope: ExecutionPolicyScope = {},
): string | null {
  if (!policy) return null
  if (policy.maxToolCalls !== undefined && policy.maxToolCalls <= 0) {
    return `Invalid maxToolCalls value (${policy.maxToolCalls}). Stop using tools and answer from collected evidence.`
  }
  // PreToolUse increments before calling this helper, so maxToolCalls=N allows
  // calls 1..N and rejects the N+1th call.
  if (typeof policy.maxToolCalls === "number" && toolCallNumber > policy.maxToolCalls) {
    return `Turn tool budget exceeded (${policy.maxToolCalls}). Stop exploring and answer from collected evidence.`
  }
  const capability = toolCapability(toolName)
  if (
    policy.stopAfterRequiredInitialToolFailure
    && scope.failedRequiredInitialToolCapability === policy.requiredInitialToolCapability
  ) {
    return `${policy.requiredInitialToolCapability} failed, so this fail-closed route cannot call another tool. Report the exact capability blocker and stop.`
  }
  if (
    policy.requiredInitialToolCapability
    && !scope.acceptedToolCapabilities?.includes(policy.requiredInitialToolCapability)
  ) {
    if (capability !== policy.requiredInitialToolCapability) {
      return `Call ${policy.requiredInitialToolCapability} before any other tool. Do not invent or inspect a tool-result path before that call returns.`
    }
    for (const [key, expected] of Object.entries(policy.requiredInitialToolInput ?? {})) {
      const actual = input && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)[key]
        : undefined
      if (actual !== expected) {
        return `${policy.requiredInitialToolCapability} requires ${key}=${JSON.stringify(expected)} on its initial call. Retry it once with the required input.`
      }
    }
  }
  if (
    policy.stopDocumentationLookupAfterMiss
    && DOCUMENTATION_TOOLS.has(toolName)
    && (scope.documentationLookupMisses ?? 0) > 0
  ) {
    return "An official documentation lookup already returned a 404, index page, or no matching parameter. Stop guessing alternate URLs and answer with the evidence gap."
  }
  if (policy.deniedTools?.includes(toolName)) {
    return `${toolName} is not allowed by the current A2A execution policy. Use the routed tool and existing evidence.`
  }
  if (policy.deniedToolCapabilities?.includes(capability)) {
    return `${capability} is not allowed by the current A2A execution policy. Use a customer-safe diagnostic capability or answer from collected evidence.`
  }
  if (policy.protectBashSecrets && toolName === "Bash") {
    const denial = bashSecretExposureDenial(input)
    if (denial) return denial
  }
  if (policy.protectCiArtifacts && ["Bash", "Read", "Grep", "Glob"].includes(toolName)) {
    const denial = ciArtifactAccessDenial(toolName, input)
    if (denial) return denial
  }
  if (policy.protectBatchQuery) {
    const denial = batchQueryBashDenial(toolName, input)
    if (denial) return denial
  }
  if (policy.knowledgeReadOnly && isKnowledgeAccessAttempt(toolName, input)) {
    if (policy.maxKnowledgeReadCalls !== undefined && policy.maxKnowledgeReadCalls <= 0) {
      return `Invalid maxKnowledgeReadCalls value (${policy.maxKnowledgeReadCalls}). Stop reading knowledge and answer from collected evidence.`
    }
    if (
      typeof policy.maxKnowledgeReadCalls === "number"
      && typeof scope.knowledgeReadCallNumber === "number"
      && scope.knowledgeReadCallNumber > policy.maxKnowledgeReadCalls
    ) {
      return `Knowledge read budget exceeded (${policy.maxKnowledgeReadCalls}). Stop searching and answer from collected evidence.`
    }
    const denial = knowledgeReadDenial(toolName, input)
    if (denial) return denial
  } else if (policy.toolResultReadOnly && isToolResultReader(toolName)) {
    if (policy.maxToolResultReadCalls !== undefined && policy.maxToolResultReadCalls <= 0) {
      return `Invalid maxToolResultReadCalls value (${policy.maxToolResultReadCalls}). Stop reading tool results and answer from collected evidence.`
    }
    if (
      typeof policy.maxToolResultReadCalls === "number"
      && typeof scope.toolResultReadCallNumber === "number"
      && scope.toolResultReadCallNumber > policy.maxToolResultReadCalls
    ) {
      return `Tool-result read budget exceeded (${policy.maxToolResultReadCalls}). Stop inspecting the trace result and answer from collected evidence.`
    }
    const denial = toolResultReadDenial(toolName, input, scope.loopId)
    if (denial) return denial
  }
  const hasExactToolAllowlist = (policy.allowedTools?.length ?? 0) > 0
  const hasCapabilityAllowlist = (policy.allowedToolCapabilities?.length ?? 0) > 0
  if (toolName === "Skill" && policy.allowedSkills?.length) {
    const skill = inputStringField(input, "skill")
    if (!policy.allowedSkills.includes(skill)) {
      return `Skill ${skill || "(unknown)"} is not allowed for this routed turn. Allowed: ${policy.allowedSkills.join(", ")}.`
    }
    return null
  }
  if (toolName === "Skill") {
    return "Skill is not allowed by the current A2A execution policy. Use the routed tool and existing evidence."
  }
  if (policy.allowedTools?.includes(toolName)) return null
  if (toolName.startsWith("mcp__") && policy.allowedToolCapabilities?.includes(capability)) return null
  if (toolName.startsWith("mcp__")) {
    if (hasExactToolAllowlist || hasCapabilityAllowlist) {
      return `${toolName} is outside the diagnostic capability allowlist for this routed turn.`
    }
    if (policy.allowedMcpPrefixes?.length && !policy.allowedMcpPrefixes.some((prefix) => toolName.startsWith(prefix))) {
      return `${toolName} is outside the MCP scope for this routed turn.`
    }
    return null
  }
  if (hasExactToolAllowlist || hasCapabilityAllowlist) {
    return `${toolName} is outside the diagnostic capability allowlist for this routed turn.`
  }
  if (policy.allowedMcpPrefixes?.length && !toolName.startsWith("mcp__")) {
    return `${toolName} is outside the MCP scope for this routed turn. Use the routed MCP tool or answer from collected evidence.`
  }
  return null
}

export function shouldBreakAfterPolicyDenial(
  policy: TurnExecutionPolicy | undefined,
  consecutiveDenials: number,
): boolean {
  const limit = policy?.maxConsecutivePolicyDenials
  return typeof limit === "number" && limit > 0 && consecutiveDenials >= limit
}
