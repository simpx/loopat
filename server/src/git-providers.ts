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

export interface GitProvider {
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
  const res = await fetch(url, rest)
  if (res.status === 404 && allow404) return { status: 404, body: null }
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

// ── Antcode (GitLab-flavored) ──────────────────────────────────────────────

class AntcodeProvider implements GitProvider {
  constructor(private cfg: GitProviderConfig) {}

  private headers(): Record<string, string> {
    return {
      "PRIVATE-TOKEN": this.cfg.token,
      "Content-Type": "application/json",
      "Accept": "application/json",
    }
  }

  /** GitLab accepts URL-encoded `namespace/path` as a project identifier
   *  in place of numeric id — avoids a separate lookup per call. */
  private projectRef(repoName: string): string {
    return encodeURIComponent(`${this.cfg.groupPath}/${repoName}`)
  }

  async createRepo(repoName: string): Promise<CreateRepoResult> {
    // GitLab requires namespace_id (numeric), not namespace path, for create.
    // Look up the group once.
    const groupRef = encodeURIComponent(this.cfg.groupPath)
    const { body: group } = await fetchJson(`${this.cfg.apiBase}/groups/${groupRef}`, {
      method: "GET",
      headers: this.headers(),
    })
    if (!group?.id) throw new Error(`group "${this.cfg.groupPath}" not found or inaccessible`)

    const { body: project } = await fetchJson(`${this.cfg.apiBase}/projects`, {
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

    // antcode/GitLab default: committer email must belong to a platform user
    // AND committer must be a project member. Both reject the deploy-key push
    // for any committer whose email isn't a registered antcode user. Disable
    // both so sandbox-driven commits (driver's gitconfig email) push cleanly.
    try {
      await fetchJson(`${this.cfg.apiBase}/projects/${project.id}/push_rule`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          commit_committer_check: false,
          member_check: false,
        }),
      })
    } catch (e: any) {
      // Roll back the repo so we never leave one behind with committer-check
      // enabled — the user would hit push rejections forever otherwise.
      await this.deleteRepo(repoName).catch(() => {})
      throw new Error(`failed to relax push rules: ${e?.message ?? e}`)
    }

    return {
      sshUrl: project.ssh_url_to_repo,
      httpsUrl: project.http_url_to_repo,
    }
  }

  async addDeployKey(repoName: string, title: string, publicKey: string): Promise<{ id: string }> {
    const { body } = await fetchJson(
      `${this.cfg.apiBase}/projects/${this.projectRef(repoName)}/deploy_keys`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ title, key: publicKey, can_push: true }),
      },
    )
    return { id: String(body.id) }
  }

  async deleteDeployKey(repoName: string, keyId: string): Promise<void> {
    await fetchJson(
      `${this.cfg.apiBase}/projects/${this.projectRef(repoName)}/deploy_keys/${keyId}`,
      { method: "DELETE", headers: this.headers(), allow404: true },
    )
  }

  async deleteRepo(repoName: string): Promise<void> {
    await fetchJson(
      `${this.cfg.apiBase}/projects/${this.projectRef(repoName)}`,
      { method: "DELETE", headers: this.headers(), allow404: true },
    )
  }

  async testConnection(): Promise<TestResult> {
    try {
      // Two probes: token authenticates, AND configured group is visible to it.
      await fetchJson(`${this.cfg.apiBase}/user`, { headers: this.headers() })
      const groupRef = encodeURIComponent(this.cfg.groupPath)
      await fetchJson(`${this.cfg.apiBase}/groups/${groupRef}`, { headers: this.headers() })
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
