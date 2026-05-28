/**
 * Git provider abstraction for managed personal repos.
 *
 * Two implementations: antcode (GitLab-style) and github. Both speak only the
 * subset we need: create a private repo under a known group/org, attach a
 * deploy key with push permission, and the inverses for cleanup.
 *
 * Tokens come from WorkspaceConfig.gitProvider.token (admin-configured).
 * All calls use fetch with no third-party SDK — keeps deps minimal and avoids
 * SDK version drift across the two platforms.
 *
 * Naming: `repoName` everywhere is the bare repo name (no group prefix).
 * Implementations splice in the configured groupPath. The factory in
 * getGitProvider picks the right impl from cfg.kind.
 */
import type { GitProviderConfig } from "./config"

export type CreateRepoResult = {
  /** SSH clone URL (always returned — that's what we mount via deploy key). */
  sshUrl: string
  /** HTTPS clone URL, for display purposes. */
  httpsUrl: string
}

export type TestResult = { ok: true } | { ok: false; error: string }

export type ValidateTokenResult =
  | { ok: true; userId: string; username: string; email?: string; name?: string }
  | { ok: false; error: string }

export interface GitProvider {
  /** Look up an existing repo `<groupPath>/<repoName>`. Returns its URLs if
   *  found, null if it doesn't exist (404). Used by the provisioning worker to
   *  recover from a prior createRepo that succeeded but whose follow-up steps
   *  failed — avoids the "duplicate name" hard-fail on retry. */
  getRepo(repoName: string): Promise<CreateRepoResult | null>
  /** Create a private repo `<groupPath>/<repoName>` and, on platforms that
   *  enforce committer-email checks (antcode/GitLab), disable them so the
   *  deploy-key push isn't rejected. Fails if the name already exists. */
  createRepo(repoName: string): Promise<CreateRepoResult>
  /** Attach a deploy key with push permission. Returns a provider-specific
   *  key id used to revoke later. */
  addDeployKey(repoName: string, title: string, publicKey: string): Promise<{ id: string }>
  /** Revoke a previously-attached deploy key. Idempotent: 404 is treated as
   *  success so retries are safe. */
  deleteDeployKey(repoName: string, keyId: string): Promise<void>
  /** Delete the repo. Used only for compensation (e.g. addDeployKey failed
   *  right after createRepo). NOT called when a user is deleted — user repos
   *  are preserved for data safety. */
  deleteRepo(repoName: string): Promise<void>
  /** Token + group reachability probe for the admin UI's Test button. */
  testConnection(): Promise<TestResult>
}

/** Antcode-only addendum: project-level deploy keys on antcode are read-only
 *  (the `keys_type` enum on /api/v3/projects/:id/keys is fixed at DEPLOY_KEY,
 *  no can_push field). For push access we instead (a) verify the user's PAT
 *  identifies them, (b) register the SSH key as a PERSONAL_KEY on their own
 *  account using their PAT, (c) add them as a project Maintainer using the
 *  service token. This interface is implemented only by AntcodeProvider. */
export interface AntcodeUserKeyProvider extends GitProvider {
  validateUserToken(userToken: string): Promise<ValidateTokenResult>
  listUserKeys(userToken: string): Promise<{ id: string; title: string }[]>
  addUserKey(userToken: string, title: string, publicKey: string): Promise<{ id: string }>
  addProjectMember(repoName: string, antcodeUserId: string, accessLevel: number): Promise<void>
}

export function getGitProvider(cfg: GitProviderConfig): GitProvider {
  if (cfg.kind === "antcode") return new AntcodeProvider(cfg)
  if (cfg.kind === "github") return new GithubProvider(cfg)
  throw new Error(`unknown git provider kind: ${(cfg as any).kind}`)
}

// ── shared fetch helper ─────────────────────────────────────────────────────

async function fetchJson(
  url: string,
  init: RequestInit & { allow404?: boolean } = {},
): Promise<{ status: number; body: any }> {
  const { allow404, ...rest } = init
  // redirect:"manual" so a 302→login (e.g. antcode's response to an invalid
  // token or wrong API version) surfaces as an error instead of being silently
  // followed to a 200 HTML homepage, which would otherwise look like success.
  const res = await fetch(url, { ...rest, redirect: "manual" })
  if (res.status === 404 && allow404) return { status: 404, body: null }
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location") ?? ""
    throw new Error(`${res.status} ${url}: unexpected redirect to ${loc} (token invalid or wrong API path?)`)
  }
  const text = await res.text()
  let body: any = null
  if (text) {
    try { body = JSON.parse(text) } catch { body = text }
  }
  if (!res.ok) {
    const msg = typeof body === "string"
      ? body
      : (body?.message || body?.error || JSON.stringify(body))
    throw new Error(`${res.status} ${url}: ${msg}`)
  }
  return { status: res.status, body }
}

// ── Antcode (GitLab-flavored, mostly v3) ───────────────────────────────────
//
// antcode is GitLab-derived but the public REST surface we need lives under
// /api/v3 — `/api/v4/user` returns a 302 redirect to login instead of the
// expected user JSON. Project key management also diverges: keys go under
// `/keys` (not `/deploy_keys`) and "delete" is a POST to `/keys/{id}/disable`.
//
// apiBase is the API root without version suffix, e.g. "https://code.alibaba-inc.com/api".
// The provider appends /v3 internally.

class AntcodeProvider implements AntcodeUserKeyProvider {
  constructor(private cfg: GitProviderConfig) {}

  private headers(): Record<string, string> {
    return this.headersWith(this.cfg.token)
  }

  private headersWith(token: string): Record<string, string> {
    return {
      "PRIVATE-TOKEN": token,
      "Content-Type": "application/json",
      "Accept": "application/json",
    }
  }

  private api(): string {
    return `${this.cfg.apiBase.replace(/\/+$/, "")}/v3`
  }

  /** GitLab accepts URL-encoded `namespace/path` as a project identifier in
   *  place of numeric id — antcode v3 honors the same. */
  private projectRef(repoName: string): string {
    return encodeURIComponent(`${this.cfg.groupPath}/${repoName}`)
  }

  async getRepo(repoName: string): Promise<CreateRepoResult | null> {
    const { status, body } = await fetchJson(
      `${this.api()}/projects/${this.projectRef(repoName)}`,
      { method: "GET", headers: this.headers(), allow404: true },
    )
    if (status === 404 || !body) return null
    return { sshUrl: body.ssh_url_to_repo, httpsUrl: body.http_url_to_repo }
  }

  async createRepo(repoName: string): Promise<CreateRepoResult> {
    // antcode v3 project create still wants namespace_id (numeric), not the
    // namespace path. One group lookup per provision.
    const groupRef = encodeURIComponent(this.cfg.groupPath)
    const { body: group } = await fetchJson(`${this.api()}/groups/${groupRef}`, {
      method: "GET",
      headers: this.headers(),
    })
    if (!group?.id) throw new Error(`group "${this.cfg.groupPath}" not found or inaccessible`)

    const { body: project } = await fetchJson(`${this.api()}/projects`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        name: repoName,
        path: repoName,
        namespace_id: group.id,
        visibility: "private",
        initialize_with_readme: false,
      }),
    })

    // antcode default: committer email must belong to a platform user
    // (`checkemail: true` at project level), which rejects sandbox-driven
    // pushes whose committer email isn't a registered antcode account. v3 has
    // no /push_rule endpoint (returns 405); the equivalent control is
    // POST /settings {checkemail: false}. Roll the repo back on failure so we
    // never leave a half-configured project that would reject every push.
    try {
      await fetchJson(`${this.api()}/projects/${project.id}/settings`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ checkemail: false }),
      })
    } catch (e: any) {
      await this.deleteRepo(repoName).catch(() => {})
      throw new Error(`failed to relax committer-email check: ${e?.message ?? e}`)
    }

    return {
      sshUrl: project.ssh_url_to_repo,
      httpsUrl: project.http_url_to_repo,
    }
  }

  async addDeployKey(repoName: string, title: string, publicKey: string): Promise<{ id: string }> {
    const { body } = await fetchJson(
      `${this.api()}/projects/${this.projectRef(repoName)}/keys`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ title, key: publicKey, can_push: true }),
      },
    )
    return { id: String(body.id) }
  }

  async deleteDeployKey(repoName: string, keyId: string): Promise<void> {
    // antcode v3 has no DELETE for project keys; "disable" is the inverse of
    // "enable" and revokes push access. Idempotent: 404 = already gone.
    await fetchJson(
      `${this.api()}/projects/${this.projectRef(repoName)}/keys/${keyId}/disable`,
      { method: "POST", headers: this.headers(), allow404: true },
    )
  }

  async deleteRepo(repoName: string): Promise<void> {
    await fetchJson(
      `${this.api()}/projects/${this.projectRef(repoName)}`,
      { method: "DELETE", headers: this.headers(), allow404: true },
    )
  }

  /** Validate a user-supplied PAT by hitting /api/v3/user with it. Returns the
   *  authenticated antcode user's numeric id + username on success — the id
   *  is needed later as the `user_id` field on the addProjectMember call. */
  async validateUserToken(userToken: string): Promise<ValidateTokenResult> {
    try {
      const { body } = await fetchJson(`${this.api()}/user`, {
        method: "GET",
        headers: this.headersWith(userToken),
      })
      if (!body || body.id === undefined) return { ok: false, error: "Aone Code /user returned no id" }
      const username = String(body.username ?? body.name ?? "")
      // /api/v3/user returns email + name; both are optional — antcode users
      // can have a blank profile name and (rarely) no email. Return undefined
      // rather than empty strings so callers can fall back cleanly.
      const email = typeof body.email === "string" && body.email.trim() ? body.email.trim() : undefined
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : undefined
      return { ok: true, userId: String(body.id), username, email, name }
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) }
    }
  }

  async listUserKeys(userToken: string): Promise<{ id: string; title: string }[]> {
    const { body } = await fetchJson(`${this.api()}/user/keys`, {
      method: "GET",
      headers: this.headersWith(userToken),
    })
    if (!Array.isArray(body)) return []
    return body.map((k: any) => ({ id: String(k.id), title: String(k.title ?? "") }))
  }

  /** Register the SSH key as PERSONAL_KEY on the authenticated user's account
   *  (using THEIR PAT — not the service token). Idempotent: if a key with the
   *  same title already exists, returns its id without creating a duplicate.
   *
   *  Endpoint quirk: /api/v3/user/keys rejects `keys_type: PERSONAL_KEY` with
   *  "Key type PERSONAL_KEY is not in enum" despite the OpenAPI listing it.
   *  The /api/v3/keys variant (PAT in `private_token` query param) accepts
   *  it. We pass the PAT via query — keep the header too so server-side
   *  auth-middleware diffs between endpoints don't break us — and redact the
   *  query before any error message escapes. */
  async addUserKey(userToken: string, title: string, publicKey: string): Promise<{ id: string }> {
    const existing = await this.listUserKeys(userToken)
    const match = existing.find((k) => k.title === title)
    if (match) return { id: match.id }

    const url = `${this.api()}/keys?private_token=${encodeURIComponent(userToken)}`
    try {
      const { body } = await fetchJson(url, {
        method: "POST",
        headers: this.headersWith(userToken),
        body: JSON.stringify({ title, key: publicKey }),
      })
      return { id: String(body.id) }
    } catch (e: any) {
      const msg = String(e?.message ?? e).replace(/private_token=[^&\s]+/g, "private_token=***")
      throw new Error(msg)
    }
  }

  /** Add an antcode user as a project member at the given access level using
   *  the service token. Access level 40 = Maintainer (push + protect branches).
   *  Required because the repo is created under a group the user isn't in by
   *  default — without membership, even a valid PERSONAL_KEY can't push. */
  async addProjectMember(repoName: string, antcodeUserId: string, accessLevel: number): Promise<void> {
    try {
      await fetchJson(
        `${this.api()}/projects/${this.projectRef(repoName)}/members`,
        {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ user_id: Number(antcodeUserId), access_level: accessLevel }),
        },
      )
    } catch (e: any) {
      const msg = String(e?.message ?? e).toLowerCase()
      if (msg.includes("already") || msg.includes("409") || msg.includes("exist")) return
      throw e
    }
  }

  async testConnection(): Promise<TestResult> {
    try {
      // Two probes: token authenticates, AND configured group is visible to it.
      await fetchJson(`${this.api()}/user`, { headers: this.headers() })
      const groupRef = encodeURIComponent(this.cfg.groupPath)
      await fetchJson(`${this.api()}/groups/${groupRef}`, { headers: this.headers() })
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) }
    }
  }
}

// ── GitHub ─────────────────────────────────────────────────────────────────

class GithubProvider implements GitProvider {
  constructor(private cfg: GitProviderConfig) {}

  private headers(): Record<string, string> {
    return {
      "Authorization": `Bearer ${this.cfg.token}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    }
  }

  private repoPath(repoName: string): string {
    return `${this.cfg.groupPath}/${repoName}`
  }

  async getRepo(repoName: string): Promise<CreateRepoResult | null> {
    const { status, body } = await fetchJson(
      `${this.cfg.apiBase}/repos/${this.repoPath(repoName)}`,
      { method: "GET", headers: this.headers(), allow404: true },
    )
    if (status === 404 || !body) return null
    return { sshUrl: body.ssh_url, httpsUrl: body.clone_url }
  }

  async createRepo(repoName: string): Promise<CreateRepoResult> {
    const { body } = await fetchJson(`${this.cfg.apiBase}/orgs/${this.cfg.groupPath}/repos`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        name: repoName,
        private: true,
        auto_init: false,
      }),
    })
    return {
      sshUrl: body.ssh_url,
      httpsUrl: body.clone_url,
    }
  }

  async addDeployKey(repoName: string, title: string, publicKey: string): Promise<{ id: string }> {
    const { body } = await fetchJson(
      `${this.cfg.apiBase}/repos/${this.repoPath(repoName)}/keys`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ title, key: publicKey, read_only: false }),
      },
    )
    return { id: String(body.id) }
  }

  async deleteDeployKey(repoName: string, keyId: string): Promise<void> {
    await fetchJson(
      `${this.cfg.apiBase}/repos/${this.repoPath(repoName)}/keys/${keyId}`,
      { method: "DELETE", headers: this.headers(), allow404: true },
    )
  }

  async deleteRepo(repoName: string): Promise<void> {
    await fetchJson(
      `${this.cfg.apiBase}/repos/${this.repoPath(repoName)}`,
      { method: "DELETE", headers: this.headers(), allow404: true },
    )
  }

  async testConnection(): Promise<TestResult> {
    try {
      await fetchJson(`${this.cfg.apiBase}/user`, { headers: this.headers() })
      await fetchJson(`${this.cfg.apiBase}/orgs/${this.cfg.groupPath}`, { headers: this.headers() })
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message ?? String(e) }
    }
  }
}
