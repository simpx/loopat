/**
 * OpenAPI 3.1 schema for the v1 Loop API.
 *
 * Source of truth is `docs/api-v1.md`. This file mirrors that contract in
 * a machine-readable form so the interactive docs (Scalar) can render it.
 *
 * Keep these two in sync when changing the API — spec doc first, then this.
 */

export const v1OpenApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "Loopat Loop API",
    version: "1.0.0",
    description: [
      "External API for creating and driving loops. The same surface powers ",
      "the loopat web chat UI — API clients and the web app speak the same ",
      "protocol.",
      "",
      "**Auth**: pass `Authorization: Bearer la_<token>` for external programs, ",
      "or a `loopat_session` cookie for same-origin web requests.",
      "",
      "**Scope**: v1 only covers chat conversation. Operator features (queue, ",
      "goal, provider, archive admin flags) stay on internal endpoints; see the ",
      "full spec at `docs/api-v1.md`.",
    ].join("\n"),
  },
  servers: [{ url: "/api/v1", description: "current host, v1 prefix" }],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "la_<48 hex>",
        description: "External programs. Token from Settings → API Tokens.",
      },
      CookieAuth: {
        type: "apiKey",
        in: "cookie",
        name: "loopat_session",
        description: "Web same-origin requests; set by /api/auth/login.",
      },
    },
    schemas: {
      Loop: {
        type: "object",
        required: ["id", "title", "created_at", "created_by", "archived", "metadata", "profiles", "vault"],
        properties: {
          id: { type: "string", example: "loop_3a91ce5e-9c2f-4f0a-bcc9-7c7e..." },
          title: { type: "string", maxLength: 200 },
          created_at: { type: "string", format: "date-time" },
          created_by: { type: "string", example: "alice" },
          archived: { type: "boolean" },
          archived_at: { type: "string", format: "date-time", nullable: true },
          metadata: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "Caller-supplied k/v, ≤16 KB JSON-stringified. Not visible to the agent.",
          },
          runtime_env_keys: {
            type: "array",
            items: { type: "string" },
            description: "Only on POST /loops and GET /loops/{id}. Names of per-loop runtime env vars; values are never returned.",
          },
          profiles: { type: "array", items: { type: "string" } },
          vault: { type: "string", example: "default" },
          repo: { type: "string", nullable: true, example: "myproject" },
          busy: { type: "boolean", description: "Only on GET /loops/{id}" },
          queue_depth: { type: "integer", description: "Only on GET /loops/{id}" },
          turn_count: { type: "integer", description: "Only on GET /loops/{id}" },
          current_turn: {
            type: "object",
            nullable: true,
            description: "Present iff busy=true",
            properties: {
              turn_id: { type: "string", nullable: true },
              started_at: { type: "string", format: "date-time", nullable: true },
              pending_choice_id: { type: "string", nullable: true },
            },
          },
        },
      },
      LoopList: {
        type: "object",
        required: ["data", "has_more"],
        properties: {
          data: { type: "array", items: { $ref: "#/components/schemas/Loop" } },
          first_id: { type: "string", nullable: true },
          last_id: { type: "string", nullable: true },
          has_more: { type: "boolean" },
        },
      },
      ApiTokenView: {
        type: "object",
        required: ["tokenId", "label", "createdAt"],
        properties: {
          tokenId: { type: "string", example: "tok_a1b2c3d4e5f6" },
          label: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          lastUsedAt: { type: "string", format: "date-time" },
        },
      },
      ApiTokenCreated: {
        type: "object",
        required: ["tokenId", "token", "label", "createdAt"],
        properties: {
          tokenId: { type: "string" },
          token: {
            type: "string",
            description: "Bearer token plaintext — only returned once at creation.",
            example: "la_a1b2c3...",
          },
          label: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["type", "code", "message"],
            properties: {
              type: {
                type: "string",
                enum: [
                  "authentication_error",
                  "permission_error",
                  "invalid_request_error",
                  "not_found_error",
                  "conflict_error",
                  "rate_limit_error",
                  "internal_error",
                  "payload_error",
                ],
              },
              code: { type: "string", example: "loop_not_found" },
              message: { type: "string" },
            },
          },
        },
      },
      Profile: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", example: "default" },
          description: { type: "string", nullable: true, example: "General-purpose coding profile" },
        },
      },
      FileEntry: {
        type: "object",
        required: ["path", "type", "size", "mtime"],
        properties: {
          path: { type: "string", example: "src/main.ts" },
          type: { type: "string", enum: ["file", "directory", "symlink"] },
          size: { type: "integer" },
          mtime: { type: "string", format: "date-time" },
        },
      },
      ToolDetail: {
        type: "object",
        required: ["tool_use_id", "tool", "input", "output", "ok", "truncated"],
        properties: {
          tool_use_id: { type: "string", example: "toolu_01ABC..." },
          tool: { type: "string", example: "Bash" },
          input: { description: "Raw tool input (object or string). Truncated if > 64 KB." },
          output: { description: "Raw tool output (string or content blocks). Truncated if > 64 KB." },
          ok: { type: "boolean", nullable: true, description: "null if no result yet" },
          truncated: { type: "boolean", description: "True if input or output was truncated at 64 KB" },
        },
      },
      WorkdirWriteResult: {
        type: "object",
        required: ["ok", "path", "size"],
        properties: {
          ok: { type: "boolean" },
          path: { type: "string", example: "notes/readme.md" },
          size: { type: "integer" },
        },
      },
      PersonalContextWriteResult: {
        type: "object",
        required: ["ok", "path"],
        properties: {
          ok: { type: "boolean" },
          path: { type: "string", example: "memory/project.md" },
          size: { type: "integer" },
          commit: { type: "string", nullable: true, example: "abc1234" },
          error: { type: "string", nullable: true, description: "Non-fatal commit error, sanitized" },
        },
      },
    },
  },
  security: [{ BearerAuth: [] }, { CookieAuth: [] }],
  paths: {
    "/me/tokens": {
      post: {
        summary: "Create an API token",
        description: "Cookie-only (web Settings UI). Bots cannot self-issue tokens.",
        security: [{ CookieAuth: [] }],
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { label: { type: "string", default: "default" } },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Token created. Plaintext returned once.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ApiTokenCreated" } },
            },
          },
          "401": { description: "Session required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      get: {
        summary: "List my API tokens",
        security: [{ CookieAuth: [] }],
        responses: {
          "200": {
            description: "Token list (plaintext omitted)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { tokens: { type: "array", items: { $ref: "#/components/schemas/ApiTokenView" } } },
                },
              },
            },
          },
        },
      },
    },
    "/me/tokens/{tokenId}": {
      delete: {
        summary: "Revoke an API token",
        security: [{ CookieAuth: [] }],
        parameters: [
          { name: "tokenId", in: "path", required: true, schema: { type: "string" }, example: "tok_a1b2c3..." },
        ],
        responses: {
          "204": { description: "Revoked" },
          "404": { description: "Not found" },
        },
      },
    },
    "/loops": {
      post: {
        summary: "Create a loop",
        requestBody: {
          required: false,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  title: { type: "string", default: "untitled", maxLength: 200 },
                  metadata: { type: "object", additionalProperties: { type: "string" } },
                  env: {
                    type: "object",
                    additionalProperties: { type: "string" },
                    description: "Environment variables injected into this loop runtime only. Values are available to agent/tool/terminal processes and may override default runtime variables. Values are stored in loop metadata but never returned by the API.",
                  },
                  profiles: { type: "array", items: { type: "string" } },
                  vault: { type: "string", default: "default" },
                  repo: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Loop created", content: { "application/json": { schema: { $ref: "#/components/schemas/Loop" } } } },
          "400": { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      get: {
        summary: "List my loops",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", default: 20, maximum: 100 } },
          { name: "after", in: "query", schema: { type: "string" }, description: "Cursor: returns loops older than this id" },
          { name: "before", in: "query", schema: { type: "string" }, description: "Cursor: returns loops newer than this id" },
          { name: "archived", in: "query", schema: { type: "boolean", default: false } },
        ],
        responses: {
          "200": { description: "Loop list", content: { "application/json": { schema: { $ref: "#/components/schemas/LoopList" } } } },
        },
      },
    },
    "/loops/{id}": {
      get: {
        summary: "Get a loop",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "Loop with runtime state", content: { "application/json": { schema: { $ref: "#/components/schemas/Loop" } } } },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        summary: "Archive a loop",
        description: "Soft-delete. Sandbox is killed, meta retained. Restore via POST /loops/{id}/restore.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "204": { description: "Archived" },
          "403": { description: "Not loop owner" },
          "404": { description: "Not found" },
        },
      },
    },
    "/loops/{id}/model": {
      get: {
        summary: "Get the loop's active model and available models",
        description: "Returns the current per-loop provider/model selection and the provider/model options visible to the loop driver. API keys are never returned.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "Current model state",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    provider: { type: ["string", "null"] },
                    model: { type: ["string", "null"] },
                    source: { type: ["string", "null"], enum: ["personal", "workspace", null] },
                    context_window: { type: ["integer", "null"] },
                    providers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          name: { type: "string" },
                          source: { type: "string", enum: ["personal", "workspace"] },
                          has_api_key: { type: "boolean" },
                          active_model: { type: ["string", "null"] },
                          context_window: { type: "integer" },
                          models: {
                            type: "array",
                            items: {
                              type: "object",
                              properties: {
                                id: { type: "string" },
                                maxContextTokens: { type: "integer" },
                                tier: { type: "string", enum: ["opus", "sonnet", "haiku"] },
                              },
                              required: ["id"],
                            },
                          },
                        },
                        required: ["name", "source", "models", "has_api_key"],
                      },
                    },
                  },
                  required: ["provider", "model", "source", "context_window", "providers"],
                },
              },
            },
          },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        summary: "Set the loop's active model",
        description: "Persists a per-loop provider/model override. The new selection applies on the next user message; an already-running turn is not interrupted.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["provider"],
                properties: {
                  provider: { type: "string" },
                  model: { type: "string", description: "Optional. Defaults to the provider's first configured model." },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Updated model state" },
          "400": { description: "Invalid provider/model or archived loop", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop/provider not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/messages": {
      get: {
        summary: "Read the loop's persisted SDK message history",
        description: [
          "Returns the full persisted SDK message list (assistant/user/result/error markers, including consolidated `assistant` messages with text and tool_use blocks).",
          "Excludes ephemeral stream_event / tool_progress events — for fine-grained deltas use GET /events.",
          "Intended as a recovery read-back after an SSE drop: the GET /events snapshot's `assistant_text_so_far` resets on each `result`, so a reconnect after the turn finished sees empty text. This endpoint exposes the post-turn consolidated assistant message instead.",
        ].join(" "),
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "Message history",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    messages: {
                      type: "array",
                      description: "SDK message objects in chronological order. Shape is the underlying Anthropic SDK message format — opaque to API clients; treat as pass-through.",
                      items: { type: "object" },
                    },
                    current_turn_id: { type: "string", nullable: true, description: "In-memory only — null after a server restart even if a turn is in progress." },
                    busy: { type: "boolean", description: "True iff the session is currently generating or has a queued message." },
                  },
                  required: ["messages", "busy"],
                },
              },
            },
          },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        summary: "Send a message and stream the turn (SSE)",
        description: [
          "Returns `text/event-stream`. See the SSE event vocabulary in `docs/api-v1.md`.",
          "Closing the connection does **not** cancel the turn. Reconnect using the same",
          "`Idempotency-Key` to replay buffered events and attach to the live stream.",
        ].join(" "),
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "Idempotency-Key", in: "header", schema: { type: "string", maxLength: 256 } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  content: { type: "string", maxLength: 1048576, description: "Text content. At least one of content or images must be present." },
                  images: {
                    type: "array",
                    maxItems: 5, // must match MAX_IMAGES_PER_MESSAGE in session.ts
                    description: "Up to 5 base64-encoded images (MAX_IMAGES_PER_MESSAGE) (10 MB raw each). At least one of content or images must be present.",
                    items: {
                      type: "object",
                      required: ["mediaType", "data"],
                      properties: {
                        mediaType: { type: "string", enum: ["image/png", "image/jpeg", "image/gif", "image/webp"] },
                        data: { type: "string", description: "Base64-encoded image data (no data-URI prefix)." },
                        filename: { type: "string", description: "Optional filename hint." },
                      },
                    },
                  },
                  permission_mode: {
                    type: "string",
                    enum: ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"],
                    description: "Override the loop's current permission mode for this turn.",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "SSE stream. Event vocabulary: queued, started, assistant_delta, thinking_delta, tool_call, tool_result, requires_choice, choice_resolved, done, interrupted, error, ping, sdk_message (web-internal).",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
          "400": { description: "Validation error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Idempotency-Key reused with different body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/events": {
      get: {
        summary: "Watch a loop's events (read-only SSE)",
        description: "Attach to live events without sending a message. Useful for reconnect and passive observation.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "SSE stream. Same vocabulary as POST /messages, prefixed by `event: snapshot` if a turn is already running.",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/loops/{id}/choices/{choiceId}": {
      post: {
        summary: "Answer a choice (permission or question)",
        description: "Unblocks an agent that emitted `requires_choice`. Body shape depends on the choice kind.",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "choiceId", in: "path", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  {
                    title: "Permission",
                    type: "object",
                    required: ["allow"],
                    properties: { allow: { type: "boolean" } },
                  },
                  {
                    title: "Question",
                    type: "object",
                    required: ["answers"],
                    properties: {
                      answers: { type: "object", additionalProperties: { type: "string" } },
                    },
                  },
                ],
              },
            },
          },
        },
        responses: {
          "202": { description: "Choice resolved" },
          "400": { description: "Invalid body shape" },
          "404": { description: "Choice not pending or already answered" },
        },
      },
    },
    "/loops/{id}/interrupt": {
      post: {
        summary: "Cancel the current turn",
        description: "Open SSE streams receive `event: interrupted` and close.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "202": { description: "Interrupted" },
        },
      },
    },
    "/loops/{id}/restore": {
      post: {
        summary: "Restore an archived loop",
        description: "Reverses DELETE (archive). The loop becomes active again. Session and sandbox are rebuilt lazily on the next message.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "Loop restored", content: { "application/json": { schema: { $ref: "#/components/schemas/Loop" } } } },
          "400": { description: "Loop is not archived", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/tools/{toolUseId}": {
      get: {
        summary: "Get full tool call input/output",
        description: "Returns the complete tool_use input and tool_result output for a given tool_use_id. Use after SSE delivers a truncated preview.",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "toolUseId", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Tool call detail", content: { "application/json": { schema: { $ref: "#/components/schemas/ToolDetail" } } } },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop or tool_use_id not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/profiles": {
      get: {
        summary: "List available profiles",
        description: "Returns profile names from the caller's personal knowledge directory. Each profile has an optional description extracted from its CLAUDE.md frontmatter.",
        responses: {
          "200": {
            description: "Profile list",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { profiles: { type: "array", items: { $ref: "#/components/schemas/Profile" } } },
                },
              },
            },
          },
        },
      },
    },
    "/context/personal/files": {
      get: {
        summary: "List personal context files",
        description: "Lists files under the caller's personal context allowlist only: memory/** and .loopat/.claude/{CLAUDE.md,settings.json,skills/**,agents/**}. Vaults, config, .git, and team/profile context are never exposed.",
        parameters: [
          { name: "path", in: "query", required: false, schema: { type: "string" }, description: "Optional directory path inside the personal context allowlist" },
        ],
        responses: {
          "200": {
            description: "Personal context file listing",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    files: { type: "array", items: { $ref: "#/components/schemas/FileEntry" } },
                    truncated: { type: "boolean" },
                  },
                },
              },
            },
          },
          "403": { description: "Path outside allowlist or symlink escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal/files/{path}": {
      get: {
        summary: "Read a personal context file",
        description: "Reads one UTF-8 text file from the personal context allowlist. Max 256 KB. Binary files, symlinks, vaults, config, and .git are blocked.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" }, description: "Personal context path. May contain slashes; URL-encode slashes as %2F." },
        ],
        responses: {
          "200": {
            description: "File content",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    path: { type: "string" },
                    content: { type: "string" },
                    encoding: { type: "string", enum: ["utf8"] },
                    size: { type: "integer" },
                    truncated: { type: "boolean" },
                  },
                },
              },
            },
          },
          "403": { description: "Path outside allowlist, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "File not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        summary: "Write a personal context file",
        description: "Creates or overwrites a UTF-8 text file in the personal context allowlist and commits only that path. Optional X-Loopat-Actor-* headers are audit metadata only, not authorization inputs.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" }, description: "Personal context path. May contain slashes; URL-encode slashes as %2F." },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["content"],
                properties: {
                  content: { type: "string", maxLength: 10485760 },
                  message: { type: "string", description: "Optional commit message" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "File written", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "403": { description: "Path outside allowlist, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "Content too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        summary: "Delete a personal context file or empty directory",
        description: "Deletes an allowed personal context path and commits only that path. Protected roots and non-empty directories are refused.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" }, description: "Personal context path. May contain slashes; URL-encode slashes as %2F." },
        ],
        responses: {
          "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "400": { description: "Directory not empty or invalid path", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Path outside allowlist, protected root, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal/files/upload": {
      post: {
        summary: "Upload a personal context file",
        description: "Multipart upload into an allowed personal context directory. Defaults to memory/. The uploaded path is committed by itself.",
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["file"],
                properties: {
                  file: { type: "string", format: "binary" },
                  path: { type: "string", default: "memory", description: "Target directory in the personal context allowlist" },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "Uploaded", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "403": { description: "Path outside allowlist or symlink escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal/folders": {
      post: {
        summary: "Create a personal context folder",
        description: "Creates a directory under the personal context allowlist. Empty directories are not committed.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } } },
        },
        responses: {
          "201": { description: "Folder created" },
          "403": { description: "Path outside allowlist or symlink escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal/sync/status": {
      get: {
        summary: "Inspect personal context sync state",
        description: "Reports git state for the caller's personal repo. Applies to the whole personal repo, while file APIs expose only the personal context allowlist.",
        responses: {
          "200": {
            description: "Sync state",
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
    "/context/personal/sync/pull": {
      post: {
        summary: "Pull personal repo from remote",
        description: "Aligns personal/<user> with its remote using the existing personal repo sync semantics. Serialized with other personal repo operations.",
        requestBody: {
          required: false,
          content: { "application/json": { schema: { type: "object", properties: { force: { type: "boolean", default: false } } } } },
        },
        responses: {
          "200": { description: "Pulled" },
          "400": { description: "No git repo or no remote", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Conflict or needs stash" },
        },
      },
    },
    "/context/personal/sync/push": {
      post: {
        summary: "Push personal repo to remote",
        description: "Commits/rebases/pushes the caller's personal repo using the existing personal repo sync semantics. Serialized with other personal repo operations.",
        responses: {
          "200": { description: "Pushed" },
          "400": { description: "No git repo or no remote", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "Conflict or needs pull" },
        },
      },
    },
    "/loops/{id}/workdir": {
      get: {
        summary: "List workdir files",
        description: "Recursively lists files in the loop's sandbox workdir. Skips hidden entries (dotfiles). Max depth 5, max 500 entries.",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "File listing",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    files: { type: "array", items: { $ref: "#/components/schemas/FileEntry" } },
                    truncated: { type: "boolean", description: "True if listing was capped at 500 entries" },
                  },
                },
              },
            },
          },
          "403": { description: "Not loop owner", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/workdir/upload": {
      post: {
        summary: "Upload a file to workdir",
        description: "Multipart upload. The file is written to the workdir root or to a subdirectory specified by the optional 'path' form field. Filenames are sanitized (path separators stripped, leading dots replaced).",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["file"],
                properties: {
                  file: { type: "string", format: "binary", description: "File to upload (max 10 MB)" },
                  path: { type: "string", description: "Optional target subdirectory relative to workdir root" },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "File uploaded", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkdirWriteResult" } } } },
          "400": { description: "Loop archived or missing file", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner or path escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large (>10 MB)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/workdir/{path}": {
      get: {
        summary: "Read a workdir file",
        description: "Returns file content as UTF-8 text or base64 (auto-detected). Max 256 KB. Symlinks are blocked.",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "path", in: "path", required: true, schema: { type: "string" }, description: "File path relative to workdir root. May contain slashes (e.g. src/lib/utils.ts). URL-encode slashes as %2F." },
        ],
        responses: {
          "200": {
            description: "File content",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    content: { type: "string" },
                    encoding: { type: "string", enum: ["utf8", "base64"] },
                    size: { type: "integer" },
                  },
                },
              },
            },
          },
          "400": { description: "Path is a directory", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large (>256 KB), truncated content returned", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        summary: "Write a text file to workdir",
        description: "Creates or overwrites a text file. Parent directories are created automatically. Symlinks are blocked.",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "path", in: "path", required: true, schema: { type: "string" }, description: "File path relative to workdir root. May contain slashes (e.g. notes/daily/2026-06-16.md). URL-encode slashes as %2F." },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["content"],
                properties: {
                  content: { type: "string", maxLength: 10485760, description: "File content (max 10 MB)" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "File written", content: { "application/json": { schema: { $ref: "#/components/schemas/WorkdirWriteResult" } } } },
          "400": { description: "Loop archived or missing content", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "Content too large (>10 MB)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        summary: "Delete a workdir file or empty directory",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "path", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Deleted", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, path: { type: "string" } } } } } },
          "400": { description: "Loop archived or directory not empty", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner, path escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop or file not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/loops/{id}/workdir/folder": {
      post: {
        summary: "Create a folder in workdir",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } } },
        },
        responses: {
          "201": { description: "Folder created", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, path: { type: "string" } } } } } },
          "400": { description: "Loop archived or missing path", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Not loop owner or path escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Loop not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal-full/files": {
      get: {
        summary: "List personal files (full access, blocklist only)",
        description: "Lists all personal files except .git/**, .loopat/vault/**, .loopat/vaults/**. Blocked paths and their subtrees are invisible.",
        parameters: [
          { name: "path", in: "query", schema: { type: "string" }, description: "Subdirectory to list. Omit for root." },
        ],
        responses: {
          "200": { description: "File list", content: { "application/json": { schema: { type: "object", properties: { files: { type: "array", items: { $ref: "#/components/schemas/FileEntry" } }, truncated: { type: "boolean" } } } } } },
          "403": { description: "Path blocked or escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal-full/files/{path}": {
      get: {
        summary: "Read a personal file (full access)",
        description: "Reads any personal file except those under .git, .loopat/vault, .loopat/vaults. Returns UTF-8 text or base64 for binary.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "File content", content: { "application/json": { schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, encoding: { type: "string", enum: ["utf8", "base64"] }, size: { type: "integer" }, truncated: { type: "boolean" } } } } } },
          "403": { description: "Path blocked, escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "File not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        summary: "Write a personal file (full access)",
        description: "Creates or overwrites any personal file except those under blocked paths. Commits if personal dir is a git repo.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["content"], properties: { content: { type: "string", maxLength: 10485760 }, message: { type: "string" } } } } },
        },
        responses: {
          "200": { description: "File written", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "403": { description: "Path blocked, escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "Content too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        summary: "Delete a personal file (full access)",
        description: "Deletes a personal file or empty directory. Blocked paths are refused.",
        parameters: [
          { name: "path", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "Deleted", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "400": { description: "Directory not empty", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Path blocked, escape, or symlink", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "File not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal-full/files/upload": {
      post: {
        summary: "Upload a personal file (full access)",
        description: "Multipart upload into any non-blocked personal directory.",
        requestBody: {
          required: true,
          content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" }, path: { type: "string", description: "Target directory" } } } } },
        },
        responses: {
          "201": { description: "Uploaded", content: { "application/json": { schema: { $ref: "#/components/schemas/PersonalContextWriteResult" } } } },
          "403": { description: "Path blocked or escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "File too large", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal-full/folders": {
      post: {
        summary: "Create a personal folder (full access)",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["path"], properties: { path: { type: "string" } } } } },
        },
        responses: {
          "201": { description: "Folder created" },
          "403": { description: "Path blocked or escape", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/context/personal-full/sync/status": {
      get: {
        summary: "Personal sync status (full access)",
        description: "Same as /context/personal/sync/status — reports git state for the caller's personal repo.",
        responses: { "200": { description: "Sync state", content: { "application/json": { schema: { type: "object" } } } } },
      },
    },
    "/context/personal-full/sync/pull": {
      post: {
        summary: "Pull personal from remote (full access)",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { force: { type: "boolean" } } } } } },
        responses: {
          "200": { description: "Pulled", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } } } } } },
          "409": { description: "Conflict or needs stash" },
        },
      },
    },
    "/context/personal-full/sync/push": {
      post: {
        summary: "Push personal to remote (full access)",
        responses: {
          "200": { description: "Pushed", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, message: { type: "string" } } } } } },
          "409": { description: "Conflict or needs pull" },
        },
      },
    },
  },
} as const
