# Deploy your own Agent Memory

Agent Memory runs on your own Cloudflare account and signs you in through your own Clerk application. Each deployment serves one owner. It is not a shared service.

**Status:** Reviewed self-host source is integrated with the locally adopted corpus source. Local package, normal-install and configuration checks have passed on retained source snapshots. Setup tests use an injected Wrangler and Cloudflare API, not a real account. Nobody has run this package end to end on a separate Cloudflare and Clerk account yet, and setup is not proven for everyday use. Setup does not read or check the Clerk settings below. Backup exports and profile/account restore are implemented in source, but require the manual configuration in [Profile backups and restore](#profile-backups-and-restore).

## Unpack and install

Extract the supplied `agent-memory-0.0.0.tgz` into a new directory outside any existing Wrangler project, then enter its `package` directory:

```sh
mkdir my-agent-memory
tar -xzf /path/to/agent-memory-0.0.0.tgz -C my-agent-memory
cd my-agent-memory/package
npm ci --include=dev
npm run setup -- --help
```

The archive contains `npm-shrinkwrap.json`, which pins the same dependency graph as the source lockfile. Include development dependencies because they contain the pinned Wrangler CLI. Nothing installs globally. The version `0.0.0` is an unreleased private artifact, not a published npm package.

## Before you start

You need:

- Node 24 and the unpacked archive, with dependencies installed as above.
- A Cloudflare account. For your own hostname, such as `memory.<your domain>`, the account needs that domain's zone. Without a zone, use the Worker's own workers.dev URL. The account must already have a workers.dev subdomain, which you register in the Cloudflare dashboard. The design targets Workers Paid. Free-plan capacity and runtime limits have not been verified by this package. Corpus remains optional and Paid-only.
- A Wrangler login for that account. Run `npx wrangler login`, or set `CLOUDFLARE_API_TOKEN` to a token for that account. Setup never logs in for you.
- A Clerk account.

## Create the Clerk application

Use a production instance on your own domain. Its Frontend API, such as `clerk.<your domain>`, must be a different host from the Worker.

1. Create the application and its production instance. Add the DNS records Clerk lists for your domain, and wait until Clerk verifies them.
2. Close sign-ups. Make access invite-only or restricted, then create your own user.
3. Copy your user id (`user_…`). Setup asks for it once and stores it only as the Worker secret `OWNER_USER_ID`. The Worker accepts tokens for this user only.
4. Under OAuth applications, turn on the following:
	- Client ID Metadata Documents (CIMD): publish, and admit compatible clients. Claude Code and Codex both use CIMD.
	- PKCE (S256) required. Leave dynamic client registration off.
	- JWT access tokens with **Include audience**. The Worker requires the audience `https://<your host>/mcp`.
	- The custom scope `memory`, allowed for dynamic clients, and `offline_access` for refresh.
5. Copy the publishable key (`pk_live_…`). Open `https://<Frontend API>/.well-known/openid-configuration` and copy its `issuer`. It must equal the Frontend API URL. Setup refuses settings where the two differ.

The Worker verifies tokens against Clerk's public signing keys at `<Frontend API>/.well-known/jwks.json`. It needs no Clerk secret key, and no GitHub or Jira credentials.

## Write the settings

Create `agent-memory.setup.json` in the source directory. All values are public. Setup refuses unknown keys, so a typo never becomes a silent default.

```json
{
	"account_id": "<32-character Cloudflare account id>",
	"worker": "agent-memory",
	"public_url": "https://memory.<your domain>",
	"clerk_issuer": "https://clerk.<your domain>",
	"clerk_publishable_key": "pk_live_…",
	"routing": ["github.com/<your-org>/*=work", "path:/Users/<you>/work=work", "github.com/<your-user>/*=personal"],
	"embeddings": "on",
	"corpus": "off"
}
```

| Setting | Meaning |
|---|---|
| `account_id` | The Cloudflare account to use. Setup checks that your Wrangler login can use it before anything else. |
| `worker` | The Worker name, 2 to 26 lowercase letters, digits, or dashes. It also names the R2 bucket `<worker>-ledger` and the Vectorize index `<worker>-cards`. |
| `public_url` | The https origin of the Worker, with no path. The MCP URL is `<public_url>/mcp`, and the dashboard is at `<public_url>/app`. Use either your own hostname, which deploy attaches as a Workers custom domain, or the Worker's own workers.dev URL, `https://<worker>.<your account's workers.dev subdomain>.workers.dev`. For workers.dev, setup reads the account's subdomain with your Wrangler login's token (`wrangler auth token --json`, one read-only Cloudflare API request) and refuses any other subdomain. It never prints or saves the token. |
| `clerk_issuer` | The issuer from Clerk's discovery document. |
| `clerk_publishable_key` | The publishable key. Setup reads the Frontend API host from it. |
| `routing` | Rules that pick a profile for writes from a repo: `host/owner/repo-glob=profile` or `path:/absolute/dir=profile`. Profiles are `work`, `personal`, and `test`. `me` is never a routing target. The Worker copies these rules into your account once, on its first authenticated request. Later changes to the setup setting do not reach the stored rules. Use the dashboard Routing page to edit the saved rules and test a repository route. |
| `embeddings` | `on` adds Workers AI and a Vectorize index for semantic recall. `off` keeps recall lexical (SQLite FTS5) and creates neither. |
| `corpus` | Start with `off`. The current source exports `CorpusStore`, so setup can render `on` with its binding and migration. Corpus is optional and Workers Paid only. Combined self-host and live corpus acceptance remain pending. |

## Run setup

1. Plan without changing anything:

	```sh
	npm run setup
	```

	Setup checks the settings and your login, reads the account, and prints one line for each item: `create`, `keep`, or `refuse`.
2. If the plan is right, apply it:

	```sh
	npm run setup -- --apply
	```

	When it asks in an interactive terminal, enter your Clerk user id. Input is hidden; Ctrl-C or Ctrl-D at the empty prompt cancels before any write and restores terminal input. Setup sends it to `wrangler secret put` on stdin, never on a command line, and never prints or saves it.

Apply first acquires `agent-memory.setup.lock` in this source directory, before reading settings, receipts or account/resource state. It holds the lock through the hidden owner prompt, resource writes and successful creation receipts. A competing apply refuses before inspection; after the first finishes, a new retry inspects current state and keeps an existing owner secret. Plan-only runs do not acquire a lock.

The lock contains only a process id and timestamp. Setup releases its own lock on normal completion, refusal or prompt cancellation; it never reclaims an existing lock by PID or age. A killed process can leave its lock behind. Verify independently that no setup apply is running before removing a leftover yourself. Removing a live process's lock breaks the exclusion.

Setup writes and creates only what the plan says:

- `wrangler.jsonc`, the Worker config. It holds no secrets.
- `agent-memory.setup-receipts.json`, local creation receipts keyed by account, resource kind and name. Keep it with this source directory; it holds no owner id or secret and is excluded from the package.
- The R2 bucket `<worker>-ledger` under the `BACKUPS` binding. Initially it holds the permanent ledger of profile generation ids. After backup configuration, it also holds encrypted exports. Never delete or recreate it as a setup retry.
- With embeddings on, the Vectorize index `<worker>-cards` (1,024 dimensions, cosine) and its string metadata index on `kind`.
- The Worker secret `OWNER_USER_ID`. If the Worker does not exist yet, Wrangler creates it as an empty draft with the secret. Deploy uploads the code.

The Durable Object classes `AccountStore` and `ProfileStore` are SQLite classes in migration `v1`. With corpus on, setup also adds `CorpusStore` in migration `v2`. Deploy creates them.

Setup refuses, and changes nothing, when:

- the settings are invalid or unsafe, such as a non-https or reserved hostname, a path or port in a URL, an issuer that does not match the key, or a routing rule to an unknown profile;
- Wrangler would use any other config, such as an existing `wrangler.jsonc` from another deployment, a `wrangler.toml`, or a config in a parent directory;
- Wrangler has no login, or the login cannot use `account_id`;
- a workers.dev `public_url` is not `https://<worker>.<subdomain>.workers.dev` for this `worker` and this account's own subdomain, or the account has no workers.dev subdomain;
- a bucket, index, or Worker with a planned name already exists without a successful creation receipt for this account;
- an existing index or metadata index has a different shape from the one this source needs.

To resume after a failure, fix the cause and run `npm run setup -- --apply` again. Setup keeps resources with a successful creation receipt and creates only the missing ones. A matching `wrangler.jsonc` proves no ownership. Receipts are atomically written and flushed before creation as pending intent, then after Wrangler reports success as completed creation. A crash, timeout or failed receipt write can leave a resource present with only pending intent. Setup refuses to reuse it or set a secret on an unproven Worker. Inspect the account yourself and choose fresh names, or remove only a leftover you independently verified is yours before retrying. Setup never deletes or adopts it for you. Losing the receipts also makes existing resources unproven; do not fabricate receipts to bypass that refusal.

Metadata belongs to a proven index; a missing owner secret can be set only on a proven Worker or a newly created draft. An existing `OWNER_USER_ID` is never changed. To change that secret, run `npx wrangler secret put OWNER_USER_ID` yourself.

## Deploy

Run the deploy in an interactive terminal:

```sh
npx wrangler deploy
```

With your own hostname, deploy attaches it as a custom domain. If a DNS record or another Worker's custom domain already uses that hostname, Wrangler asks before it replaces it. Answer no unless you mean to move that hostname. Without a terminal, for example in CI, Wrangler 4.154 replaces both without asking.

With a workers.dev URL, the config sets `workers_dev: true` and `preview_urls: false` and has no route. Deploy serves the Worker at its own workers.dev URL only, and changes no DNS record, route or custom domain.

Then check the public metadata:

```sh
curl <public_url>/.well-known/oauth-protected-resource/mcp
```

It returns your MCP URL as `resource` and your Clerk issuer in `authorization_servers`.

## Connect your agents

Replace the example below with the `public_url` from your settings plus `/mcp`. These commands add a connection to your existing client configuration. Run them only after you have deployed and checked your own server.

For Claude Code:

```sh
claude mcp add --transport http memory https://YOUR-DEPLOYMENT.example/mcp
```

Then use `/mcp` in Claude Code to sign in. For Codex:

```sh
codex mcp add memory --url https://YOUR-DEPLOYMENT.example/mcp
codex mcp login memory
```

Adding a connection alone does not switch ordinary memory callers or install capture.

### Headless machines

A machine without a browser uses a device token instead of OAuth sign-in. Use these steps on that machine in place of the commands above.

1. In any browser, sign in to the dashboard at `<public_url>`, open Settings (⚙) › Devices and tokens (`<public_url>/#/devices`; the old `/settings` address redirects there), and create a device with only the permissions and profiles that machine needs. The page shows the token once.
2. On the headless machine, store the token in a private file. Paste it at the hidden prompt and press Enter:

	```sh
	mkdir -p -m 700 ~/.config/agent-memory
	(umask 077; IFS= read -rs t && printf '%s' "$t" > ~/.config/agent-memory/device-token)
	```

	The file has mode 0600. Keep the token out of client configuration, command lines, logs and Git.
3. For Claude Code, add a helper that prints the request header. Claude Code runs it on each connection and reads a JSON object of headers from its output. Add the server at user scope, with the helper's absolute path:

	```sh
	cat > ~/.config/agent-memory/headers.sh <<'EOF'
	#!/bin/sh
	printf '{"Authorization":"Bearer %s"}' "$(cat "$HOME/.config/agent-memory/device-token")"
	EOF
	chmod 700 ~/.config/agent-memory/headers.sh
	claude mcp add-json memory '{"type":"http","url":"https://YOUR-DEPLOYMENT.example/mcp","headersHelper":"'"$HOME"'/.config/agent-memory/headers.sh"}' --scope user
	```

4. For Codex, add the server to `~/.codex/config.toml` with the name of an environment variable, not the token:

	```toml
	[mcp_servers.memory]
	url = "https://YOUR-DEPLOYMENT.example/mcp"
	bearer_token_env_var = "AGENT_MEMORY_TOKEN"
	```

	Start Codex with that variable read from the file:

	```sh
	AGENT_MEMORY_TOKEN="$(cat ~/.config/agent-memory/device-token)" codex
	```

To retire the machine, revoke its device in Settings. The server refuses the token on its next request.

## Optional parts

- **Embeddings off:** recall stays lexical. You can turn embeddings on later only through a fresh setup run. Setup never edits an existing config, so move the old one aside first.
- **Corpus:** Workers Paid only. The current source exports `CorpusStore`; setup with `"corpus": "on"` binds it as `CORPUS_STORE`, adds migration `v2`, and sets `CORPUS`. This is reviewed source with prior local corpus checks, not combined self-host or live acceptance. Turning it off again is not supported by setup.
- **Capture client:** still under separate verification and excluded from this archive. Setup does not install capture or change client settings. Connect to the MCP explicitly with the commands above.
- **Maintenance batch:** the runner is excluded with capture from this archive. A separately installed client keeps `batch_profiles` empty by default. The Claude batch path is opt-in: set `batch_runner` to `claude`, give both `batch_luna_model` and `batch_terra_model` explicit full Claude model IDs, and set `claude_bin` to a pinned Claude Code CLI executable. Its initial no-query gate requires no tools or MCP servers before untrusted text is sent; this is a runtime gate, not OS confinement. Current live Claude authentication and P1 acceptance remain open. This package does not install, activate or downgrade a model runtime.
- **Repo facts and the loop guard:** client settings in `~/.agent-memory/config.json`. Injection, synthesis and the loop guard are off by default; deterministic fact reports follow capture. They are source only and not verified on a live client. Before you turn one on, read [what each setting sends](#repo-facts-and-loop-guard-settings) and decide whether that fits your privacy needs.

### Repo facts and loop guard settings

A separately installed capture client reads these keys. A config without them keeps today's behaviour.

```json
{
	"inject": { "enabled": false, "max_tokens": 600, "timeout_ms": 1500 },
	"facts": { "inject": false, "profile": null, "timeout_ms": 1500, "synthesis": false, "synthesis_rates": null, "block": "off" },
	"corrections": { "enabled": false },
	"tool_context": { "enabled": false, "max_tokens": 200 },
	"loop_guard": { "enabled": false, "shadow": false }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `inject.enabled` | `false` | On each prompt, recall up to `inject.max_tokens` of matching records, lexical only, from the profile your routing rules pick for the checkout's remote and path, plus `me`, and add them to the prompt. An SSH-alias remote routes by its GitHub key too, so a `github.com/<owner>/*` rule matches it. The prompt is redacted before it is sent. A folder outside a checkout, or a checkout no rule or device default routes, adds nothing. Needs a read-scoped token in `read_token_file`. A config that still sets an invalid `inject.profile` keeps it off until you remove that field; `agent-memory doctor` says so. |
| `inject.max_tokens` | `600` | The most prompt recall adds, at most 4,000. |
| `inject.timeout_ms` | `1500` | How long a prompt waits for recall, counted from the hook's start, at most 10,000 ms. On a timeout or an error it adds nothing. `inject.profile` is no longer read; `agent-memory doctor` warns while it is set. |
| `facts.block` | `"off"` | Check each shell command against the active repo facts (3 confirming sessions) for this GitHub repo and machine. Only facts with a fix can refuse: command repairs, wrapper and argument repairs, missing environment variables, and learned facts with a fix. `"deny"` refuses a matching command, gives the fact's fix as the reason, and reports the fact as `prevented`. `"shadow"` logs the would-deny and lets the command run. `"off"` skips the check. Only a plain single command, or the first step of an `&&` chain, with a program named without a path, can be refused; a newline, a pipe, `||`, `;`, a substitution, a redirection or a path such as `./.venv/bin/pytest` lets the command run, and so does a command that already runs a learned fact's fix with all its arguments. The checkout is the one the command runs in, after any leading `cd /absolute/path`; a relative `cd` (which `CDPATH` can send elsewhere), or one with flags, `..` or `~`, lets the command run, and so does an `env` option the check does not know. A refusal needs the checkout's origin read fresh with git and a current answer from the server within 1.5 s; a cached list from the last 10 minutes only lets a command through early, and with no current answer the command runs. The log, `~/.agent-memory/facts/block/<day>.jsonl`, holds fact keys and modes, never commands. Needs the read token and a Worker with this change. |
| `corrections.enabled` | `false` | Spot a correction in a prompt, such as "no, use X" or "don't do Y", with a phrase check and no model call. Fenced code, quoted lines and tagged pasted blocks are skipped, the whole prompt is redacted first, and a prompt over 20,000 characters is skipped. The hook queues each new correction and keeps it for the session; one background uploader at a time sends the queue with the job token and keeps what failed for a retry, and every `agent-memory run`, scheduled ones too, sends what is left. The server saves it as a captured candidate in the repo's profile, linked to the repo's project when that profile has one, and queues it for the batch, which confirms or dismisses it. A resent correction always lands in the profile of its first upload. One device can save at most 100 new corrections a UTC day; the rest wait for the next day. After compaction, the session's corrections are added back as unverified excerpts, not as rules. The hook makes no network call, so it never slows or blocks the prompt. Without a job token it does nothing. Needs a Worker with this change. |
| `tool_context.enabled` | `false` | Before an edit or a shell command, recall records that match the file's name, or the command's program and a known subcommand such as `git push`, from the profile of the checkout the edit or command works in, plus `me`, and add each record at most once per session. Only that name leaves the machine, redacted, never the rest of the command. The hooks send and keep a checkout's remote without user name, password, query string or fragment. On a 1.5 s timeout or an error it adds nothing. Needs the read token. |
| `tool_context.max_tokens` | `200` | The most tool context adds per call, at most 200 (a larger value falls back to 200). Tokens are estimated as characters / 4. |
| `facts.inject` | `false` | At session start, add the checkout's brief: up to 4 injectable repo facts, a pointer to the open journal, the project's rules and preferences, your `me` preferences and rules, and recent decisions, in at most 400 tokens. Needs a read-scoped token in `read_token_file`; `agent-memory doctor` checks it. |
| `facts.profile` | `null` | No longer read since the v2 client (PR #132): the server routes by the remote and checkout path with your routing rules, and `agent-memory doctor` warns while it is set. |
| `facts.timeout_ms` | `1500` | How long session start waits for the brief, at most 10,000 ms. On a timeout it adds nothing. |
| `facts.synthesis` | `false` | Send redacted command digests to the Codex CLI on your Codex subscription to propose facts: at most 3 calls per UTC day on each machine, retries included. Keep it off until you have reviewed what it sends and accept that your Codex provider receives those digests. |
| `facts.synthesis_rates` | `null` | USD per million `input`, `cached_input` and `output` tokens. Used only to fill `cost_usd` in `~/.agent-memory/facts/synth/cost.jsonl`; without it, `cost_usd` is null. |
| `loop_guard.enabled` | `false` | Register the tool-result hooks and add one fixed note to a turn that keeps failing. No network or model call. |
| `loop_guard.shadow` | `false` | With `loop_guard.enabled`, run the rules and log each would-fire to `~/.agent-memory/loop-guard/fires.jsonl`, but print no note. The log holds hashes, rule names and counts only. |

### Capture project tagging

Each captured session is tagged with the GitHub project of the folder it ran in. The client reads the checkout's root and `origin` remote with read-only git and sends the key `github:<owner>/<repo>`, in lowercase, with SSH aliases folded to github.com through `ssh -G`. The server links the session to that project node in the routed profile, and creates the node if no node has that key. Lessons and decisions that the daily batch learns from the session take the repo name as their scope and link to the project. Keys of acceptance fixtures (`am-accept*`, `fixture*`, `dashboard-smoke`) and the `bot_hq`, `bothq` and `codex` labels are skipped. A checkout under a `fixtures` folder is skipped too.

Workspaces are optional folders that group repos:

```json
{ "capture": { "workspaces": { "work": "~/Projects/work", "oss": "~/Projects/oss" } } }
```

A session in a configured workspace also sends the workspace name. If the session has no project, for example one started at the workspace root, its lessons and decisions take the workspace name as their scope. A checkout that sits above the workspace root, such as a home-directory repo, is not treated as a project of that workspace. Names are lowercase letters, digits, `.`, `_` and `-`; roots start with `/` or `~/`.

The dashboard's Projects page and Map group records by project and workspace. You can name your projects in a project registry: in each profile, save a memory named `dashboard-project-registry` (type `reference`) whose text is JSON, and edit that memory to change it. The dashboard reads it when it loads, merges the registries of all profiles, skips any entry it cannot read, and never shows the text itself. Without a registry, the tags above and GitHub keys still place records. The shape:

```json
{ "workspaces": [{ "id": "labs", "name": "Labs", "order": 1 }],
  "owners": ["acme-corp"],
  "default_workspace": "labs",
  "repos": [{ "key": "acme-corp/widget", "name": "widget", "workspaces": ["labs"] }],
  "aliases": { "widget-app": "acme-corp/widget", "lab": "ws:labs", "old-name": "acme-corp/widget?" },
  "drop": ["tool-label"],
  "not_projects": ["acme-corp/notes"] }
```

Workspaces and owners belong to the profile that holds the record: a repo whose GitHub owner is listed there shows that profile's tag. With a registry, only its `repos` are projects; a key it does not list shows only its workspace. `aliases` map a record's scope to a repo or, with `ws:`, to a workspace; a trailing `?` marks the mapping as likely rather than certain. A `ws:` alias also applies to a session's workspace tag, so after you merge two workspaces, an alias from the old folder name to the merged workspace places records already tagged with the old name. `drop` lists scopes that never name a project.

Deploy the Worker before the client: an older Worker refuses a batch with these fields, and the client keeps such batches spooled or pending and sends them again after the Worker is upgraded. Nothing is lost, but capture stalls until then.

Deterministic fact detection follows capture and has no switch of its own: with capture installed, the client reports detector results for each completed session in a GitHub repository, whatever these settings say. Those reports hold hashes, fact keys, detector literals, injected-item outcomes, token counts and command counts, never command output or paths. The v2 server writes every statement itself. Turning `facts.synthesis` off stops only synthesis. After you change `inject.enabled`, `facts.inject`, `facts.block`, `corrections.enabled`, `tool_context.enabled` or `loop_guard.enabled`, run `agent-memory install` again. Replace every Agent Memory entry in your client settings with the hooks it prints; don't add them next to the old ones. The hooks are `UserPromptSubmit` for prompt recall and corrections, `PreToolUse` for the command check and tool context, and `SessionStart` for the brief and the corrections added back after compaction. Codex reads hooks from both `config.toml` and `hooks.json` in `$CODEX_HOME` and runs every match (the Codex hooks documentation, "Where Codex looks for hooks"), so keep Agent Memory's hooks in one of them. `agent-memory doctor` reads both files, reports each setting and any missing hook, and fails when a hook is in both.

Client support, checked on 30 Nov 2026 against the hooks documentation of both clients and the installed Claude Code 2.1.332 and codex-cli 0.172.0:

- Both clients accept a `PreToolUse` deny with a reason the agent sees, and `additionalContext`, so the command check and tool context work in both.
- Claude Code runs the `PreToolUse` hook for `Bash`, `Edit`, `MultiEdit` and `Write` (the hook's matcher). Codex reports shell commands as `Bash` and patches as `apply_patch`; the hook reads the edited file from the patch. Codex hooks have no matcher here, so the hook starts for every Codex tool call and exits at once for any other tool.
- Both clients send `SessionStart` with `source: "compact"` after compaction, so corrections are added back in both. `PreCompact` cannot add context in either client, so it is not used for this.
- Under T3 Code, Codex runs custom hooks only after hook trust; see `agent-memory doctor`.

Deploy the Worker before turning on `facts.block` or `corrections.enabled`: an older Worker refuses their requests, and the client then does nothing. Prompt recall and tool context work with an older Worker, but an SSH-alias checkout is routed by its alias until the Worker is upgraded. On the Worker, a rule that matches the remote as sent always wins; the verified GitHub key is tried only when none does, before path rules. Capture uploads still route by the remote as sent.

### Linking earlier sessions to projects

Sessions captured before project tagging have no project link. `agent-memory link-projects` adds it. It reads each session's working directory from this machine's capture state, works out the project key the way capture does, and asks the Worker to link up to 25 sessions of one checkout at a time. Each batch is one activity, so undoing it removes exactly the links that batch added. A session that already belongs to another project is left alone and counted separately.

1. Deploy the Worker first. An older Worker refuses the request and nothing is written.
2. See what would change: `agent-memory link-projects --dry-run`. It leaves the profiles unchanged; like any call, it records the device's last use. It lists, per profile and project, how many sessions would be linked, and counts the sessions it cannot link: no recorded working directory, a directory that no longer exists (such as a removed worktree), or a folder that is not a GitHub checkout. Sessions captured on another device are linked only by running the command there.
3. Export each affected profile (dashboard Settings, Backups, Export this profile).
4. Link in small stages: `agent-memory link-projects --confirm-backup --limit 25`. Run it again to continue; sessions already linked are skipped. Each batch is sent to the server, profile and profile generation its dry run named. If a run stops before a reply arrives, the next run first asks for that batch's stored receipt; a batch that never committed is sent again within what is left of `--limit` (the Worker links no more than that and reports the rest as deferred), and one whose server, profile or generation changed stays pending and is reported. A point-in-time restore can rewind a committed batch; its resend then applies it again, and the command reports it as sent again rather than as the old receipt.
5. To undo a batch, open its activity in the dashboard and choose Undo, or send owner-authenticated `POST /api/profiles/<profile>/activity/<activity id>/undo`. The command prints each batch's profile and activity id and keeps them in `~/.agent-memory/link-projects/<run>.jsonl`. A project the run created has an activity of its own; undo it after its batches if you want the project gone too.

Journals need no command: when an agent writes a journal with `save_memory` or `append_memory` and passes `repo` with a `github.com` remote, the Worker links the journal to that project if it exists. The link is part of that write, so undoing the write removes it. A remote through an SSH host alias links nothing, because the Worker cannot resolve the alias.

### Staged backfill of past sessions

`agent-memory backfill` with no options queues every transcript whose cursor is behind and that has a route. To capture a long history safely, run it in stages instead. Each stage goes through the normal capture path, and each is checked before the next one starts.

| Command | What it does |
|---|---|
| `agent-memory backfill --dry-run` | Prints counts per tier, the last stage's local check and the next stage. Writes and sends nothing. |
| `agent-memory backfill --stage` | Finishes queueing the last stage if that was cut short, or checks it, then queues the next one. Exits 1 if a session could not be queued. |
| `agent-memory backfill --verify` | Checks the last stage in the store, with the job token and the read token (`read_token_file`). Exits 0 when it passed, 3 while it is in progress and 1 on an anomaly. |

Options for `--dry-run` and `--stage`:

- `--tier repo|workspace|rest` limits a stage to one tier.
- `--max-sessions N` caps a stage's sessions. The default is 10.
- `--max-mb N` caps a stage's transcript size. The default is 25 MB, and no stage goes over it.
- `--claude-home DIR` names a Claude Code config folder. Repeat it for each account; without it, the client's own folder is used.
- `--client claude-code|codex` scans one client only.
- `--oversized` (with `--stage`) queues one transcript bigger than the cap, as a stage of its own. Without it, such transcripts are only counted (`oversized`).
- `--accept-anomalies` (with `--stage`) queues the next stage even though the last one failed its check.

**Order.** Sessions in a GitHub checkout that capture links to a project come first (`repo`). Sessions in a `capture.workspaces` folder with no project come next (`workspace`). Everything else comes last (`rest`). Within a tier, the least recently written transcript goes first. A stage never mixes tiers. Claude Code sub-agents are sessions of their own (`<session>:agent-<id>`), staged, capped and checked like the rest.

**Routing.** A backfilled session never goes to the device default:

- A session whose checkout still exists routes by its repo, as live capture does.
- A session whose checkout is gone routes by the remote recorded when it ran: in capture state, or in a Codex transcript's `session_meta`.
- Capture asks `/v1/capture` first and sends nothing until the lookup succeeds. If no routing rule picks the profile, it holds the session (`route_hold`). The same happens if the lookup is refused (403) or fails for good (400, such as `route_required`). Nothing is spooled, and the server's reason is kept.
- A hold stays through the SessionStart sweep and later backfills. The session's own live hook, or a live parent's sub-agent trigger, looks the route up again. It releases the hold only when a routing rule confirms the profile.
- The profile the rule picks is pinned on every upload and lookup of the session's new ranges.
- Every staged session goes where the server already holds it, since another device may have captured it. Before a stage is queued, the read token is asked which profiles hold each session, and the ranges' pins are counted too. A session is pinned to the one profile found. If its placement cannot be settled, it is left out of the stage and reported. That happens when two profiles hold it, or when the read token cannot read every profile captures can go to.
- Sessions with no route (checkout gone, no recorded remote, or held) are counted and never queued.

**What a stage skips:**

- Sessions already captured and consolidated.
- Sessions with a trigger already queued.
- Transcripts written in the last 2 hours. Their own hooks capture them.
- Sessions with no route.
- Transcripts bigger than the stage cap, unless `--oversized`.
- Sessions with a refused range (#140). See [Retrying refused captures](#retrying-refused-captures).
- Sessions with a stuck range. The capture sweep retries those.

**The check.** Each session in the last stage must be:

- Captured: its cursor covers the transcript.
- Consolidated: every range is acknowledged.
- Tagged: it has the same project as when it was queued. The check names why a session has no project, for example `no_git_remote` or `cwd_missing`.
- Stored: every range of the session is consolidated in the one intended profile (the stage's resolved placement, else the profile capture pinned). The job token reads this from `/v1/capture`. The session must also be held there with the expected project link, read with the read token from `POST /v1/capture/sessions`. A Worker older than this change has no such route, so every stage fails its check until the Worker is deployed.

A session whose trigger is still queued, or that the server could not be asked about just now, is in progress. Anything else is an anomaly, and `--stage` refuses to queue more until you fix it or pass `--accept-anomalies`. The dry run's counts are local: `done` there does not prove a stored link.

**State.** Each stage's manifest is published whole as a new file, `~/.agent-memory/backfill/stage-NNNN.json`, holding session ids, transcript paths, working folders, recorded remotes (with any credentials removed) and resolved profiles. `stage-NNNN.queued` marks that every session was queued. Manifests are never overwritten or deleted. Backfill never edits capture state by hand or removes a transcript.

**Running the stages.** Deploy the Worker first. Then run the first stage attended:

```sh
agent-memory backfill --dry-run --claude-home ~/.claude
agent-memory backfill --stage --claude-home ~/.claude
agent-memory run
agent-memory backfill --verify
```

Then run the same three commands on a schedule:

```sh
agent-memory backfill --stage --claude-home ~/.claude; agent-memory run; agent-memory backfill --verify
```

To catch up faster, `agent-memory run --concurrency N` (or `--concurrency=N`) consolidates up to N queued sessions at once (1 to 8, default 1), each with its own model call. Runs that hooks start handle one session at a time.

A stage that is still in progress queues nothing, so a repeated run is safe. After an anomaly, `--stage` and `--verify` exit 1 and the backfill stops advancing until you act. When nothing is left to queue, `--stage` says so.

### Retrying refused captures

When the server refuses a capture with HTTP 403, the client marks the range refused and keeps no text for it. It also keeps the server's short reason, such as `forbidden: this caller may not use profile 'personal'`, in the session's state file. Tokens are never kept. Every range also records the SHA-256 of its exact bytes.

Once the cause is fixed, for example with a device token that may write to the profile, re-capture those ranges from their transcripts:

| Command | What it does |
|---|---|
| `agent-memory run --retry-refused --dry-run` | Lists the sessions with refused ranges, grouped by route, the ones it would skip, and how many ranges have no byte hash. Local only. |
| `agent-memory run --retry-refused --dry-run --routes` | Also works out each session's target profile with the server's reads, or why it would stop. Stores nothing. |
| `agent-memory run --retry-refused [--max-sessions N]` | Retries up to N sessions (default 10), then runs the normal capture and learning. |
| `agent-memory run --retry-refused --session ID --profile P` | Retries one session into an explicit profile. |
| `--accept-unverified-bytes` | Also retries ranges recorded before byte hashes existed. Their bytes can be checked only by the 4 KB prefix and the line edges. It never covers a range whose recorded hash no longer matches. |

How a retry works:

1. It takes the same lock as any run, and first queues again any retry that was prepared but lost its trigger.
2. It takes sessions in rotation: never tried first, then the oldest last attempt. A session refused again does not block the rest.
3. It picks one target profile before writing anything:
   - The route comes from `/v1/capture` with the job token: the explicit profile, or a routing rule's profile, never the device default. A 400 stops the session.
   - The session's placement comes from the read token (`POST /v1/capture/sessions`): every profile it may read that holds the session, plus the profiles pinned on its accepted ranges.
   - One such profile is the target. Two stop the session as ambiguous.
   - It also stops when an earlier placement cannot be ruled out: whenever the read token cannot read every profile captures can go to. A refused range proves nothing, because its heuristic digest may have landed before the 403.
   - With no placement, a profile named in the original refusal is the target.
   - An explicit profile that disagrees with this evidence stops the session.
4. It reads the transcript once, then checks it:
   - the prefix still matches
   - each range sits on line edges
   - each range's recorded byte hash still matches
5. From those same bytes it rebuilds the text under the same range id, pinned to the target on every upload and lookup.
6. Ranges the target already holds are adopted, and the cursor advance is saved with them.
7. The drain consolidates only the prepared ranges and reconciles the cursor. A new tail of the transcript is left to ordinary capture. `digested_to` never moves.
8. A range refused again, stopped, or whose bytes changed stays refused, with the attempt recorded, and can be retried later.

The command exits 0 only when every range it attempted ended consolidated. A range rejected for changed bytes counts against it.

A session whose working folder is gone and whose remote was never recorded has no route to check. The dry run lists it with the folder it ran in. Retry it only with `--session ID --profile P`, after you confirm the profile.

### Readable rewrites (local trial)

The dashboard can show a plain-English rewrite of long entry text, written by `gpt-6-luna` on your ChatGPT plan. It is off unless one of the settings below is set, and it is meant for a local `wrangler dev` run. Nothing goes into `wrangler.jsonc`. With it on, a **Plain English** switch appears above each page. Turn it on, and each long text in view (a block with a **Show more** button, or a journal entry, summary or description of 160 or more characters) is rewritten, a few cards per request, with a loader on each card until its rewrite arrives. The rewrite is labelled **AI rewrite**, and **Show original** switches back. Navigating away cancels the rewrites still running. Rewrites are cached in the Worker, one per text, for every device.

Two backends generate rewrites:

| Setting | Backend |
|---|---|
| `READABLE_REWRITER_URL` and `READABLE_REWRITER_TOKEN` | The rewriter service, `local/rewriter.mjs` in the source repository (not in this archive; it uses the capture client's confined runner). It runs `codex exec -m gpt-6-luna` at low effort on a machine signed in to Codex with ChatGPT. Takes precedence when set. |
| `READABLE_REWRITES=chatgpt-local` | Sign in with ChatGPT from the Worker itself, the open flow for locally hosted apps. Its callback must be `http://127.0.0.1:<port>/auth/callback`, so it works only on a local run. |

Try it locally:

1. Production Clerk refuses a `127.0.0.1` origin, so use your Clerk application's development instance. Create a user there, for example `you+clerk_test@example.com`, which signs in with the fixed development code `424242`. Copy the instance's publishable key (`pk_test_…`) and Frontend API URL, and the user's id.
2. Start the rewriter. It reads its token from `REWRITER_TOKEN_FILE` (default `~/.agent-memory/rewriter-token`, at least 32 characters) and listens on `127.0.0.1:8790` (`REWRITER_PORT` changes the port):

	```sh
	(umask 077; openssl rand -hex 32 > ~/.agent-memory/rewriter-token)
	node local/rewriter.mjs
	```

	It answers `POST /v1/rewrite` with `Authorization: Bearer <token>` and `{"texts": [{"id": 1, "text": "…"}]}`, at most 24 texts of at most 20,000 characters each. It splits a request into chunks of 4 texts and runs up to 3 chunks at once, then answers once. Requests run side by side, with at most 6 Codex runs at once across all of them, and at most 200 texts per rolling hour (429 beyond). At most 16 requests wait or run; more get 503 with `retry-after`. A queued batch whose caller hung up, or that waited more than 90 seconds (the Worker's timeout), is dropped before it reaches Codex. A caller that hangs up while its request runs stops all of that request's Codex runs. The rewriter's Codex config is lean: Codex's own base instructions, its permissions, apps, collaboration, skills and environment blocks, reasoning summaries, the sleep and user-input tools are all off, at low verbosity and low reasoning effort. A call sends about 3,800 input tokens instead of 11,800, with the same confinement. It never takes a prompt from the caller. It starts only when the confined Codex runner passes its checks, on macOS or Linux.
3. Write `.dev.vars` in the source directory. Git ignores it. Its values override `wrangler.jsonc`:

	```sh
	OWNER_USER_ID=user_…             # the development-instance user
	CLERK_ISSUER=https://<dev instance>.clerk.accounts.dev
	CLERK_FRONTEND_API=https://<dev instance>.clerk.accounts.dev
	CLERK_PUBLISHABLE_KEY=pk_test_…
	DASHBOARD_ORIGIN=http://127.0.0.1:8787
	RESOURCE_URL=http://127.0.0.1:8787/mcp
	EMBEDDINGS=off
	CORPUS=off
	IMPORT_PROFILES=
	READABLE_REWRITES=chatgpt-local
	READABLE_REWRITER_URL=http://127.0.0.1:8790/v1/rewrite
	READABLE_REWRITER_TOKEN=<the rewriter token>
	```

	`EMBEDDINGS=off` keeps the remote Workers AI binding unused. Vectorize has no local mode, so local records never reach your index. Durable Objects and R2 stay in `.wrangler/state`.
4. Start the Worker on the loopback address. `--local-upstream` keeps the request host as `127.0.0.1`, not your production route:

	```sh
	npx wrangler dev --ip 127.0.0.1 --port 8787 --local-upstream 127.0.0.1:8787
	```

5. Open `http://127.0.0.1:8787`, not `localhost`. Sign in as the development user and turn on **Plain English**. The local store starts empty. Add records with the dashboard's Write page, or with MCP calls to `http://127.0.0.1:8787/mcp` using a device token from Settings › Devices.

To try Sign in with ChatGPT, remove both `READABLE_REWRITER_*` lines, restart `wrangler dev`, and choose **Connect ChatGPT**. The Worker keeps the ChatGPT tokens in its own storage, never in the browser, and **Disconnect ChatGPT** deletes them. Tokens and cached rewrites are not included in backups. When your plan limit is reached, rewrites pause and the page links to ChatGPT usage. A hosted dashboard cannot use this flow; it needs OpenAI's partner sign-in.

For a hosted Worker, run the rewriter on an always-on machine behind a tunnel to `http://127.0.0.1:8790`. Set `READABLE_REWRITER_URL=https://rewriter.<your domain>/v1/rewrite` and set the token with `npx wrangler secret put READABLE_REWRITER_TOKEN`.

On Linux, `codex sandbox` uses bubblewrap and seccomp. The runner writes a Linux deny list into its throwaway Codex config: other users' homes, `/root`, the temp roots, `/mnt`, `/media`, `/run/user`, and every entry of your home except the one that holds the Codex install (for example `~/.nvm`), because the sandbox helper runs Codex's own binary inside the sandbox. Install `bubblewrap` first (`sudo apt install bubblewrap`); a Debian host such as a Raspberry Pi needs it, and without it Codex falls back to its bundled copy. Keep `curl` at `/usr/bin/curl` for the network probe. Under seccomp, curl cannot open a socket at all and reports only `curl: (7) Failed to connect`, which the runner accepts on Linux as the network denial. User namespaces must be allowed. Check the runner before you start the service; it prints `true null` when every probe passes, or `false` and the failing check:

```sh
cd /path/to/agent-memory
node --input-type=module -e 'import { confinedRunner } from "./local/agent-memory.mjs"; const r = await confinedRunner(); console.log(r.available, r.reason ?? null); r.cleanup?.()'
```

To keep the rewriter running on a Linux machine, save this as `~/.config/systemd/user/agent-memory-rewriter.service`, with the Node path and source directory changed to yours:

```ini
[Unit]
Description=Agent Memory rewriter

[Service]
WorkingDirectory=%h/agent-memory
Environment=PATH=%h/.nvm/versions/node/v24.19.0/bin:/usr/local/bin:/usr/bin:/bin
Environment=REWRITER_TOKEN_FILE=%h/.agent-memory/rewriter-token
ExecStart=%h/.nvm/versions/node/v24.19.0/bin/node local/rewriter.mjs
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```

`PATH` must reach `codex`, and the restart delay covers a start before the network is up, since the runner checks the network first. Enable it, and let it run without a login session:

```sh
systemctl --user daemon-reload
systemctl --user enable --now agent-memory-rewriter
sudo loginctl enable-linger "$USER"
journalctl --user -u agent-memory-rewriter -f
```

## Profile backups and restore

Encrypted exports of profiles and account state keep up to two complete exports per store. Restore into a fresh profile generation is implemented through the owner-only backup and recovery HTTP API. Account-state restore is also implemented in source. List account exports with owner-authenticated `GET /api/account/exports`, then begin with `POST /api/account/restore` and `{"export":"<export id>"}` or `{"export":"latest"}`. Use `GET /api/recovery` for status and `POST /api/recovery/step`, `/api/recovery/open` or `/api/recovery/abort` to advance, reopen or roll back. The permanent R2 generation ledger and wipe refusals remain authoritative; unresolved recovery stays closed until abort reapplies the pre-restore checkpoint. A successful account restore disables every device token, so the owner must reissue needed tokens. Full current combined and actual-dataset account restore checks remain pending. Point-in-time profile restore and corpus recovery are implemented in source. Actual point-in-time restore and corpus recovery acceptance remain open. The recovery dashboard and scratch restore drill are implemented in source; actual point-in-time, drill and browser acceptance remain open.

Setup does not generate a backup key or enable a schedule. Before using backups, generate a unique random key of at least 32 characters and retain an offline copy in your password manager. After deploying your Worker, set it through Wrangler's interactive secret prompt:

```sh
npx wrangler secret put BACKUP_KEY
```

Keep the key out of settings, Wrangler variables, command-line arguments and Git. Losing it makes encrypted exports unreadable.

After the secret is configured, enable nightly exports by adding `"triggers": { "crons": ["17 3 * * *"] }` to your generated `wrangler.jsonc`, keeping its other fields, and deploy again. This runs at 03:17 UTC. The shipped example and setup-generated configuration leave the schedule off until you configure the key.

Without a key, exports fail closed. Restores require the same schema version and keep the account closed until reconciliation succeeds; unresolved transfers require owner intervention. Profile and Account exports pause writes during export. Corpus export uses resumable keyset pages and a change journal while writes continue, with a fallback write fence that expires within 30 seconds if catch-up falls behind. These local checks do not establish complete disaster-recovery readiness.

## Packaging from the source repository

Maintainers create the self-host archive with:

```sh
npm run pack:self-host -- /absolute/existing/output-directory
```

The command stages a new private (0700) directory under the output directory and prints the tarball path. Every packaged file has mode 0644, whatever the maintainer's umask or source file modes. It leaves the staged source for review. It never changes the source README, ordinary client configuration or Wrangler config. Raw `npm pack` in the source repository refuses with this command's instructions.

The archive contains the current Worker `src/`, the replay player `local/replay-player.js` that the dashboard embeds, `local/setup.mjs`, the corpus uploader `local/corpus-cli.mjs` with its helper modules `local/corpus-git.mjs`, `local/corpus-judgment.mjs`, `local/corpus-refresh.mjs`, `local/corpus-scan.mjs` and `local/corpus-upload.mjs`, `wrangler.example.jsonc`, this guide at both `README.md` and `docs/self-host.md`, `package.json`, and `npm-shrinkwrap.json`. The guide is self-contained. It does not link to architecture, manifest or verification files omitted from the archive. Capture, migration tools, tests, research, account settings, setup receipts, credentials, and the maintainer's Wrangler config are excluded. The packaged scripts expose only setup. `"private": true` stays set; publication, licensing and a release version require separate review.
