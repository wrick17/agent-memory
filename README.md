# Agent Memory

A shared memory for your coding agents. Claude Code and Codex save decisions, rules and context here, recall them in any session on any machine, and get a short brief at the start of each session. You stop explaining the same things twice.

It runs on your own Cloudflare account, with sign-in through your own Clerk application. Each deployment serves one owner; it is not a shared service.

## What it does

- **One memory for all your agents.** Claude Code and Codex connect over MCP. Desktop clients sign in through Clerk; headless machines use a revocable device token.
- **Separate profiles.** `work`, `personal` and `me` never share a database. The agent picks the profile; storage never guesses from the content. Recall reads the chosen profile plus `me`. Without a profile, a routing rule or the device default picks it (an OAuth machine names its device with an `X-Agent-Memory-Device` header in its MCP config); otherwise recall reads only `me` and its reply carries a `notice` naming the profiles to pass.
- **Linked knowledge.** Decisions carry their reasons and evidence, and records link to projects, people and work items. Agents can ask why something was decided, follow a path between records or read a timeline.
- **Search that works without AI.** Recall uses exact names and full-text search. Semantic search with Workers AI is optional.
- **Learning from every session.** The local client turns each finished session into a short redacted digest, with Claude Code sub-agents captured as their own sessions. A batch on each capture run reads the digests and records lessons, decisions and preferences. Full transcripts never leave your machine.
- **Sessions tagged by project.** Each captured session links to the GitHub project of the folder it ran in, and to an optional workspace. Lessons and decisions learned from the session inherit that project. Owners with `_`, such as Enterprise Managed User logins, are supported. A journal written through MCP with the agent's GitHub `repo` remote links to that project when it exists, and `agent-memory link-projects` links sessions captured before tagging, in undoable batches. See [capture project tagging](docs/self-host.md#capture-project-tagging) and [linking earlier sessions](docs/self-host.md#linking-earlier-sessions-to-projects).
- **Guidance while agents work.** Each session starts with a brief of at most 400 tokens: repo facts, the open journal, project rules and decisions, and your `me` preferences. Optional hooks also add matching records to each prompt, routed by the repo, and up to 200 tokens of records about the file or command before an edit or a shell command. The loop guard adds one short note when a turn keeps failing the same way.
- **Corrections saved as you make them (optional).** A correction in a prompt, such as "no, use X", is saved at once as a candidate for the batch to review, and is added back after compaction.
- **Repo facts.** The client spots repeatable command failures in a GitHub repo, such as a missing tool or a command that needs a wrapper. A fact becomes active after 3 confirming sessions and retires on a contradiction. Optionally, a shell command that matches an active fact is refused with the fact's fix as the reason.
- **A dashboard.** Browse memories, learnings, journals and projects, and see how they connect on the Map, at `/app`. Memories, Learnings and Journals filter by any mix of types and origins, and the filters stay in the page address. Projects has Work and Personal sections with standalone workspace cards; a project's page lists all its journals, memories and learnings in tabs and opens each one beside the list. Owner tools, devices included, sit behind the Settings gear (`/settings` redirects there).
- **Plain-English rewrites (optional, off by default).** A Plain English switch on the dashboard replaces long entries, summaries and descriptions with a short rewrite from `gpt-6-luna` on your ChatGPT plan, with Show original to switch back. Rewrites come from a small rewriter service you run, such as on a Raspberry Pi, and are cached once per text. See [readable rewrites](docs/self-host.md#readable-rewrites-local-trial).
- **Backups and recovery.** A nightly job writes encrypted exports to your own R2 bucket and keeps the two newest. Profiles and account state can be restored.
- **Careful cleanup.** Server housekeeping is rule-based and runs no model. The background batch never changes stated rules, pinned records or `me`, and every change can be undone.

The brief, prompt recall, the command check, prompt corrections, tool context, fact synthesis and the loop guard are off in a new client. Turn them on with `facts.inject`, `inject.enabled`, `facts.block`, `corrections.enabled`, `tool_context.enabled`, `facts.synthesis` and `loop_guard.enabled`; see [repo facts and loop guard settings](docs/self-host.md#repo-facts-and-loop-guard-settings).

## Architecture

![Agent Memory architecture: agents and the local client on your machine talk to one Cloudflare Worker, which stores data in per-profile SQLite Durable Objects, backs up to R2 and checks sign-in with your Clerk app.](docs/architecture.svg)

### The learning loop

1. **Capture.** When a session stops or ends, the client hooks redact the transcript into a short digest and upload it. The full transcript stays local. Past sessions are captured the same way with `agent-memory backfill --stage`, a few at a time.
2. **Detect.** In a GitHub checkout, the client also sends a repo-fact report: hashes, fact keys and outcomes, never command output or paths.
3. **Learn.** The server queues review items from digests and housekeeping rules. A capture run handles due captures before each lease and keeps leasing up to 40 open items per profile while leases settle items. Items the model leaves unanswered run again in smaller prompts within the lease. The batch judges each one locally with `codex exec`, and sends back lessons, decisions and preference updates.
4. **Guide.** At the next session start, the Worker builds the brief from the repo's profile and `me`. The client injects it into the agent's context. With the optional hooks on, each prompt and each edit or shell command also gets matching records, a command that repeats a known failure is refused with its fix, and corrections in prompts are saved at once for the batch.
5. **Measure.** `GET /api/profiles/:p/goal-metrics` reports repeat corrections, guided sessions, guidance followed and cost per session, per repo and week. `GET /api/profiles/:p/batch` shows the learning queue for the owner: review items per state (open, leased, done, dismissed, stuck), plus how many settled in the last hour and the last 24 hours. It returns counts only.

### Components

| Part | Where | Role |
|---|---|---|
| Worker | Cloudflare | Serves MCP, the REST API, the dashboard and Settings. Checks Clerk tokens with Clerk's public keys and needs no Clerk secret. |
| Profile store | Durable Object per profile | Memories, revisions, journals, the graph, sessions and repo facts, in SQLite. |
| Account store | Durable Object | Devices, routing rules and the profile list. |
| R2 | Cloudflare | Nightly encrypted exports and the identity ledger. |
| Vectorize and Workers AI | Cloudflare, optional | Semantic recall. Lexical recall works without them. |
| `agent-memory` client | Each machine | Hooks for capture, the brief and the loop guard; local replay; `doctor` and `status`. |
| Batch | Each machine | Runs after a session ends or on a schedule, while review items wait. Turns leased review items into lessons, decisions and preferences with your Codex CLI. |

The full design is in [architecture](docs/architecture.md).

## Deploy your own

**You need:**

- Node 24.
- A Cloudflare account, ideally on Workers Paid, with your own domain's zone or the account's workers.dev subdomain.
- A Wrangler login for that account (`npx wrangler login`, or `CLOUDFLARE_API_TOKEN`). Setup never logs in for you.
- A Clerk production instance on your domain, with sign-ups closed, OAuth (CIMD and PKCE) turned on, and the `memory` scope. The [self-host guide](docs/self-host.md#create-the-clerk-application) lists every setting.

**Steps:**

1. Build the self-host package. The command prints the archive path.

	```sh
	npm ci
	npm run pack:self-host -- /absolute/existing/output-directory
	```

2. Unpack it into a new directory outside this repository, and install:

	```sh
	mkdir my-agent-memory
	tar -xzf /path/to/agent-memory-0.0.0.tgz -C my-agent-memory
	cd my-agent-memory/package
	npm ci --include=dev
	```

3. Write `agent-memory.setup.json` with your account id, Worker name, URL, Clerk issuer and publishable key, and routing rules. See [the settings](docs/self-host.md#write-the-settings).
4. Preview the plan, then apply it. Apply asks for your Clerk user id and stores it only as a Worker secret.

	```sh
	npm run setup
	npm run setup -- --apply
	```

5. Deploy, then check the public metadata:

	```sh
	npx wrangler deploy
	curl <your-url>/.well-known/oauth-protected-resource/mcp
	```

Setup creates only what it plans: the Worker config, an R2 bucket and, with semantic search on, a Vectorize index. It refuses to overwrite an existing deployment. Backups stay off until you set a backup key; see [backups and restore](docs/self-host.md#profile-backups-and-restore).

## Connect a client

Replace `https://YOUR-DEPLOYMENT.example/mcp` with your deployment's URL.

For Claude Code, add the server, then run `/mcp` in Claude Code to sign in:

```sh
claude mcp add --transport http memory https://YOUR-DEPLOYMENT.example/mcp
```

For Codex:

```sh
codex mcp add memory --url https://YOUR-DEPLOYMENT.example/mcp
codex mcp login memory
```

For a machine without a browser, see [headless machines](docs/self-host.md#headless-machines). Codex runs the capture hooks only after you trust them once in Codex; `agent-memory doctor` reports `codex_hook_trust` until then.

## Install or update the client

The `agent-memory` client runs the hooks and the batch on each machine. It needs Node 24 or newer, and no clone. This command installs or updates it from the latest release:

<details>
<summary>Install or update the client</summary>

```sh
node --input-type=module -e '
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const name = "agent-memory-install.mjs";
const hosts = ["github.com", "release-assets.githubusercontent.com"];
async function get(file) {
  let url = new URL(`https://github.com/wrick17/agent-memory/releases/latest/download/${file}`);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" || !hosts.includes(url.host)) throw new Error(`refusing ${url.origin}`);
    const res = await fetch(url, { redirect: "manual" });
    if (res.status < 300 || res.status > 399) {
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    }
    url = new URL(res.headers.get("location"), url);
  }
  throw new Error("too many redirects");
}
try {
  const asset = await get(name);
  const expected = `${createHash("sha256").update(asset).digest("hex")}  ${name}\n`;
  if ((await get(`${name}.sha256`)).toString() !== expected) throw new Error("checksum mismatch");
  const dir = mkdtempSync(join(tmpdir(), "agent-memory-"));
  try {
    writeFileSync(join(dir, name), asset, { mode: 0o600 });
    process.exitCode = spawnSync(process.execPath, [join(dir, name), "install"], { stdio: "inherit" }).status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} catch (error) {
  console.error(`agent-memory: ${error.message}; nothing installed`);
  process.exitCode = 1;
}
'
```

</details>

- It downloads over HTTPS from `github.com` and `release-assets.githubusercontent.com` only, and refuses any redirect elsewhere.
- It runs the installer only when `agent-memory-install.mjs.sha256` is exactly one line: the file's SHA-256, two spaces, `agent-memory-install.mjs`. Anything else stops it.
- It writes the file to a private temporary folder and deletes the folder afterwards.

The release is one portable file because the client needs only Node. `install` writes `config.json` only on the first run, so updates keep your config, tokens and local state. A new config points at `https://memory.wrick17.com`; set `server` to your deployment. `install` prints the Claude Code and Codex hooks to add. On macOS it also writes the daily batch job's plist and prints the `launchctl bootstrap` command. It never edits client settings or loads the job.

### Cut a release

Tag a `master` commit only after its CI passed. The release workflow refuses tags that aren't `vX.Y.Z` on `master`, test-installs the asset, then publishes it.

```sh
git switch master && git pull --ff-only
gh run list --workflow ci.yml --commit "$(git rev-parse HEAD)" --json conclusion --jq '.[0].conclusion'   # must print success
git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z
```

## Privacy

- Automatic capture uploads only short, redacted digests, never the full transcript. A digest can contain short excerpts. What an agent saves on purpose is stored as written.
- `agent-memory replay --list` and `agent-memory replay --session ID` open a viewer on 127.0.0.1 only, behind a private token, and upload nothing.
- Repo-fact reports carry hashes, fact keys, short detector literals, outcomes and token counts, never command output or paths.
- Fact synthesis (`facts.synthesis`) and the batch send redacted digests to the Codex CLI on your own Codex subscription.
- The server never calls GitHub or Jira and holds no credentials for them.

## Learn more

- [Self-host guide](docs/self-host.md): every setup step, setting and option.
- [Architecture](docs/architecture.md): the design and its decisions.
- [Feature manifest](docs/feature-manifest.md): what is built, tested and released.
- Development: run `npm ci`, then `npm run check`.
