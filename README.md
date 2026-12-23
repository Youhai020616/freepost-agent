# Freepost for agents

[![MCP Badge](https://lobehub.com/badge/mcp/youhai020616-freepost-agent)](https://lobehub.com/mcp/youhai020616-freepost-agent)
[![Freepost MCP server](https://glama.ai/mcp/servers/Youhai020616/freepost-agent/badges/score.svg)](https://glama.ai/mcp/servers/Youhai020616/freepost-agent)

Official site: [https://freepost.io/](https://freepost.io/) · [MCP Guide](https://freepost.io/mcp) · [Developer Docs](https://freepost.io/developers) · [Free 22-Platform Rule Checker](https://freepost.io/tools/platform-checker) · Remote MCP endpoint: `https://freepost.io/api/mcp`

Use Freepost from Claude Code, Codex, Cursor, or your terminal. The package talks to your Freepost workspace and can work with social accounts you already connected in **Freepost → Accounts**.

## Glama MCP Server Listing

Browse the [Freepost MCP server on Glama](https://glama.ai/mcp/servers/Youhai020616/freepost-agent) to:

- inspect all 29 tools, 22 platform rule resources, 6 prompts, and quality score
- test the server online before installing using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

## Install

Use Node.js 20 or newer and run:

```sh
npx freepost setup
```

Create a workspace API key in **Freepost → Settings → API keys** and enter it at the hidden prompt. Setup checks the key against Freepost, stores it in `~/.config/freepost/credentials` with mode `0600` on Unix, registers MCP, and installs the bundled skill. Restart the agent after setup. Re-running setup preserves other server entries and skips its existing configuration and identical skill files. On a clean machine with no detected clients, setup configures all three.

```sh
npx freepost setup --dry-run
npx freepost setup --only claude,codex,cursor --yes
npx freepost login
npx freepost doctor
```

For non-interactive setup, supply `FREEPOST_API_KEY` through your environment or secrets manager, use a stored key, or pass `--key`. Prefer the environment over `--key` when shell history or process arguments are visible. The key stays out of the MCP configurations. The CLI and stdio server prefer `FREEPOST_API_KEY` over the stored key. Set `FREEPOST_API_URL` (or `FREEPOST_BASE_URL`) to an HTTPS service base URL or an HTTP loopback base URL for local testing. The default is `https://freepost.io`.

Doctor checks authenticated MCP initialization and reports both CLI and server versions. It reads the key's scopes and workspace plan from `GET /api/v1/me`. Older servers without that endpoint report `null` for those fields.

### Claude Code

```sh
npx freepost setup --only claude
```

Setup runs `claude mcp add freepost -s user -- npx -y freepost mcp` when the Claude CLI is on PATH. The fallback writes the user MCP entry in `~/.claude.json`. The skill installs to `~/.claude/skills/freepost`. With `CLAUDE_CONFIG_DIR` set, setup uses that directory for the user config and skill.

### Codex

```sh
npx freepost setup --only codex
```

Setup uses `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`) and installs the skill to `~/.agents/skills/freepost`. To configure MCP manually after `npx freepost login`, add:

```toml
[mcp_servers.freepost]
command = "npx"
args = ["-y", "freepost", "mcp"]
env_vars = ["FREEPOST_API_KEY", "FREEPOST_API_URL", "FREEPOST_BASE_URL"]
```

### Cursor

```sh
npx freepost setup --only cursor
```

Setup registers the server in `~/.cursor/mcp.json` and installs the skill to `~/.cursor/skills/freepost`. To configure MCP manually after `npx freepost login`, merge this entry into your existing config:

```json
{
  "mcpServers": {
    "freepost": {
      "command": "npx",
      "args": ["-y", "freepost", "mcp"]
    }
  }
}
```

### Skill-only installation

Once the standalone source repository is public, install the [Freepost skill](skills/freepost/SKILL.md) through the skills CLI:

```sh
npx skills add Youhai020616/freepost-agent
```

The skill works with the local stdio server or a direct connection to [Freepost remote MCP](https://freepost.io/mcp) (`https://freepost.io/api/mcp`) using Streamable HTTP and OAuth. See the bundled [Claude Code](skills/freepost/examples/claude-code.md), [Codex](skills/freepost/examples/codex.md), and [MCP-only](skills/freepost/examples/mcp-only.md) examples.

## Use the CLI

```sh
npx freepost --help
npx freepost accounts
npx freepost rules xiaohongshu
npx freepost posts --status draft --limit 10
npx freepost upload ./cover.png
npx freepost validate @draft.json
npx freepost draft @draft-with-idempotency-key.json
npx freepost post <post-id>
```

`draft`, `validate`, and `update` accept an inline JSON object, `@FILE`, or `-` for stdin. See the [Freepost API docs](https://freepost.io/developers/api) (OpenAPI contract: `https://freepost.io/api/v1/openapi.json`) for input fields. For example, a draft's JSON can include `content`, `targetAccounts` (Freepost account IDs), optional `title` and `mediaIds`, and an `idempotencyKey` you retain for retries.

To publish an article, pass the file itself. The format follows its extension, the title comes from `--title`, the front matter or the opening heading, and `--account` selects the destination:

```sh
npx freepost validate --content-file ./article.md --account <account-id>
npx freepost draft --content-file ./article.md --account <account-id>
npx freepost update <post-id> --content-file ./article.md
```

Local images in the file (`![caption](./images/chart.png)`, reference links or `<img src>`) are uploaded and attached in place. Paths start from the file's own folder, and an image has to lie in it: an article may come from someone else, so it cannot pick up pictures from the rest of the computer. If the images are kept elsewhere, name that folder with `--images-from ./assets`. `validate` uploads them too, so that it checks the real post. An image is stored once: the CLI remembers it by its contents in `~/.config/freepost/uploaded-images.json`. This needs `media:read` and `media:write`; `update` also reads the post and drops images the article no longer shows. Images on the web are not fetched: upload them first and use the returned ID as `freepost-media://<id>`.

Zhihu shows Markdown tables and nested lists natively. Dayu and Xueqiu have no tables, so each one is published there as an image. Other platforms receive readable plain text.

For a single-video draft on Douyin, Xiaohongshu, Bilibili, or WeChat Channels (`tencent`), keep only the video ID in `mediaIds`. Set `targetSettings.coverMediaId` in the JSON, or pass `--cover-media-id ID` to `draft` with the ID of an image already in the workspace. The same JSON field is available to `posts_validate` and `posts_create` in both MCP modes.

```sh
npx freepost draft @draft-with-idempotency-key.json --cover ./cover.png
```

`--cover` uploads the local image and requires `media:read` and `media:write`. Drafts specifying a connected account also use `accounts:read` to check the platform. Each upload creates a media item. After an upload, retry the same draft with `--cover-media-id` and the printed image ID, using the original idempotency key.

Ask the user to approve the exact content, destination, and time before publishing or scheduling. The bundled stdio tools require `confirmed: true`, and the CLI requires `--confirmed`. Freepost enforces `publish:write` for publishing and `schedules:write` for scheduling. Select those scopes when creating a key that needs them.

```sh
npx freepost publish <post-id> --idempotency-key <publish-key> --confirmed --wait
npx freepost schedule <post-id> 2099-07-02T09:00:00+08:00 --idempotency-key <schedule-key> --confirmed
npx freepost publication <delivery-id>
```

`--wait` on `publish` and `publication` stays until the platform's result is known. If the platform asks for a verification, it prints a link to complete it.

Reuse the same idempotency key for the same request after a lost response. Check a pending or unknown delivery with `publication` before taking further action.

### Account profile decoration (Pro+)

Available on **Pro plan and above** (Cloud Browser and Freepost Desktop). Only fields with `available: true` in `profile rules` can be changed: each was confirmed on a real account first. The others are changed on the platform itself. Requires `accounts:profile:read` for inspecting rules/profiles/plans and opt-in `accounts:profile:write` for applying updates. `--avatar` and `--banner` accept either an existing workspace media ID or a local image path (auto-uploaded). Changing unique `@handle` / platform IDs is forbidden. High-impact fields (long cooldowns, coin costs, or verified badge risks) require `--ack-risk` (or `--review` to queue for human approval).

```sh
npx freepost profile rules xiaohongshu
npx freepost profile get <account-id> --fresh
npx freepost profile plan <account-id> --bio "New bio" --avatar ./avatar.png
npx freepost profile apply <account-id> --bio "New bio" --avatar ./avatar.png --confirmed --wait
npx freepost profile status <update-id>
```

To run accounts on your own computer, use [Freepost Desktop](https://freepost.io/download).

## Upgrading from 0.4

- `runner` is gone. To run accounts on your own computer, use [Freepost Desktop](https://freepost.io/download).
- `--media` can be repeated: every ID is kept. Before, only the last one was.
- `--content-file` uploads the article's local images.
- `publish` and `publication` take `--wait`.

## MCP tools, resources, and prompts

When `FREEPOST_API_KEY` (or a stored key from `freepost login`) is present, `freepost mcp` discovers the live service's tool, resource, and prompt schemas over Streamable HTTP. Without a key configured, `freepost mcp` still serves the bundled catalog for inspection (`tools/list`, `resources/list`, `resources/read`, `prompts/list`, and `prompts/get`) while requiring a workspace API key for any `tools/call`. These are the 29 tools implemented by the Freepost MCP API at this release:

| Tools | CLI / REST |
| --- | --- |
| `accounts_list`, `usage_get`, `platforms_rules` | `accounts`, `usage`, `rules` |
| `accounts_warmupGet`, `accounts_warmupUpdate`, `accounts_warmupRunNow` | `warmup`, `warmup-update`, `warmup-run` (`GET`/`PUT /api/v1/accounts/{id}/warmup`, `POST /api/v1/accounts/{id}/warmup/run-now`) |
| `accounts_profileRules`, `accounts_profileGet`, `accounts_profilePlan`, `accounts_profileApply`, `accounts_profileStatus` | `profile rules`, `profile get`, `profile plan`, `profile apply`, `profile status` (`GET /api/v1/platforms/profile-rules`, `GET /api/v1/accounts/{id}/profile`, `POST /api/v1/accounts/{id}/profile/plan`, `POST /api/v1/accounts/{id}/profile/apply`, `GET /api/v1/profile-updates/{id}`) |
| `media_upload` | `upload` accepts a local file or a public URL |
| `posts_validate`, `posts_create`, `posts_update`, `posts_delete` | `validate`, `draft`, `update`, `delete` |
| `posts_get`, `publications_get` | `post`, `publication` |
| `posts_publish`, `posts_schedule`, `schedules_cancel` | `publish`, `schedule`, `cancel` |
| `comments_list`, `comments_refresh`, `comments_triage`, `comments_draftReply` | `comments`, `comments-refresh`, `comment-triage`, `reply-draft` (`GET /api/v1/comments`, `POST /api/v1/comments/refresh`, `PATCH /api/v1/comments/{id}/triage`, `POST /api/v1/comments/{id}/draft-reply`) |
| `analytics_performance`, `analytics_postPerformance`, `analytics_refresh`, `analytics_reports` | `analytics`, `post-analytics`, `analytics-refresh`, `reports` (`GET /api/v1/analytics/performance`, `GET /api/v1/analytics/performance/{targetId}`, `POST /api/v1/analytics/performance/refresh`, `GET /api/v1/analytics/reports`) |

### MCP resources

22 platform content rule resources are exposed at `freepost://platforms/<platform>` (JSON format, including title/body limits, counting rules, media limits, topic caps, cover rules, and publishing pacing).

### MCP prompts

- `adapt_draft_for_platforms`: Turn one core message into platform-native drafts tailored to each target platform's rules and validate before saving.
- `preflight_validate_post`: Inspect a target platform's hard constraints and run `posts_validate` before saving or scheduling.
- `triage_comment_inbox`: Triage pending comments across connected accounts and save human-reviewable `PENDING_APPROVAL` reply drafts.
- `weekly_performance_review`: Summarize cross-platform views, follower growth, top posts, and coverage gaps for the selected period.
- `review_passive_warmup`: Inspect strictly read-only passive browsing (`PASSIVE_BROWSE`) account warm-up status and risk holds.
- `decorate_account_profile`: Inspect platform profile edit limits & cooldowns, validate a proposed avatar/bio/displayName/banner update, show a Before/After Diff with risk advisories, and apply after explicit human confirmation (Pro plan and above).

The CLI's `posts`, `media`, and `upload` commands use REST. Local uploads
use multipart and allow videos up to 150 MiB, images up to 10 MiB and an
optional video poster up to 2 MiB. The multipart request limit is 153 MiB.
REST and MCP URL imports allow up to 10 MiB. The stdio and remote MCP upload
tool accepts a base64 file up to 10 MiB decoded and an optional base64 video
poster up to 2 MiB decoded. Comment reply drafts always land in
`PENDING_APPROVAL` for human review in Freepost, and passive warm-up is
strictly read-only (`PASSIVE_BROWSE`). Draft text comes from the user's agent.

## Build and test

From a Freepost monorepo checkout:

```sh
pnpm install --frozen-lockfile
pnpm --filter ./packages/freepost-agent build
pnpm --filter ./packages/freepost-agent test
pnpm platform-rules:check
node packages/freepost-agent/dist/cli.js --help
```

From a standalone source checkout, use `npm install`, `npm test`, and `npm run build`. The monorepo generates the bundled platform files from the platform skills and shared content rules. Change those upstream sources and regenerate before exporting a new version.
