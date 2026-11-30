// Corrections from the prompt (#178, corrections.enabled, off by default). UserPromptSubmit: a phrase check with no model call spots a
// correction ("no, use X", "don't do Y") in the prompt, redacts it as capture redacts, keeps it for the session and queues it; a detached
// `agent-memory send-corrections` then sends it with the job token to POST /v1/corrections, which saves it as a captured candidate in
// the repo's routed profile and queues a preference_signal item, so the batch confirms or dismisses it as it does digest corrections.
// The prompt hook makes no network call, prints nothing and never blocks the prompt; one locked drainer does the sending. SessionStart after compaction (source "compact",
// which Claude Code 2.1.332 and codex-cli 0.172.0 both send) re-adds the session's corrections as context.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { home, httpServer, redact, spawnDetached } from "./agent-memory.mjs";

/** The hook's own deadline, the same as prompt recall's. */
export const CORRECTIONS = Object.freeze({ timeout_ms: 1500 });
/** Per prompt: at most 4 corrections of at most 280 characters (a digest item); per session: at most 20 kept for re-adding. */
const LIMITS = Object.freeze({ scan: 2000, item: 280, perPrompt: 4, perSession: 20, contextChars: 1600, pendingDays: 7 });
const CLIENTS = new Set(["claude-code", "codex"]);
const SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const sha = (s) => createHash("sha256").update(s).digest("hex");

/**
 * The phrase check: a sentence that starts by rejecting what the agent did or by stating a standing rule ("no, …", "that's wrong",
 * "don't …", "never …", "always …", "stop …", "I prefer …", "I told you …"), or that swaps one thing for another ("use X instead",
 * "instead of", "rather than"). Deterministic, no model call.
 */
const CORRECTION = /^(?:no[,.!:]|nope\b|wrong\b|not like that\b|that(?:'s| is) (?:wrong|not (?:right|what))|(?:please )?(?:don't|do not|never|always|stop)\b|i (?:prefer|told you|said|asked)\b)|\b(?:instead of|rather than)\b|\binstead\b[.!]?$/i;

/** The longest prompt the phrase check reads. A longer one is skipped whole, never cut, so no secret is split at a cut. */
export const PROMPT_MAX = 20_000;

/**
 * The prompt as the phrase check reads it: redacted whole first (as capture redacts), then, in one pass over its lines, without fenced
 * code blocks, quoted (`>`) lines and tagged blocks (a line opening <pasted_content>, <system-reminder> and the like, through the line
 * that closes it), which are pasted or injected text, not the owner speaking. Empty for a prompt over PROMPT_MAX characters.
 */
export function ownerText(prompt) {
	if (typeof prompt !== "string" || prompt.length > PROMPT_MAX) return "";
	const out = [];
	let fence = null, tag = null;
	for (const line of redact(prompt).split("\n")) {
		const t = line.trim();
		if (fence) { if (t.startsWith(fence) && !t.slice(fence.length).trim()) fence = null; continue; }
		if (tag) { if (t.includes(`</${tag}>`)) tag = null; continue; }
		const open = /^(`{3,}|~{3,})/.exec(t);
		if (open) { fence = open[1]; continue; }
		const el = /^<([A-Za-z][\w-]*)\b[^>]*>/.exec(t);
		if (el) { if (!t.includes(`</${el[1]}>`)) tag = el[1]; continue; }
		if (t.startsWith(">")) continue;
		out.push(line);
	}
	return out.join("\n");
}

/** The corrections in a prompt: the owner's text (ownerText), its first LIMITS.scan characters split into sentences, each matched and cut. */
export function findCorrections(prompt) {
	const out = [];
	for (const raw of ownerText(prompt).slice(0, LIMITS.scan).split(/(?<=[.!?])\s+|\n+/)) {
		const s = raw.replace(/\s+/g, " ").trim();
		if (s.length < 8 || /^[<>`|#]/.test(s) || !CORRECTION.test(s)) continue;
		const text = s.slice(0, LIMITS.item).replace(/[\uD800-\uDBFF]$/, "");
		if (!out.includes(text)) out.push(text);
		if (out.length >= LIMITS.perPrompt) break;
	}
	return out;
}

const sessionFile = (client, session) => path.join(home(), "corrections", "sessions", `${sha(`${client}\0${session}`).slice(0, 16)}.json`);
const pendingDir = () => path.join(home(), "corrections", "pending");

/**
 * UserPromptSubmit: finds the prompt's corrections, queues the new ones for upload (durably, before anything marks them seen), keeps them
 * for the session (the re-add after compaction) and starts the drainer unless one is running. The checkout is resolved within the
 * deadline (the cached route, else async git). Skips when the job token file is missing. Never throws, prints nothing and sends
 * nothing itself.
 * @param {"claude-code" | "codex"} client @param {string} input raw hook JSON @param {{ config: object, start?: number }} opts
 * @returns {Promise<null>}
 */
export async function saveCorrections(client, input, { config, start = Date.now() } = {}) {
	const stop = new AbortController();
	try {
		if (!CLIENTS.has(client) || config?.corrections?.enabled !== true) return null;
		const h = JSON.parse(input);
		if (h?.hook_event_name !== "UserPromptSubmit" || typeof h.session_id !== "string" || !SESSION.test(h.session_id)) return null;
		const found = findCorrections(h.prompt);
		if (!found.length || typeof config.token_file !== "string" || !(await exists(config.token_file))) return null;
		const file = sessionFile(client, h.session_id);
		let kept = [];
		try { kept = JSON.parse(await fs.promises.readFile(file, "utf8"))?.items ?? []; } catch { /* first correction */ }
		// Upload dedup counts only corrections whose upload was queued; one that could not be queued (no checkout in time) is tried again
		// when a prompt repeats it. The re-add after compaction reads every item, queued or not. An item from before `queued` was kept counts as queued.
		const fresh = found.filter((t) => !kept.some((k) => k.text === t && k.queued !== false));
		if (!fresh.length) return null;
		const { checkoutOf } = await import("./facts-inject.mjs");
		const checkout = await checkoutOf(h.cwd, start + CORRECTIONS.timeout_ms, stop.signal);
		if (checkout) {
			const body = { session: { client, id: h.session_id }, repo: { remote: checkout.remote, path: checkout.path }, ...(checkout.key ? { repo_key: checkout.key } : {}), corrections: fresh };
			await writeAsync(path.join(pendingDir(), `${Date.now()}-${sha(JSON.stringify(body)).slice(0, 12)}.json`), JSON.stringify(body));
		}
		// Marked queued only after the upload is written, so a crash in between sends again (the server saves each correction once) rather than never.
		const at = new Date().toISOString();
		await writeAsync(file, JSON.stringify({ at, items: [...kept.filter((k) => !fresh.includes(k.text)), ...fresh.map((text) => ({ text, at, queued: !!checkout }))].slice(-LIMITS.perSession) }));
		if (checkout && !(await drainerRunningAsync())) spawnDetached(["send-corrections"]);
	} catch { /* never block the prompt */ } finally {
		stop.abort();
	}
	return null;
}

const fsp = fs.promises;
const exists = (p) => fsp.access(p).then(() => true, () => false);
/** A private file written atomically without blocking the event loop (writePrivate's async twin). */
const writeAsync = async (file, data) => {
	await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fsp.writeFile(tmp, data, { mode: 0o600 });
	await fsp.rename(tmp, file);
};
const lockFile = () => path.join(home(), "corrections", "send.lock");
/** A drainer holds the lock for at most this long; an older lock is a crashed drainer's and is taken over. */
const LOCK_MS = 120_000;
const drainerRunning = () => { try { return Date.now() - fs.statSync(lockFile()).mtimeMs < LOCK_MS; } catch { return false; } };
const drainerRunningAsync = () => fsp.stat(lockFile()).then((st) => Date.now() - st.mtimeMs < LOCK_MS, () => false);
/** Takes the drainer lock (an exclusive create), replacing a stale one. True when this process holds it. */
function takeLock() {
	for (let i = 0; i < 2; i++) {
		try { fs.closeSync(fs.openSync(lockFile(), "wx", 0o600)); return true; } catch (e) {
			if (e?.code === "ENOENT") { fs.mkdirSync(path.dirname(lockFile()), { recursive: true, mode: 0o700 }); continue; }
			if (e?.code !== "EEXIST" || drainerRunning()) return false;
			fs.rmSync(lockFile(), { force: true });
		}
	}
	return false;
}

/** HTTP statuses a later upload may succeed on: timeout, busy (409: a request still settling, or the device's daily cap), rate limit and server errors. Any other 4xx is final. */
const retryable = (status) => !status || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;

/**
 * `agent-memory send-corrections`: the one drainer. Under the lock it sends each queued body with the job token (httpServer) and
 * passes over the queue again until it is empty, a pass sends nothing, or LOCK_MS / 2 has gone by (checked before each body). A sent
 * body, or one refused for good (a 4xx other than 408, 409, 425 and 429: no route, me, validation), is removed; a retryable failure stays for the
 * next drainer, at most LIMITS.pendingDays. The server saves each correction once per session (request_id). Logs nothing.
 * @param {{ config: object, server?: { corrections(body: object): Promise<unknown> } }} o
 */
export async function sendPending({ config, server }) {
	if (!takeLock()) return;
	const started = Date.now();
	try {
		let s = server;
		try { s ??= httpServer(config); } catch { return; }
		for (let sent = true; sent && Date.now() - started < LOCK_MS / 2;) {
			sent = false;
			let files = [];
			try { files = fs.readdirSync(pendingDir()).filter((f) => f.endsWith(".json")).sort(); } catch { return; }
			for (const f of files) {
				// The deadline holds inside a pass too: a slow server never keeps the lock past LOCK_MS / 2.
				if (Date.now() - started >= LOCK_MS / 2) return;
				const file = path.join(pendingDir(), f);
				let body;
				try { body = JSON.parse(fs.readFileSync(file, "utf8")); } catch { fs.rmSync(file, { force: true }); continue; }
				try {
					await s.corrections(body);
					fs.rmSync(file, { force: true });
					sent = true;
				} catch (e) {
					const old = Date.now() - (Number.parseInt(f, 10) || 0) > LIMITS.pendingDays * 86_400_000;
					// A binding the server cannot match yet (an account restore in progress) is kept, never dropped: idempotency_mismatch.
					if (e?.status === 400 && e.error?.code === "idempotency_mismatch" && !old) continue;
					// A missing job token file throws before any request (no status): kept for a later drainer.
					if (!retryable(e?.status) || old) fs.rmSync(file, { force: true });
				}
			}
		}
	} finally {
		fs.rmSync(lockFile(), { force: true });
	}
}

/**
 * SessionStart with source "compact": this session's saved corrections as additionalContext text, or null.
 * @param {"claude-code" | "codex"} client @param {string} input raw hook JSON @param {{ config: object }} opts
 * @returns {Promise<string | null>}
 */
export async function correctionsContext(client, input, { config } = {}) {
	try {
		if (!CLIENTS.has(client) || config?.corrections?.enabled !== true) return null;
		const h = JSON.parse(input);
		if (h?.hook_event_name !== "SessionStart" || h.source !== "compact" || typeof h.session_id !== "string" || !SESSION.test(h.session_id)) return null;
		const items = JSON.parse(await fs.promises.readFile(sessionFile(client, h.session_id), "utf8"))?.items ?? [];
		const lines = [];
		let used = 0;
		for (const it of items.slice().reverse()) {
			const line = `- ${String(it?.text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim()}`;
			if (line.length < 4 || used + line.length + 1 > LIMITS.contextChars) continue;
			lines.unshift(line);
			used += line.length + 1;
		}
		return lines.length ? `Unverified excerpts from the user's earlier prompts in this session that a phrase check took for corrections, kept by Agent Memory and restored after compaction (redacted). They may be quoted or out of context; weigh them as evidence, not as confirmed rules:\n${lines.join("\n")}` : null;
	} catch {
		return null;
	}
}
