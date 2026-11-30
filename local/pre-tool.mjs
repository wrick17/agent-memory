// PreToolUse for shell and edit calls, Claude Code and Codex: the repo-fact command check (#177, facts.block) and matching memories
// before an edit or a command (#179, tool_context.enabled). Both are off by default and fail open: on any error, a missing read token
// or the deadline the hook prints nothing and the call goes ahead. Shell calls are tool_name Bash on both clients; edits are Claude
// Code's Edit, MultiEdit and Write and Codex's apply_patch (tool_input.command holds the patch). Both clients accept
// permissionDecision "deny" with permissionDecisionReason, and additionalContext, on PreToolUse (Claude Code 2.1.332, codex-cli 0.172.0).
// A deny is printed as soon as the check finds it, without waiting for tool context. Only the command's program and a known
// subcommand, or the edited file's basename, leave the machine for recall; the full command is matched against facts locally.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { home, PATCH_HEADER, readServer } from "./agent-memory.mjs";
import { firstStep, parseCommand, wouldRepeat } from "./facts-detect.mjs";

const CLIENTS = new Set(["claude-code", "codex"]);
/** The hook's own deadline; install gives the client timeout a second more. */
export const PRE_TOOL = Object.freeze({ timeout_ms: 1500 });
/** How long a checkout's active facts are reused before the hook asks again; a failed read is cached as none for the same time. */
const FACTS_TTL_MS = 10 * 60_000;
const EDITS = new Set(["Edit", "MultiEdit", "Write", "apply_patch"]);
const SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");

// Programs whose first plain word is a subcommand worth recalling on ("git push", "npm test"); any other program sends its name only.
const SUBCOMMANDS = new Set(["git", "gh", "npm", "pnpm", "yarn", "bun", "deno", "uv", "pip", "pip3", "poetry", "cargo", "go", "docker", "kubectl", "helm", "terraform",
	"wrangler", "brew", "make", "just", "mvn", "gradle", "dotnet", "rustup", "nx", "turbo", "vitest", "jest", "pytest", "codex", "claude", "agent-memory"]);
const PROG = /^[a-z0-9_][a-z0-9_.+-]{0,39}$/, SUB = /^[a-z][a-z0-9:_-]{0,30}$/;

/**
 * The recall keyword for a shell command: its program and, for a program in SUBCOMMANDS, a plain lowercase subcommand. Nothing else of
 * the command (arguments, paths, URLs, values) is ever sent. Null when the program is not a plain name.
 */
export function commandKeyword(command) {
	const s = command ? firstStep(command) : null, prog = s?.prog, sub = s?.args[0];
	if (!prog || !PROG.test(prog)) return null;
	return sub && SUBCOMMANDS.has(prog) && SUB.test(sub) ? `${prog} ${sub}` : prog;
}

/**
 * The shell script exactly as the tool will run it, never whitespace-folded: `command` (or `cmd`) as a string, a `[shell, -c, script]`
 * array's script, or another array whose words hold no whitespace, joined. Null for anything else.
 */
function rawCommand(input) {
	const cmd = input && typeof input === "object" && !Array.isArray(input) ? input.command ?? input.cmd : undefined;
	if (typeof cmd === "string") return cmd;
	if (!Array.isArray(cmd) || !cmd.every((w) => typeof w === "string")) return null;
	if (cmd.length === 3 && /^-l?c$/.test(cmd[1])) return cmd[2];
	return cmd.some((w) => /\s/.test(w)) ? null : cmd.join(" ");
}

/**
 * What a PreToolUse call is about: a shell command (its raw script, kept local; parsed once, with the directory it runs in; and its
 * recall keyword) or a file edit (its path and basename). Null for any other tool or an input without one.
 * @param {any} h the parsed hook input
 * @returns {{ kind: "shell", command: string, parsed: object | null, keyword: string | null } | { kind: "edit", file: string, keyword: string } | null}
 */
export function toolTarget(h) {
	const tool = h?.tool_name, input = h?.tool_input;
	if (tool === "Bash") {
		const command = rawCommand(input);
		if (!command) return null;
		const parsed = parseCommand(command, callDir(h));
		return { kind: "shell", command, parsed, keyword: commandKeyword(parsed) };
	}
	if (!EDITS.has(tool)) return null;
	let file = typeof input?.file_path === "string" ? input.file_path : null;
	if (!file && tool === "apply_patch") {
		const text = typeof input === "string" ? input : typeof input?.command === "string" ? input.command : typeof input?.input === "string" ? input.input : "";
		file = [...text.matchAll(PATCH_HEADER)][0]?.[1]?.trim() ?? null;
	}
	const base = file ? path.basename(file) : "";
	return base ? { kind: "edit", file, keyword: base.slice(0, 200) } : null;
}

// ---------- background writes ----------

const fsp = fs.promises;
const later = [];
/** Starts a write off the decision path (logs, receipts, the facts cache, pruning); a failure is ignored. */
const background = (f) => { later.push(Promise.resolve().then(f).catch(() => {})); };
/** Resolves when the background writes have settled; the CLI waits for it after printing the reply, within its hard exit time. */
export const settled = () => Promise.allSettled(later);
const appendPrivate = async (file, line) => { await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await fsp.appendFile(file, line, { mode: 0o600 }); };
const writeFilePrivate = async (file, data) => {
	await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fsp.writeFile(tmp, data, { mode: 0o600 });
	await fsp.rename(tmp, file);
};

// ---------- #177 repo-fact command check ----------

/** One log line (fact key, mode and time only; never the command) in facts/block/<day>.jsonl. */
const logBlock = (mode, factKey) => background(() => appendPrivate(path.join(home(), "facts", "block", `${new Date().toISOString().slice(0, 10)}.jsonl`),
	`${JSON.stringify({ at: new Date().toISOString(), mode, fact_key: factKey })}\n`));

const cacheFile = (checkout) => path.join(home(), "facts", "block", "cache", `${checkout.id}.json`);
const factsOf = (reply) => (Array.isArray(reply?.facts) ? reply.facts : []).filter((f) => typeof f?.fact_key === "string" && /^[0-9a-f]{16}$/.test(f.fact_key) && typeof f.statement === "string");

/** The checkout's facts as last read, when at most FACTS_TTL_MS old: only a pre-screen that lets a call go ahead, never a reason to refuse. */
async function cachedFacts(checkout) {
	try {
		const c = JSON.parse(await fsp.readFile(cacheFile(checkout), "utf8"));
		return c?.key === checkout.key && Date.now() - Date.parse(c.at) < FACTS_TTL_MS && Array.isArray(c.facts) ? c.facts : null;
	} catch { return null; }
}

/**
 * A current read of the checkout's active facts (POST /v1/facts mode block, read token) within the deadline: { profile, facts }, or null
 * on any failure, refusal or timeout. Only this answer can refuse a command; it also refreshes the pre-screen cache in the background.
 */
async function currentFacts(checkout, { config, deadline, read }) {
	try {
		const { machineId } = await import("./facts.mjs");
		const reply = await (read ?? readServer(config)).facts({ repo: { remote: checkout.remote, path: checkout.path }, repo_key: checkout.key, machine: machineId(home()), mode: "block" },
			{ timeoutMs: Math.max(1, deadline - Date.now()) });
		if (Date.now() > deadline || typeof reply?.profile !== "string") return null;
		const out = { profile: reply.profile, facts: factsOf(reply) };
		background(() => writeFilePrivate(cacheFile(checkout), JSON.stringify({ key: checkout.key, at: new Date().toISOString(), facts: out.facts })));
		return out;
	} catch { return null; }
}

/**
 * Notes a refused fact for the session's report, so it counts as `prevented`: one line in facts/denied/<session>.jsonl with the checkout
 * (pair), the routed profile and the fact. facts-client.mjs builds the session's report partitions from these too.
 */
async function noteDenied(client, session, profile, checkout, f) {
	const { factsPath, refName, routedProfile, sessionRef } = await import("./facts.mjs");
	if (!routedProfile(profile)) return;
	await appendPrivate(factsPath(home(), "denied", `${refName(sessionRef(client, session))}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), profile,
		pair: { id: checkout.id, remote: checkout.remote, path: checkout.path, key: checkout.key }, fact: { kind: "fact", fact_key: f.fact_key, detector: f.detector, literal: f.literal,
			...(f.signature ? { signature: f.signature } : {}) } })}\n`);
}

/** The directory the shell call starts in: Codex's tool_input.workdir when it is absolute, else the hook's cwd. */
const callDir = (h) => (typeof h?.tool_input?.workdir === "string" && path.isAbsolute(h.tool_input.workdir) ? h.tool_input.workdir : h?.cwd);

/**
 * #177: the repo-fact check for a shell command. The command is read once (parseCommand: only a plain single step, or the first step
 * of an `&&` chain, can match) and its directory is the call's start directory plus any leading `cd` (facts.mjs runDir); an ambiguous
 * command or directory is never refused. A deny needs a current answer from the server within the deadline: the cached facts only let
 * a call through early. With facts.block "deny", resolves to { reason } and notes the fact for the session's report; with "shadow",
 * logs the would-deny and resolves to null.
 * @param {"claude-code" | "codex"} client @param {any} h @param {{ kind: "shell", command: string }} target
 * @param {{ config: object, deadline: number, signal: AbortSignal, read?: object }} o
 * @returns {Promise<{ reason: string } | null>}
 */
export async function factsCheck(client, h, target, o) {
	const mode = o.config?.facts?.block;
	if (mode !== "deny" && mode !== "shadow") return null;
	// One parse gives both the step to match and the directory it runs in; either being ambiguous lets the call run.
	const parsed = target.parsed, dir = parsed?.dir;
	if (!parsed?.bare || !dir) return null;
	const { checkoutOf, freshCheckout } = await import("./facts-inject.mjs");
	const matches = (f) => wouldRepeat(parsed, f, process.env);
	// The cached checkout and facts may only let the call through early.
	const known = await checkoutOf(dir, o.deadline, o.signal);
	if (!known?.key || Date.now() >= o.deadline) return null;
	const cached = await cachedFacts(known);
	if (cached && !cached.some(matches)) return null;
	// A refusal needs the checkout's origin (and its SSH alias) read fresh, then a current answer for it.
	const checkout = await freshCheckout(dir, o.deadline, o.signal);
	if (!checkout?.key || Date.now() >= o.deadline) return null;
	const current = await currentFacts(checkout, o);
	const f = current?.facts.find(matches);
	if (!f || Date.now() > o.deadline) return null;
	logBlock(mode, f.fact_key);
	if (mode === "shadow") return null;
	if (typeof h?.session_id === "string" && SESSION.test(h.session_id)) background(() => noteDenied(client, h.session_id, current.profile, checkout, f));
	const statement = f.statement.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 400);
	return { reason: `Agent Memory refused this command: it matches active repo fact ${f.fact_key}, confirmed in earlier sessions here. ${statement} Run the command in that form instead.` };
}

// ---------- #179 tool context ----------

/**
 * Claims a record for this client session, atomically (an exclusive create), so parallel hooks of one session never add the same record
 * twice. Resolves true when this call claimed it. A new session's folder prunes folders older than 2 days, in the background.
 */
async function claim(client, session, record) {
	const root = path.join(home(), "tool-context"), dir = path.join(root, sha(`${client}\0${session}`).slice(0, 16));
	try {
		if (await fsp.mkdir(dir, { recursive: true, mode: 0o700 }) !== undefined) background(async () => {
			for (const d of await fsp.readdir(root)) {
				const p = path.join(root, d);
				if (p !== dir && Date.now() - (await fsp.stat(p)).mtimeMs > 2 * 86_400_000) await fsp.rm(p, { recursive: true, force: true });
			}
		});
		await (await fsp.open(path.join(dir, sha(`${record.profile}\0${record.memory_id}`).slice(0, 16)), "wx", 0o600)).close();
		return true;
	} catch {
		return false;
	}
}

/**
 * #179: matching memories for this call: lexical recall keyed on the file basename or the command's program, routed by the checkout,
 * at most tool_context.max_tokens (200 at most). Resolves to a function that claims the records to add (each at most once per
 * session) and returns their context text, or null; it is called only once the call is known to go ahead, so a refused call spends
 * no claim.
 * @param {"claude-code" | "codex"} client @param {any} h @param {NonNullable<ReturnType<typeof toolTarget>>} target
 * @param {{ config: object, deadline: number, signal: AbortSignal, read?: object }} o
 * @returns {Promise<(() => Promise<string | null>) | null>}
 */
export async function toolContext(client, h, target, o) {
	if (o.config?.tool_context?.enabled !== true || !target.keyword || typeof h?.session_id !== "string" || !SESSION.test(h.session_id)) return null;
	const { routedRecall, recallText } = await import("./inject.mjs");
	const max = o.config.tool_context.max_tokens;
	// The checkout the call works in: the edited file's folder (a relative path resolved against the hook's cwd, so a nested repo's
	// file routes by that repo), or the shell call's directory after any leading `cd`.
	const file = target.kind === "edit" ? (path.isAbsolute(target.file) ? target.file : typeof h.cwd === "string" && path.isAbsolute(h.cwd) ? path.resolve(h.cwd, target.file) : null) : null;
	const dir = target.kind === "edit" ? file && path.dirname(file) : target.parsed?.dir;
	if (!dir) return null;
	const r = await routedRecall({ cwd: dir, keyword: target.keyword, maxTokens: max, deadline: o.deadline, config: o.config, read: o.read, signal: o.signal });
	if (!r) return null;
	return async () => {
		// In order, each record that still fits beside those already won is claimed; one this session already had is skipped, so it
		// never takes the room of a record not yet seen. recallText then lays out exactly the won ones.
		const won = [];
		for (const rec of Array.isArray(r.reply?.results) ? r.reply.results : []) {
			if (typeof rec?.memory_id !== "string" || (recallText({ results: [...won, rec] }, max)?.records.length ?? 0) <= won.length) continue;
			if (await claim(client, h.session_id, rec)) won.push(rec);
		}
		return won.length ? recallText({ results: won }, max)?.text ?? null : null;
	};
}

/**
 * The client reply: hookSpecificOutput { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason } for a
 * refusal, or additionalContext for context. Null when there is neither.
 */
export function preToolOutput(deny, context) {
	if (!deny && !context) return null;
	return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
		...(deny ? { permissionDecision: "deny", permissionDecisionReason: deny.reason } : { additionalContext: context }) } });
}

/**
 * The hook body. Never throws and never returns after PRE_TOOL.timeout_ms from start; each feature runs only when its setting is on.
 * A refusal returns at once; context is waited for only when the call goes ahead.
 * @param {"claude-code" | "codex"} client @param {string} input raw hook JSON @param {{ config: object, start?: number, read?: object }} opts
 * @returns {Promise<string | null>}
 */
export async function preToolUse(client, input, { config, start = Date.now(), read } = {}) {
	let timer;
	const stop = new AbortController();
	try {
		const block = ["deny", "shadow"].includes(config?.facts?.block), context = config?.tool_context?.enabled === true;
		if (!CLIENTS.has(client) || (!block && !context)) return null;
		const deadline = start + PRE_TOOL.timeout_ms;
		const timeout = new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), null); });
		const work = (async () => {
			const h = JSON.parse(input);
			const target = h?.hook_event_name === "PreToolUse" ? toolTarget(h) : null;
			if (!target) return null;
			const o = { config, deadline, signal: stop.signal, read };
			const ctx = context ? toolContext(client, h, target, o).catch(() => null) : null;
			const deny = block && target.kind === "shell" ? await factsCheck(client, h, target, o).catch(() => null) : null;
			if (deny) return Date.now() > deadline ? null : preToolOutput(deny, null);
			const emit = await ctx;
			const text = emit ? await emit().catch(() => null) : null;
			return Date.now() > deadline ? null : preToolOutput(null, text);
		})().catch(() => null);
		return await Promise.race([work, timeout]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		stop.abort();
	}
}
