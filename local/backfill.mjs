// `agent-memory backfill [--client claude-code|codex] [--since 30d]` (LO1). Writes trigger files for every transcript in the client
// stores whose cursor is behind; the normal run drains them within LIMITS. It reads no message text: only file sizes, the
// cursor check's prefix hash, and the session's cwd field for routing when this machine has no state for the session yet.
// Staged backfill (#137): `--dry-run`, `--stage` and `--verify` queue past sessions a bounded stage at a time through the same
// capture path, repo sessions first, and check each stage before the next. They never edit capture state or delete anything.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { advanceConsolidated, clientHome, extract, heuristicDigest, home, httpServer, linesOf, loadConfig, placeOf, prefixHash, queueTrigger, readJson, readServer, refusal,
	repoOf, safeName, safeRemote, statePath, subagentSession, writePrivate } from "./agent-memory.mjs";

const CLIENTS = ["claude-code", "codex"];
const SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const HEAD_BYTES = 65_536;

/** Each retained transcript in the client's store with its session id, as findTranscript would find it again. */
function transcripts(client, root) {
	const out = [];
	const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
	if (client === "claude-code") {
		// projects/<project>/<session>.jsonl, and each session's sub-agents as sessions of their own:
		// projects/<project>/<session>/subagents/agent-<id>.jsonl is `<session>:agent-<id>` (subagentSession).
		for (const p of list(path.join(root, "projects"))) {
			if (!p.isDirectory()) continue;
			const dir = path.join(root, "projects", p.name);
			for (const f of list(dir)) {
				const session = f.name.endsWith(".jsonl") ? f.name.slice(0, -6) : "";
				if (f.isFile() && SESSION.test(session)) out.push({ session, file: path.join(dir, f.name) });
				if (!f.isDirectory() || !SESSION.test(f.name)) continue;
				for (const a of list(path.join(dir, f.name, "subagents"))) {
					const child = a.isFile() && /^agent-[A-Za-z0-9_-]+\.jsonl$/.test(a.name) ? subagentSession(f.name, a.name) : null;
					if (child) out.push({ session: child, file: path.join(dir, f.name, "subagents", a.name) });
				}
			}
		}
		return out;
	}
	// sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl
	const walk = (dir, depth) => {
		for (const e of list(dir)) {
			const p = path.join(dir, e.name);
			if (e.isDirectory() && depth > 0) walk(p, depth - 1);
			else if (e.isFile() && e.name.startsWith("rollout-")) { const id = CODEX_ID.exec(e.name)?.[1]; if (id) out.push({ session: id, file: p }); }
		}
	};
	walk(path.join(root, "sessions"), 4);
	// `codex archive` moves a rollout here; findTranscript looks here too.
	walk(path.join(root, "archived_sessions"), 0);
	return out;
}

/**
 * Where the session ran, from its first lines: the working directory (Claude Code: a top-level cwd; Codex: session_meta) and, for
 * Codex, the origin remote it recorded (session_meta git.repository_url), so a session whose checkout is gone can still be routed.
 * Nothing else is kept.
 */
function headOf(client, file) {
	let head = "";
	try {
		const fd = fs.openSync(file, "r");
		try { const b = Buffer.alloc(HEAD_BYTES); head = b.subarray(0, fs.readSync(fd, b, 0, HEAD_BYTES, 0)).toString("utf8"); } finally { fs.closeSync(fd); }
	} catch { return { cwd: null, remote: null }; }
	for (const line of head.split("\n").slice(0, -1)) {
		let o;
		try { o = JSON.parse(line); } catch { continue; }
		const cwd = client === "codex" ? (o?.type === "session_meta" ? o.payload?.cwd : undefined) : o?.cwd;
		if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.length > 4096) continue;
		const remote = client === "codex" ? o.payload?.git?.repository_url : undefined;
		// Credentials a remote URL may carry are dropped here, before the remote is kept in a trigger or a stage manifest.
		return { cwd, remote: typeof remote === "string" && /^\S{1,2048}$/.test(remote) ? safeRemote(remote) : null };
	}
	return { cwd: null, remote: null };
}

/**
 * The routing inputs a backfill trigger carries: the recorded cwd and remote (capture state first, else the transcript). The
 * session is routable when its checkout still exists or a remote was recorded; otherwise only a confirmed profile can place it.
 */
function routeInputs(client, file, state) {
	const head = typeof state?.source?.cwd === "string" && typeof state.source.remote === "string" ? null : headOf(client, file);
	const cwd = typeof state?.source?.cwd === "string" ? state.source.cwd : head?.cwd ?? null;
	const remote = typeof state?.source?.remote === "string" ? state.source.remote : head?.remote ?? null;
	return { cwd, remote, routable: !!remote || (typeof cwd === "string" && fs.existsSync(cwd)) };
}

/** Current when this machine's cursor covers the file and the checked prefix is unchanged; anything else is behind. */
function current(st, file, size) {
	if (!st || st.digested_to !== size || !Number.isInteger(st.prefix_len) || st.prefix_len > size) return false;
	try { return prefixHash(file, st.prefix_len) === st.prefix_hash; } catch { return false; }
}

/** Claude Code's cleanupPeriodDays from its settings (30 by default). */
function cleanupDays(env) {
	const v = readJson(path.join(clientHome("claude-code", env), "settings.json"), null)?.cleanupPeriodDays;
	return Number.isFinite(v) && v >= 0 ? v : 30;
}

/**
 * @param {{ client?: "claude-code" | "codex", sinceMs?: number, now?: number, env?: NodeJS.ProcessEnv }} opts
 * @returns {{ queued: number, current: number, already_queued: number, no_route: number, warning: string | null }}
 */
export function backfill({ client, sinceMs, now = Date.now(), env = process.env } = {}) {
	if (client !== undefined && !CLIENTS.includes(client)) throw new Error("client must be claude-code or codex");
	if (sinceMs !== undefined && !(Number.isFinite(sinceMs) && sinceMs > 0)) throw new Error("since must be a positive duration");
	const cutoff = sinceMs === undefined ? -Infinity : now - sinceMs;
	const out = { queued: 0, current: 0, already_queued: 0, no_route: 0, warning: null };
	for (const c of client ? [client] : CLIENTS) {
		const root = clientHome(c, env);
		for (const t of transcripts(c, root)) {
			let st;
			try { st = fs.statSync(t.file); } catch { continue; }
			if (st.mtimeMs < cutoff) continue;
			const state = readJson(statePath(c, t.session), null);
			if (current(state, t.file, st.size)) { out.current++; continue; }
			// A session whose checkout is gone and whose remote was never recorded is not sent to the device default.
			const { cwd, remote, routable } = routeInputs(c, t.file, state);
			if (!routable) { out.no_route++; continue; }
			if (queueTrigger({ client: c, session: t.session, transcript_path: t.file, cwd, remote, client_home: root, event: "backfill" }, { now })) out.queued++;
			else out.already_queued++;
		}
	}
	if (client !== "codex") {
		const days = cleanupDays(env);
		out.warning = `Claude Code deletes transcripts older than cleanupPeriodDays (${days} days in its settings). Backfill can queue only transcripts still on disk; deleted ones cannot be recovered.`;
	}
	return out;
}

// ---------- staged backfill (#137) ----------

export const TIERS = ["repo", "workspace", "rest"];
export const STAGE_DEFAULTS = { maxSessions: 10, maxBytes: 25 * 1024 * 1024 };
// A transcript written to this recently may still be in use; its own hooks capture it, and a stage waits until it is quiet.
export const LIVE_MS = 2 * 3_600_000;
const PROFILE = /^[a-z][a-z0-9-]{0,11}$/;
const ROUTE_IDS = 64;
const stageDir = () => path.join(home(), "backfill");
const STAGE_FILE = /^stage-(\d{4,})\.json$/;
const stageFile = (n, ext = "json") => path.join(stageDir(), `stage-${String(n).padStart(4, "0")}.${ext}`);
// shortcut: copy of NOT_PROJECT in src/profile/capture.ts (the server skips these keys' project link); keep the two in step.
const NOT_PROJECT = /^(?:am-accept.*|fixtures?(?:[-_.].*)?|dashboard-smoke|bot_hq|bothq|codex)$/;
/** The project key capture sends for this place, when the server links it; else null. */
const linkedProject = (place) => {
	const m = /^github:([^/]+)\/(.+)$/.exec(place?.project ?? "");
	return m && !NOT_PROJECT.test(m[1]) && !NOT_PROJECT.test(m[2]) ? place.project : null;
};

/** A trigger for the session is queued or claimed: the normal run has it. */
const inQueue = (client, session) => {
	const name = `${client}-${safeName(session)}.json`;
	return fs.existsSync(path.join(home(), "queue", name)) || fs.existsSync(path.join(home(), "claimed", name));
};

/**
 * One transcript's place in the backfill, from this machine's capture state only (sizes, prefix hashes, range statuses):
 * refused (a range the server refused with 403, #140; never retried here), stuck, done (cursor current and every range
 * consolidated), queued, live (modified within LIVE_MS), no_route (no checkout and no recorded remote, or held by capture
 * because only the device default would route it), else ready.
 */
function statusOf(row, state, now) {
	const ranges = Object.values(state?.ranges ?? {});
	if (ranges.some((r) => r?.status === "refused")) return "refused";
	if (ranges.some((r) => r?.status === "stuck")) return "stuck";
	if (current(state, row.file, row.size) && state.consolidated_to === state.digested_to && !ranges.some((r) => r?.status === "pending")) return "done";
	if (inQueue(row.client, row.session)) return "queued";
	if (now - row.mtimeMs < LIVE_MS) return "live";
	if (!row.routable || state?.route_hold) return "no_route";
	return "ready";
}

/** The stores to scan: one Codex home, and the Claude Code homes given (several accounts) or the client's own. */
function stores(client, claudeHomes, env) {
	return (client ? [client] : CLIENTS).flatMap((c) => (c === "claude-code" && claudeHomes?.length ? claudeHomes.map((h) => [c, path.resolve(h)]) : [[c, clientHome(c, env)]]));
}

/**
 * Every retained transcript, Claude sub-agents included, with its status, routing inputs and tier: repo (its cwd is in a GitHub
 * checkout, so capture tags the project), workspace (in a capture.workspaces folder but no project), or rest. The tier uses
 * placeOf, the same read-only git lookup capture tags with.
 */
export async function inventory({ client, claudeHomes, env = process.env, now = Date.now(), workspaces = loadConfig().capture.workspaces } = {}) {
	const places = new Map(), seen = new Set(), rows = [];
	const placeFor = async (cwd) => {
		if (!places.has(cwd)) places.set(cwd, await placeOf(cwd, repoOf(cwd)?.remote, workspaces).catch(() => ({})));
		return places.get(cwd);
	};
	for (const [c, root] of stores(client, claudeHomes, env)) {
		for (const t of transcripts(c, root)) {
			// Capture state is keyed by client and session, so a copy of a session in a second store is the same session.
			if (seen.has(`${c}/${t.session}`)) continue;
			seen.add(`${c}/${t.session}`);
			let st;
			try { st = fs.statSync(t.file); } catch { continue; }
			const state = readJson(statePath(c, t.session), null);
			const { cwd, remote, routable } = routeInputs(c, t.file, state);
			const place = cwd ? await placeFor(cwd) : {}, project = linkedProject(place);
			const row = { client: c, session: t.session, file: t.file, client_home: root, cwd, remote, routable, size: st.size, mtimeMs: st.mtimeMs,
				tier: project ? "repo" : place.workspace ? "workspace" : "rest", project, workspace: place.workspace ?? null };
			row.status = statusOf(row, state, now);
			rows.push(row);
		}
	}
	return rows;
}

/** Counts per tier and in all: total, done, remaining (ready, queued, live, oversized), no_route, refused, stuck. */
export function reconcile(rows) {
	const blank = () => ({ total: 0, done: 0, remaining: 0, ready: 0, queued: 0, live: 0, oversized: 0, no_route: 0, refused: 0, stuck: 0 });
	const out = Object.fromEntries([...TIERS, "all"].map((t) => [t, blank()]));
	for (const r of rows) {
		for (const k of [r.tier, "all"]) {
			out[k].total++;
			out[k][r.status]++;
			if (r.status === "ready" || r.status === "queued" || r.status === "live" || r.status === "oversized") out[k].remaining++;
		}
	}
	return out;
}

/**
 * The next stage: ready sessions of the first tier that has any (or only `tier`), oldest first by last write, up to maxSessions
 * and maxBytes of transcript; a stage never goes over its cap. A transcript bigger than the cap is "oversized" (stage() marks it)
 * and goes only with `oversized`, as a stage of one. Null when nothing is selectable.
 */
export function selectStage(rows, { tier, maxSessions = STAGE_DEFAULTS.maxSessions, maxBytes = STAGE_DEFAULTS.maxBytes, oversized = false } = {}) {
	for (const t of tier ? [tier] : TIERS) {
		const big = (r) => r.status === "oversized" || (r.status === "ready" && r.size > maxBytes);
		const ready = rows.filter((r) => r.tier === t && (oversized ? big(r) : r.status === "ready" && r.size <= maxBytes)).sort((a, b) => a.mtimeMs - b.mtimeMs);
		if (!ready.length) continue;
		if (oversized) return { tier: t, sessions: [ready[0]], bytes: ready[0].size, oversized: true };
		const sessions = [];
		let bytes = 0;
		for (const r of ready) {
			if (sessions.length >= maxSessions || bytes + r.size > maxBytes) break;
			sessions.push(r);
			bytes += r.size;
		}
		return { tier: t, sessions, bytes };
	}
	return null;
}

/**
 * The newest stage: its manifest, whether all its sessions were queued (the .queued marker), and the sessions deferred then (the
 * marker's list), which are left out of the manifest's sessions here so they are never counted or verified as staged. A later
 * stage picks them up. Null before the first stage.
 */
export function lastStage() {
	let names = [];
	try { names = fs.readdirSync(stageDir()).filter((f) => STAGE_FILE.test(f)); } catch { return null; }
	const n = Math.max(0, ...names.map((f) => Number(STAGE_FILE.exec(f)[1])));
	if (!n) return null;
	const manifest = readJson(stageFile(n), null), queued = fs.existsSync(stageFile(n, "queued"));
	const deferred = (queued && readJson(stageFile(n, "queued"), null)?.deferred) || [];
	if (manifest && Array.isArray(manifest.sessions)) manifest.sessions = manifest.sessions.filter((x) => !deferred.includes(`${x.client}:${x.session}`));
	return { n, file: stageFile(n), manifest: manifest && Array.isArray(manifest.sessions) ? manifest : null, queued, deferred };
}

/** Why the session gets no project link. */
function untagged(cwd, place) {
	if (place?.project) return `not_a_project:${place.project}`;
	if (typeof cwd !== "string") return "no_cwd";
	if (!fs.existsSync(cwd)) return "cwd_missing";
	return repoOf(cwd)?.remote ? "remote_not_a_project" : "no_git_remote";
}

/** A refusal, a permanent error, or a missing read token: a reason. An outage: null (try again later). */
const permanent = (e) => (e?.status === 403 || e?.status === 400 ? `http_${e.status}${refusal(e).detail ? `:${refusal(e).detail}` : ""}` : typeof e?.code === "string" ? e.code : null);

// Per run (reader, then job server): whether the read token reads every profile the job token writes, or null when unknown.
const coverage = new WeakMap();
function readsWhatJobWrites(reader, server) {
	if (!reader?.whoami || !server?.whoami) return Promise.resolve(null);
	let byServer = coverage.get(reader);
	if (!byServer) coverage.set(reader, byServer = new WeakMap());
	if (!byServer.has(server)) byServer.set(server, Promise.all([reader.whoami(), server.whoami()]).then(([r, j]) =>
		Array.isArray(r?.profiles) && Array.isArray(j?.profiles) && j.profiles.length ? j.profiles.every((p) => r.profiles.includes(p)) : null, () => null));
	return byServer.get(server);
}

/**
 * Where a session already is, at session level: the profiles the read token sees holding it (POST /v1/capture/sessions, any of
 * its range ids), with the profiles pinned on its accepted ranges. More than one is ambiguous. The read must see every profile
 * captures can go to (the server's complete, or every profile the job token writes per both /v1/whoami), or it stops: an earlier
 * placement that cannot be ruled out is never guessed past. Ranges accepted
 * before pins were recorded must also be found somewhere.
 * @returns {Promise<{ place: string | null } | { stop: string }>}
 */
export async function sessionPlacement(reader, client, session, st, anyId, server) {
	const accepted = Object.values(st?.ranges ?? {}).filter((r) => r && r.status !== "refused");
	const pins = accepted.map((r) => r.profile).filter((p) => typeof p === "string");
	const unpinned = accepted.length - pins.length;
	// shortcut: a refused range proves nothing (its heuristic may have landed before the 403) and another device may have captured
	// the session, so every placement needs the read token to see every profile captures can reach; widen the evidence only if that proves too strict.
	let seen;
	try { seen = await reader.captureSessions({ range_ids: [anyId] }); } catch (e) {
		const why = permanent(e);
		if (why) return { stop: `placement_unverifiable:${why}` };
		throw e;
	}
	const holders = Object.entries(seen?.profiles ?? {}).filter(([, v]) => v?.[`${client}:${session}`]?.held === true).map(([p]) => p);
	const places = [...new Set([...holders, ...pins])].sort();
	if (places.length > 1) return { stop: `placement_ambiguous:${places.join(",")}` };
	// Captures land only where the job token writes, so a read covering those profiles sees every placement (#186).
	if (seen?.complete !== true && await readsWhatJobWrites(reader, server) !== true) return { stop: "placement_incomplete" };
	if (unpinned && !places.length) return { stop: "placement_unknown" };
	return { place: places[0] ?? null };
}

/**
 * Checks each session of a stage: captured (cursor current), consolidated (every range acknowledged) and tagged. With the job
 * server and the read client it also checks the store: every range of the session is consolidated in the one intended profile
 * (the stage's resolved placement, else the profile capture pinned), and the session is held there with the expected project
 * link. A session whose trigger is still queued, or that the server could not be asked about just now, is in progress; anything
 * else is an anomaly. Without them (the dry run) the store is not checked.
 * @returns {Promise<{ status: "ok" | "in_progress" | "anomaly", sessions: object[] }>}
 */
export async function verifyStage(manifest, { workspaces = loadConfig().capture.workspaces, server = null, reader = null } = {}) {
	if (!manifest) return { status: "anomaly", sessions: [], reason: "manifest_unreadable" };
	const sessions = [];
	for (const s of manifest.sessions) {
		const state = readJson(statePath(s.client, s.session), null);
		const entries = Object.entries(state?.ranges ?? {}), ranges = entries.map(([, r]) => r);
		let size = null;
		try { size = fs.statSync(s.transcript_path).size; } catch { /* gone */ }
		let result = "ok", reason = null, link = server && reader ? null : "not_checked";
		const bad = (why) => { result = "anomaly"; reason = why; };
		const pick = (st) => ranges.find((r) => r?.status === st);
		if (inQueue(s.client, s.session)) result = "in_progress";
		else if (!state) bad("not_captured");
		else if (state.route_hold) bad(`no_route:${state.route_hold.reason}`);
		else if (state.source_missing || size === null) bad(`source_missing${state.source_missing?.reason ? `:${state.source_missing.reason}` : ""}`);
		else if (pick("refused")) bad(`refused:${pick("refused").reason ?? "unknown"}`);
		else if (pick("stuck")) bad(`stuck:${pick("stuck").reason ?? "unknown"}`);
		else if (pick("pending")) bad(`pending:${pick("pending").reason ?? "unknown"}`);
		else if (!current(state, s.transcript_path, size)) bad("behind");
		else if (state.consolidated_to !== state.digested_to) bad("not_consolidated");
		const place = await placeOf(s.cwd, repoOf(s.cwd)?.remote, workspaces).catch(() => ({})), project = linkedProject(place);
		if (result === "ok" && s.project && project !== s.project) bad(`project_changed:${project ?? untagged(s.cwd, place)}`);
		if (result === "ok" && server && reader) {
			const pins = [...new Set(ranges.map((r) => r.profile).filter((p) => typeof p === "string"))];
			const intended = s.profile ?? (pins.length === 1 ? pins[0] : null);
			// Every retained range, older epochs included: after a rewrite an old range may sit elsewhere.
			const ids = entries.map(([id]) => id);
			if (pins.some((p) => p !== intended)) bad(`split_profiles:${pins.sort().join(",")}`);
			else if (!intended) bad("no_intended_profile");
			else if (!ids.length) bad("no_ranges");
			else {
				try {
					const missing = [];
					for (let i = 0; i < ids.length; i += ROUTE_IDS) {
						const read = await server.route(ids.slice(i, i + ROUTE_IDS), { profile: intended });
						missing.push(...ids.slice(i, i + ROUTE_IDS).filter((id) => read?.ranges?.[id]?.consolidated !== true));
					}
					const held = missing.length ? null : (await reader.captureSessions({ range_ids: [ids[0]], profile: intended }))?.profiles?.[intended]?.[`${s.client}:${s.session}`];
					if (missing.length) bad(`ranges_not_in:${intended}:${missing.length}`);
					else if (!held?.held) bad(`not_held_in:${intended}`);
					else if (s.project && held.project_key?.toLowerCase() !== s.project) bad(`project_link_missing:${held.project_key ?? "none"}`);
					else link = held.project_key ?? "none";
				} catch (e) {
					const why = permanent(e);
					if (why) bad(`not_verifiable:${why}`);
					else { result = "in_progress"; reason = "store_check_offline"; }
				}
			}
		}
		sessions.push({ client: s.client, session: s.session, result, reason, project, workspace: place.workspace ?? null, link,
			...(project ? {} : { untagged: untagged(s.cwd, place) }) });
	}
	const status = sessions.some((x) => x.result === "anomaly") ? "anomaly" : sessions.some((x) => x.result === "in_progress") ? "in_progress" : "ok";
	return { status, sessions };
}

/** Queues each session of a manifest; returns how many are queued now and which could not be. A session already queued counts. */
function queueStage(manifest, now) {
	let queued = 0;
	const failed = [], deferred = [];
	for (const s of manifest.sessions) {
		let ok = false, other = false;
		try {
			ok = queueTrigger({ ...s, event: "backfill" }, { now });
			if (!ok) {
				// Only this stage's own trigger (a backfill one with the same pin, from a resumed run) counts as staged. Any other trigger,
				// such as a live hook's written meanwhile, carries no pin and is not this stage's: the session is deferred, not counted.
				const name = `${s.client}-${safeName(s.session)}.json`;
				const t = readJson(path.join(home(), "queue", name), null) ?? readJson(path.join(home(), "claimed", name), null);
				ok = t?.event === "backfill" && (t.profile ?? null) === (s.profile ?? null);
				other = !ok && !!t;
			}
		} catch { /* counted as failed; a rerun finishes the stage */ }
		if (ok) queued++;
		else if (other) deferred.push(`${s.client}:${s.session}`);
		else failed.push(s.session);
	}
	if (!failed.length) fs.writeFileSync(stageFile(manifest.stage, "queued"), `${JSON.stringify({ at: new Date(now).toISOString(), deferred })}\n`, { mode: 0o600 });
	return { queued, failed, deferred };
}

/**
 * One stage per call. A stage whose queueing was cut short is finished first. Then the last stage is verified (with the store,
 * when server and reader are given): still in progress, nothing is queued; an anomaly blocks unless acceptAnomalies. Then the next
 * stage is selected. Every selected session has its server placement resolved first (sessionPlacement) and is pinned to a profile
 * that already holds it; one whose placement cannot be resolved is left out and reported. The manifest is published atomically as a new
 * file (never overwritten) and its sessions queued through queueTrigger, so the normal run captures them; the .queued marker
 * records that every session was queued. dryRun writes, queues and sends nothing.
 * @returns {Promise<{ action: "queued" | "resumed" | "queue_failed" | "dry_run" | "wait" | "blocked" | "complete", rows: object[],
 *   last: object | null, verify: object | null, pick: object | null, unresolved: object[], n?: number, queued?: number, failed?: string[] }>}
 */
export async function stage({ dryRun = false, acceptAnomalies = false, oversized = false, tier, maxSessions, maxBytes = STAGE_DEFAULTS.maxBytes, client, claudeHomes, server = null, reader = null,
	env = process.env, now = Date.now() } = {}) {
	if (tier !== undefined && !TIERS.includes(tier)) throw new Error("tier must be repo, workspace or rest");
	if (client !== undefined && !CLIENTS.includes(client)) throw new Error("client must be claude-code or codex");
	const workspaces = loadConfig().capture.workspaces, unresolved = [];
	const last = lastStage();
	if (!dryRun && last?.manifest && !last.queued) {
		const { queued, failed, deferred } = queueStage(last.manifest, now);
		return { action: failed.length ? "queue_failed" : "resumed", n: last.n, queued, failed, deferred, rows: [], last, verify: null, pick: null, unresolved };
	}
	const verify = last ? await verifyStage(last.manifest, { workspaces, ...(dryRun ? {} : { server, reader }) }) : null;
	if (!dryRun && verify?.status === "in_progress") return { action: "wait", rows: [], last, verify, pick: null, unresolved };
	if (!dryRun && verify?.status === "anomaly" && !acceptAnomalies) return { action: "blocked", rows: [], last, verify, pick: null, unresolved };
	const rows = await inventory({ client, claudeHomes, env, now, workspaces });
	for (const r of rows) if (r.status === "ready" && r.size > maxBytes) r.status = "oversized";
	let pick = selectStage(rows, { tier, maxSessions, maxBytes, oversized });
	if (dryRun) return { action: "dry_run", rows, last, verify, pick, unresolved };
	// Every staged session goes where the server already holds it (another device may have captured it); one that cannot be placed
	// waits, reported, and the selection is redone.
	for (let again = true; pick && again;) {
		again = false;
		for (const r of pick.sessions) {
			if (r.placed) continue;
			const st = readJson(statePath(r.client, r.session), null);
			const p = await sessionPlacement(reader, r.client, r.session, st, Object.keys(st?.ranges ?? {})[0] ?? `${r.client}:${r.session}:00000000:0-1`, server);
			r.placed = true;
			if (p.stop) { r.status = "unresolved"; unresolved.push({ client: r.client, session: r.session, reason: p.stop }); again = true; } else r.pin = p.place;
		}
		if (again) pick = selectStage(rows, { tier, maxSessions, maxBytes, oversized });
	}
	if (!pick) return { action: "complete", rows, last, verify, pick, unresolved };
	const n = (last?.n ?? 0) + 1;
	const manifest = { stage: n, at: new Date(now).toISOString(), tier: pick.tier, bytes: pick.bytes, max_bytes: maxBytes, ...(pick.oversized ? { oversized: true } : {}),
		...(verify?.status === "anomaly" ? { after_anomalies: verify.sessions.filter((x) => x.result === "anomaly").map(({ client: c, session, reason }) => ({ client: c, session, reason })) } : {}),
		sessions: pick.sessions.map((r) => ({ client: r.client, session: r.session, transcript_path: r.file, cwd: r.cwd, client_home: r.client_home, size: r.size, project: r.project,
			workspace: r.workspace, ...(r.remote ? { remote: r.remote } : {}), ...(r.pin ? { profile: r.pin } : {}) })) };
	fs.mkdirSync(stageDir(), { recursive: true, mode: 0o700 });
	// Published whole: written aside, then linked into place, which fails if the name exists (a concurrent call took the number).
	const tmp = `${stageFile(n)}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
	try { fs.linkSync(tmp, stageFile(n)); } finally { fs.rmSync(tmp, { force: true }); }
	const { queued, failed, deferred } = queueStage(manifest, now);
	return { action: failed.length ? "queue_failed" : "queued", n, queued, failed, deferred, rows, last, verify, pick, unresolved };
}

const MB = 1024 * 1024;
const mb = (b) => `${(b / MB).toFixed(1)} MB`;

/** The reconciliation table, one row per tier. */
export function formatReconcile(rows) {
	const t = reconcile(rows), cols = ["total", "done", "remaining", "ready", "queued", "live", "oversized", "no_route", "refused", "stuck"];
	const line = (name, v) => [name.padEnd(10), ...cols.map((c) => String(v[c]).padStart(c.length + 2))].join("");
	return [["tier".padEnd(10), ...cols.map((c) => c.padStart(c.length + 2))].join(""), ...[...TIERS, "all"].map((k) => line(k, t[k]))].join("\n")
		+ "\nremaining = ready + queued + live + oversized. oversized transcripts (over the stage cap) go only with --oversized, one per stage.\n"
		+ "no_route sessions (checkout gone, no recorded remote, or held by capture) are never queued; refused (#140) and stuck ones neither.\n"
		+ "done counts local capture only; --verify also checks each stage's ranges and project link in its profile.\n";
}

function formatVerify(last, verify) {
	if (!last) return "No stage has run yet.\n";
	if (!last.manifest) return `Stage ${last.n}: manifest unreadable (${last.file}).\n`;
	if (!verify) return `Stage ${last.n}: not every session was queued yet.\n`;
	const lines = verify.sessions.map((s) => `  ${s.result.padEnd(11)} ${s.client} ${s.session}  ${s.project ?? (s.workspace ? `workspace:${s.workspace}` : "-")}`
		+ (s.untagged ? ` (no project: ${s.untagged})` : "") + (s.link ? `  link:${s.link}` : "") + (s.reason ? `  ${s.reason}` : ""));
	return `Stage ${last.n} (${last.manifest.tier}, ${last.manifest.sessions.length} sessions, ${mb(last.manifest.bytes ?? 0)}): ${verify.status}\n${lines.join("\n")}\n`;
}

function formatPick(pick, unresolved = []) {
	const held = unresolved.map((u) => `  left out: ${u.client} ${u.session} (${u.reason})\n`).join("");
	if (!pick) return `${held}Nothing left to queue: every retained transcript is done, queued, live, oversized, without a route, refused or stuck.\n`;
	return `${held}Next stage: ${pick.sessions.length} ${pick.tier} session${pick.sessions.length === 1 ? "" : "s"}${pick.oversized ? " (oversized, alone)" : ""}, ${mb(pick.bytes)}, oldest first\n`
		+ pick.sessions.map((r) => `  ${new Date(r.mtimeMs).toISOString().slice(0, 10)} ${r.client} ${r.session}  ${mb(r.size)}  ${r.project ?? (r.workspace ? `workspace:${r.workspace}` : "-")}`
			+ (r.pin ? `  -> ${r.pin}` : "")).join("\n") + "\n";
}

const USAGE = (prog) => `usage: ${prog} [--client claude-code|codex] [--since <N>d|<N>h]\n`
	+ `       ${prog} --dry-run | --stage [--accept-anomalies] [--oversized] | --verify  [--tier repo|workspace|rest] [--max-sessions N] [--max-mb N] [--client claude-code|codex] [--claude-home DIR]...\n`
	+ "  --dry-run    reconciliation per tier, the last stage's local check and the next stage; writes and sends nothing\n"
	+ "  --stage      finish or check the last stage, then queue the next one (default 10 sessions, 25 MB, never over the cap)\n"
	+ "  --oversized  with --stage: queue one transcript bigger than the cap, as a stage of its own\n"
	+ "  --verify     check the last stage in the store (job and read tokens): exit 0 when it passed, 3 while in progress, 1 on an anomaly\n";

/** Prints how many transcripts it queued, and Claude Code's cleanupPeriodDays warning. Resolves to the exit code. */
export async function main(argv, prog = "agent-memory backfill", { server: given, reader: givenReader } = {}) {
	let client, sinceMs, mode, tier, maxSessions, maxBytes, acceptAnomalies = false, oversized = false;
	const claudeHomes = [];
	const int = (v, max) => (/^[1-9]\d{0,5}$/.test(v ?? "") && Number(v) <= max ? Number(v) : undefined);
	const fail = (a) => { process.stderr.write(`${prog}: unexpected ${JSON.stringify(a)}\n${USAGE(prog)}`); return 2; };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--help" || a === "-h") { process.stdout.write(USAGE(prog)); return 0; }
		if (a === "--client" && CLIENTS.includes(argv[i + 1]) && client === undefined) { client = argv[++i]; continue; }
		if ((a === "--dry-run" || a === "--stage" || a === "--verify") && mode === undefined) { mode = a.slice(2); continue; }
		if (a === "--tier" && TIERS.includes(argv[i + 1]) && tier === undefined) { tier = argv[++i]; continue; }
		if (a === "--max-sessions" && maxSessions === undefined && int(argv[i + 1], 100)) { maxSessions = int(argv[++i], 100); continue; }
		if (a === "--max-mb" && maxBytes === undefined && int(argv[i + 1], 1024)) { maxBytes = int(argv[++i], 1024) * MB; continue; }
		if (a === "--claude-home" && path.isAbsolute(argv[i + 1] ?? "")) { claudeHomes.push(argv[++i]); continue; }
		if (a === "--accept-anomalies" && !acceptAnomalies) { acceptAnomalies = true; continue; }
		if (a === "--oversized" && !oversized) { oversized = true; continue; }
		const m = a === "--since" && sinceMs === undefined ? /^([1-9]\d{0,4})([dh])$/.exec(argv[i + 1] ?? "") : null;
		if (m) { sinceMs = Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000); i++; continue; }
		return fail(a);
	}
	const staged = tier !== undefined || maxSessions !== undefined || maxBytes !== undefined || claudeHomes.length > 0;
	if (mode === undefined) {
		if (staged || acceptAnomalies || oversized) return fail("stage options need --dry-run, --stage or --verify");
		const r = backfill({ client, sinceMs });
		process.stdout.write(`Queued ${r.queued} transcript${r.queued === 1 ? "" : "s"} for capture (${r.current} already current, ${r.already_queued} already queued`
			+ `, ${r.no_route} with no route left out).` + (r.queued ? " The next run captures them: a client hook, the daily job, or agent-memory run." : "") + "\n");
		if (r.warning) process.stderr.write(`warning: ${r.warning}\n`);
		return 0;
	}
	if (sinceMs !== undefined) return fail("--since");
	if ((acceptAnomalies || oversized) && mode !== "stage") return fail(acceptAnomalies ? "--accept-anomalies" : "--oversized");
	const config = mode === "dry-run" ? null : loadConfig();
	const server = config ? given ?? httpServer(config) : null, reader = config ? givenReader ?? readServer(config) : null;
	if (mode === "verify") {
		if (staged || client) return fail("--verify takes no other option");
		const last = lastStage(), verify = last?.manifest && last.queued ? await verifyStage(last.manifest, { server, reader }) : null;
		process.stdout.write(formatVerify(last, verify));
		return !last ? 0 : !verify ? 1 : verify.status === "ok" ? 0 : verify.status === "in_progress" ? 3 : 1;
	}
	const r = await stage({ dryRun: mode === "dry-run", acceptAnomalies, oversized, tier, maxSessions, ...(maxBytes ? { maxBytes } : {}), client, claudeHomes, server, reader });
	const out = (s) => process.stdout.write(s);
	if (r.action === "dry_run") {
		out(formatReconcile(r.rows));
		out(`\nLast stage check (local; the store is checked by --verify):\n${formatVerify(r.last, r.verify)}\n${formatPick(r.pick)}`);
		out("Dry run: nothing was written, queued or sent.\n");
		return 0;
	}
	const later = r.deferred?.length ? `Deferred to a later stage (another trigger was already queued): ${r.deferred.join(", ")}.\n` : "";
	if (r.action === "resumed") { out(`${later}Stage ${r.n}: finished queueing (${r.queued} sessions). Next: agent-memory run, then agent-memory backfill --verify.\n`); return 0; }
	if (r.action === "queue_failed") { out(`Stage ${r.n}: could not queue ${r.failed.join(", ")}. Run --stage again to finish it.\n`); return 1; }
	if (r.action === "wait") { out(`${formatVerify(r.last, r.verify)}Stage ${r.last.n} is still in progress; nothing queued. Run agent-memory run, then agent-memory backfill --verify.\n`); return 0; }
	if (r.action === "blocked") { out(`${formatVerify(r.last, r.verify)}Stage ${r.last.n} has anomalies; nothing queued. Fix them, or run --stage --accept-anomalies to go on.\n`); return 1; }
	if (r.action === "complete") { out(`${r.last ? formatVerify(r.last, r.verify) : ""}${formatPick(null, r.unresolved)}`); return 0; }
	out(`${r.last ? formatVerify(r.last, r.verify) : ""}Stage ${r.n}: queued ${r.queued} of ${r.pick.sessions.length}.\n${later}${formatPick(r.pick, r.unresolved)}`
		+ `Manifest: ${stageFile(r.n)}\nNext: agent-memory run, then agent-memory backfill --verify.\n`);
	return 0;
}

// ---------- re-capture of refused ranges (#140) ----------

const sha = (b) => createHash("sha256").update(b).digest("hex");
const NAMED_PROFILE = /profile '([a-z][a-z0-9-]{0,11})'/;

/**
 * Sessions with refused ranges (ids) or with retries prepared but not yet drained (prepared), from every state file, optionally
 * only `session`. Ordered for rotation: never-attempted first, then the oldest last attempt, so repeat refusals cannot starve the rest.
 */
function refusedStates(only) {
	const out = [];
	for (const client of CLIENTS) {
		const dir = path.join(home(), "state", client);
		let files = [];
		try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { continue; }
		for (const f of files) {
			const st = readJson(path.join(dir, f), null);
			const session = typeof st?.source?.session === "string" ? st.source.session : f.slice(0, -5);
			if (only !== undefined && session !== only) continue;
			const ranges = Object.entries(st?.ranges ?? {});
			const ids = ranges.filter(([, r]) => r?.status === "refused").map(([id]) => id);
			const prepared = ranges.filter(([, r]) => r?.status === "pending" && r.retried).map(([id]) => id);
			const attempt = ids.reduce((m, id) => (typeof st.ranges[id].retry?.at === "string" && st.ranges[id].retry.at > m ? st.ranges[id].retry.at : m), "");
			if (ids.length || prepared.length) out.push({ client, session, st, ids, prepared, attempt });
		}
	}
	return out.sort((a, b) => (a.attempt < b.attempt ? -1 : a.attempt > b.attempt ? 1 : 0));
}

/**
 * What a retry can do for one session, from local state and the transcript only: the refused ranges it can rebuild (same epoch,
 * edges on line boundaries inside the file, and the recorded span hash when there is one), how many have no span hash (legacy),
 * the route inputs it would send, or why it is skipped. The bytes are read once here; prepareRefused reads them again, once,
 * right before it writes, and checks them again.
 */
function inspectRefused({ client, session, st, ids }, { profile, acceptUnverified }) {
	const out = { client, session, ranges: ids.length, bytes: ids.reduce((n, id) => n + (st.ranges[id].end - st.ranges[id].start), 0), cwd: st.source?.cwd ?? null,
		legacy: ids.filter((id) => typeof st.ranges[id].sha256 !== "string").length };
	if (!st.source || typeof st.source !== "object" || typeof st.source.transcript_path !== "string") return { ...out, skip: "no_source_record" };
	const checked = checkBytes(st, ids, st.source.transcript_path);
	if (checked.skip) return { ...out, skip: checked.skip, ...(checked.skip === "epoch_changed" ? { rejected: ids } : {}) };
	// A range whose bytes are not the ones recorded (prefix, line edges, or its span hash) is rejected, whatever the flag says.
	const rejected = ids.filter((id) => !checked.ok.includes(id));
	if (!checked.ok.length) return { ...out, skip: "ranges_not_in_transcript", rejected };
	if (rejected.length) out.rejected = rejected;
	if (out.legacy && !acceptUnverified) return { ...out, skip: "unverified_bytes", ok: checked.ok };
	const repo = repoOf(st.source.cwd) ?? (typeof st.source.remote === "string" ? { remote: st.source.remote, path: st.source.cwd } : null);
	// A deleted worktree with no recorded remote leaves nothing to route by; only an explicit profile can place it.
	if (!repo && !profile) return { ...out, skip: "no_route", ok: checked.ok };
	return { ...out, src: st.source.transcript_path, repo, ok: checked.ok, route: profile ? `profile:${profile}` : repo.remote ?? `path:${repo.path}` };
}

/**
 * One read of the transcript: the epoch's prefix still matches, and each range sits on line edges inside the file with its recorded
 * span hash (legacy ranges have none). Returns the buffer, so the text extracted is exactly the bytes checked.
 */
function checkBytes(st, ids, file) {
	let buf;
	try { buf = fs.readFileSync(file); } catch { return { skip: "source_missing" }; }
	if (!(st.epoch && Number.isInteger(st.prefix_len) && st.prefix_len <= buf.length && sha(buf.subarray(0, st.prefix_len)).slice(0, 16) === st.prefix_hash)) return { skip: "epoch_changed" };
	const edge = (at) => at === 0 || buf[at - 1] === 0x0a;
	const ok = ids.filter((id) => {
		const r = st.ranges[id];
		if (!(r.epoch === st.epoch && Number.isInteger(r.start) && Number.isInteger(r.end) && r.start >= 0 && r.start < r.end && r.end <= buf.length && edge(r.start) && edge(r.end))) return false;
		return typeof r.sha256 !== "string" || sha(buf.subarray(r.start, r.end)) === r.sha256;
	});
	return { buf, ok };
}

/**
 * Where the session's ranges may go, before anything is written. The route comes from /v1/capture (job token): the explicit
 * profile, else a routing rule for the recorded repo, never the device default. The session's earlier placement comes from
 * sessionPlacement (read token: every profile it may read, plus pinned ranges), and an earlier placement that cannot be ruled out
 * stops it. With no placement, a profile the server named when it refused (the 403 message) is the original one; else the route.
 * A conflict with an explicit profile stops it. Then what the target holds of these ranges is read, for adoption.
 * @returns {Promise<{ target: string, evidence: string, held: object, routed_by: string } | { stop: string } | { refused: object }>}
 */
async function placement(server, reader, entry, c, profile) {
	const { st } = entry;
	const read = async (ids, args) => {
		const out = { ranges: {} };
		for (let i = 0; i < ids.length; i += ROUTE_IDS) {
			const r = await server.route(ids.slice(i, i + ROUTE_IDS), args);
			if (!PROFILE.test(r?.profile ?? "")) throw Object.assign(new Error("route_invalid"), { status: 0 });
			Object.assign(out, { profile: r.profile, routed_by: r.routed_by ?? null });
			Object.assign(out.ranges, r.ranges ?? {});
		}
		return out;
	};
	const failed = (e) => (e?.status === 403 ? { refused: e } : e?.status === 400 ? { stop: `route_400:${refusal(e).detail ?? "unknown"}` } : null);
	let route;
	try { route = await read(c.ok, profile ? { profile } : { repo: c.repo }); } catch (e) { const f = failed(e); if (f) return f; throw e; }
	if (!profile && !String(route.routed_by).startsWith("rule:")) return { stop: `not_rule_routed:${route.routed_by ?? "unknown"}` };
	const where = await sessionPlacement(reader, entry.client, entry.session, st, c.ok[0], server);
	if (where.stop) return where;
	const named = [...new Set(entry.ids.map((id) => NAMED_PROFILE.exec(st.ranges[id].detail ?? "")?.[1]).filter(Boolean))];
	let target, evidence;
	if (where.place) { target = where.place; evidence = "placement"; }
	else if (named.length > 1) return { stop: `original_ambiguous:${named.join(",")}` };
	else if (named.length === 1) { target = named[0]; evidence = "refusal"; }
	else { target = route.profile; evidence = profile ? "explicit" : "route"; }
	if (profile && target !== profile) return { stop: `${evidence}_conflict:${target}` };
	let held;
	try { held = target === route.profile ? route : await read(c.ok, { profile: target }); } catch (e) { const f = failed(e); if (f) return f; throw e; }
	return { target, evidence, held: held.ranges, routed_by: profile ? "explicit" : route.routed_by };
}

/** Records an attempt on each range (it stays refused) so the next run rotates to other sessions first. */
function noteAttempt(entry, ids, at, attempt) {
	for (const id of ids) entry.st.ranges[id].retry = { at, ...attempt };
	writePrivate(statePath(entry.client, entry.session), JSON.stringify(entry.st));
}

/**
 * run --retry-refused, under the machine lock. First, sessions whose retries were prepared but never drained are queued again.
 * Then, for up to maxSessions sessions with refused ranges (rotating by last attempt): placement() decides the one profile they
 * may go to, the transcript is read once and checked again, ranges the target already holds are adopted, and the others' pending
 * text is rebuilt from exactly the checked bytes under the same range id, pinned to the target, heuristic digest first. The
 * session is queued so the drain consolidates and advances its cursor as usual. digested_to never moves; a range refused again
 * or stopped stays refused with the attempt recorded. Legacy ranges (no span hash) need acceptUnverified.
 */
export async function prepareRefused(server, { reader, session, profile, maxSessions = 10, acceptUnverified = false, now = Date.now() } = {}) {
	reader ??= readServer(loadConfig());
	const report = [], at = new Date(now).toISOString(), pendingDir = path.join(home(), "pending");
	const entries = refusedStates(session);
	for (const entry of entries) {
		if (!entry.prepared.length) continue;
		const pin = entry.st.ranges[entry.prepared[0]].profile;
		// Already queued (say after a consolidation outage): the drain attempts it, so it is reported and its final outcome counts.
		if (inQueue(entry.client, entry.session)) { report.push({ client: entry.client, session: entry.session, result: "queued", ids: entry.prepared, profile: pin ?? null }); continue; }
		const ok = queueTrigger({ ...entry.st.source, client: entry.client, event: "retry_refused", ...(PROFILE.test(pin ?? "") ? { profile: pin } : {}) }, { now });
		report.push({ client: entry.client, session: entry.session, result: ok ? "requeued" : "requeue_failed", ids: entry.prepared, profile: pin ?? null });
	}
	let taken = 0;
	for (const entry of entries.filter((e) => e.ids.length)) {
		if (taken >= maxSessions) break;
		const c = inspectRefused(entry, { profile, acceptUnverified });
		// Ranges whose bytes are not the recorded ones stay refused, with the attempt recorded, and fail the run's exit code.
		if (c.rejected?.length) noteAttempt(entry, c.rejected, at, { result: "stopped", reason: "bytes_changed" });
		if (c.skip) { report.push({ ...row(c), ...(c.rejected?.length ? { result: "rejected" } : {}) }); continue; }
		taken++;
		let place;
		try { place = await placement(server, reader, entry, c, profile); } catch { report.push({ ...row(c), result: "offline" }); break; }
		if (place.refused) {
			const why = refusal(place.refused);
			noteAttempt(entry, c.ok, at, { result: "refused", reason: why.reason, ...(why.detail ? { detail: why.detail } : {}) });
			report.push({ ...row(c), result: "refused_again", reason: why.detail ?? why.reason });
			continue;
		}
		if (place.stop) {
			noteAttempt(entry, c.ok, at, { result: "stopped", reason: place.stop });
			report.push({ ...row(c), result: "stopped", reason: place.stop });
			continue;
		}
		// The one read whose bytes become the text: checked again here, after the network calls.
		const { st } = entry, checked = checkBytes(st, c.ok, c.src);
		const ids = checked.ok ?? [], changed = [...(c.rejected ?? []), ...c.ok.filter((id) => !ids.includes(id))];
		if (changed.length > (c.rejected?.length ?? 0)) noteAttempt(entry, changed.slice(c.rejected?.length ?? 0), at, { result: "stopped", reason: "bytes_changed" });
		let adopted = 0, rebuilt = 0, refusedAgain = null;
		for (const id of ids) {
			const r = st.ranges[id], from = { at, reason: r.reason ?? null, evidence: place.evidence, ...(typeof r.sha256 === "string" ? {} : { unverified_bytes: true }) };
			if (place.held[id]?.consolidated) {
				Object.assign(r, { status: "consolidated", profile: place.target, retried: from });
				delete r.reason; delete r.detail; delete r.retry;
				adopted++;
				continue;
			}
			const span = linesOf(checked.buf, r.start, r.end);
			const messages = extract(entry.client, span.lines, { subagent: st.subagent === true });
			const body = JSON.stringify(heuristicDigest(messages));
			try {
				await server.ingest({ session: { client: entry.client, id: entry.session }, ...(c.repo ? { repo: c.repo } : {}), profile: place.target,
					digests: [{ range_id: id, capture_status: "heuristic", part_id: "-", sha256: sha(body), body }], manifests: [] });
			} catch (e) {
				if (e?.status === 403) { const why = refusal(e); r.retry = { at, result: "refused", reason: why.reason, ...(why.detail ? { detail: why.detail } : {}) }; refusedAgain = why.detail ?? why.reason; continue; }
				// Any other failure: the heuristic digest is best effort; consolidation sends the range again.
			}
			writePrivate(path.join(pendingDir, `${safeName(id)}.txt`), JSON.stringify(messages));
			Object.assign(r, { status: "pending", at: now, profile: place.target, sha256: span.sha256, retried: from });
			delete r.reason; delete r.detail; delete r.retry;
			rebuilt++;
		}
		// Adopted ranges move consolidated_to in the same save, so an interruption before the drain leaves no stale cursor. Saved
		// before the trigger, so the drain reads the pending ranges. The transcript's cursor (digested_to) is unchanged.
		advanceConsolidated(st);
		writePrivate(statePath(entry.client, entry.session), JSON.stringify(st));
		const queued = rebuilt ? queueTrigger({ ...st.source, client: entry.client, event: "retry_refused", profile: place.target }, { now }) || inQueue(entry.client, entry.session) : true;
		report.push({ ...row(c), result: queued ? "retried" : "requeue_failed", profile: place.target, evidence: place.evidence, routed_by: place.routed_by, rebuilt, adopted,
			ids: ids.filter((id) => st.ranges[id].status !== "refused"), ...(changed.length ? { bytes_changed: changed.length } : {}), ...(refusedAgain ? { refused_again: refusedAgain } : {}) });
	}
	return report;
}

/** A report row: no transcript path, repo or buffer. */
const row = (c) => {
	const { client, session, ranges, bytes, legacy, skip, route, ok, cwd, rejected } = c;
	return { client, session, ranges, bytes, legacy, ...(skip ? { skip, cwd } : {}), ...(route ? { route } : {}), ...(ok ? { retryable: ok.length } : {}),
		...(rejected?.length ? { bytes_changed: rejected.length } : {}) };
};

/**
 * The dry run: every session with refused ranges and what a retry would do, by route, plus retries prepared and not yet drained.
 * With routes (and a server), placement() runs too, read-only, to show each session's target profile or why it would stop.
 */
export async function refusedPlan({ session, profile, routes = false, acceptUnverified = false, server, reader } = {}) {
	const rows = [];
	for (const entry of refusedStates(session)) {
		if (!entry.ids.length) { rows.push({ client: entry.client, session: entry.session, ranges: 0, bytes: 0, legacy: 0, prepared: entry.prepared.length, queued: inQueue(entry.client, entry.session) }); continue; }
		const c = inspectRefused(entry, { profile, acceptUnverified: true });
		const out = { ...row(c), ...(entry.prepared.length ? { prepared: entry.prepared.length } : {}) };
		if (c.legacy && !acceptUnverified && !c.skip) out.needs_flag = true;
		if (!c.skip && routes) {
			try {
				const p = await placement(server, reader, entry, c, profile);
				out.profile = p.target ?? (p.stop ? `stop: ${p.stop}` : `refused: ${refusal(p.refused).detail ?? "http_403"}`);
			} catch { out.profile = "unreachable"; }
		}
		rows.push(out);
	}
	return rows;
}

const RETRY_USAGE = (prog) => `usage: ${prog} --retry-refused [--dry-run [--routes]] [--session ID [--profile P]] [--max-sessions N] [--accept-unverified-bytes]\n`
	+ "  re-captures ranges the server refused (HTTP 403) from their transcripts, through the normal drain\n"
	+ "  --accept-unverified-bytes  also retry ranges recorded before span hashes, whose bytes can be checked only by prefix and line edges\n";

/**
 * agent-memory run --retry-refused. Resolves to the exit code from the final range outcomes: 0 only when every range it attempted
 * ended consolidated; 1 when any was refused again, stopped, left pending, or the server was unreachable or the lock held.
 */
export async function retryMain(argv, prog = "agent-memory run", { server, runner, reader } = {}) {
	let dryRun = false, routes = false, acceptUnverified = false, session, profile, maxSessions;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--retry-refused") continue;
		if (a === "--help" || a === "-h") { process.stdout.write(RETRY_USAGE(prog)); return 0; }
		if (a === "--dry-run" && !dryRun) { dryRun = true; continue; }
		if (a === "--routes" && !routes) { routes = true; continue; }
		if (a === "--accept-unverified-bytes" && !acceptUnverified) { acceptUnverified = true; continue; }
		if (a === "--session" && session === undefined && /^[A-Za-z0-9._:-]{1,128}$/.test(argv[i + 1] ?? "")) { session = argv[++i]; continue; }
		if (a === "--profile" && profile === undefined && PROFILE.test(argv[i + 1] ?? "") && argv[i + 1] !== "me") { profile = argv[++i]; continue; }
		if (a === "--max-sessions" && maxSessions === undefined && /^[1-9]\d{0,3}$/.test(argv[i + 1] ?? "")) { maxSessions = Number(argv[++i]); continue; }
		process.stderr.write(`${prog}: unexpected ${JSON.stringify(a)}\n${RETRY_USAGE(prog)}`);
		return 2;
	}
	// An explicit profile places exactly one session, never a whole batch.
	if ((profile && !session) || (routes && !dryRun)) { process.stderr.write(RETRY_USAGE(prog)); return 2; }
	const am = await import("./agent-memory.mjs");
	const out = (s) => process.stdout.write(s);
	if (dryRun) {
		const rows = await refusedPlan({ session, profile, routes, acceptUnverified, server: routes ? server ?? am.httpServer(am.loadConfig()) : null,
			reader: routes ? reader ?? am.readServer(am.loadConfig()) : null });
		const groups = new Map();
		for (const r of rows.filter((x) => x.ranges)) {
			const key = r.skip ? `skip: ${r.skip}` : r.profile ? `profile ${r.profile}` : `route ${r.route}`;
			const g = groups.get(key) ?? { sessions: 0, ranges: 0, bytes: 0 };
			groups.set(key, { sessions: g.sessions + 1, ranges: g.ranges + (r.retryable ?? r.ranges), bytes: g.bytes + r.bytes });
		}
		const refused = rows.filter((r) => r.ranges), total = refused.reduce((n, r) => n + r.ranges, 0), legacy = refused.reduce((n, r) => n + r.legacy, 0);
		const prepared = rows.filter((r) => r.prepared), changed = refused.reduce((n, r) => n + (r.bytes_changed ?? 0), 0);
		out(`${refused.length} session${refused.length === 1 ? "" : "s"} with ${total} refused range${total === 1 ? "" : "s"}.\n`
			+ [...groups].sort((a, b) => b[1].sessions - a[1].sessions).map(([k, g]) => `  ${String(g.sessions).padStart(4)} sessions ${String(g.ranges).padStart(5)} ranges ${mb(g.bytes).padStart(9)}  ${k}`).join("\n") + "\n"
			+ `Legacy ranges with no span hash: ${legacy} of ${total} in ${refused.filter((r) => r.legacy).length} sessions. Their bytes are checked by prefix and line edges only;`
			+ " retrying them needs --accept-unverified-bytes. A range whose recorded hash no longer matches is never retried.\n"
			+ (changed ? `Ranges whose bytes changed since they were recorded: ${changed} (they stay refused).\n` : "")
			+ (prepared.length ? `Prepared retries not yet drained: ${prepared.reduce((n, r) => n + r.prepared, 0)} ranges in ${prepared.length} sessions (the next run queues any that lost their trigger).\n` : "")
			+ refused.filter((r) => r.skip === "no_route").map((r) => `  no route: ${r.client} ${r.session} ran in ${r.cwd ?? "unknown"}\n`).join("")
			+ (routes ? "" : "Profiles are decided at retry time from routing and existing placement; add --routes to ask the server now (read-only).\n")
			+ "Dry run: nothing was written or sent.\n");
		return 0;
	}
	const r = await am.run({ ...(server ? { server } : {}), ...(runner ? { runner, debounceMs: 0 } : {}), retryRefused: { session, profile, maxSessions, acceptUnverified, ...(reader ? { reader } : {}) } });
	if (r.status === "locked") { process.stderr.write("Another run holds the lock; nothing was retried. Try again when it ends.\n"); return 1; }
	const report = r.results?.retry ?? [];
	let failed = 0;
	for (const x of report) {
		// The final outcome of each range this run attempted, from the saved state after the drain.
		const st = x.ids ? readJson(statePath(x.client, x.session), null) : null;
		const left = x.ids ? x.ids.filter((id) => st?.ranges?.[id]?.status !== "consolidated").length : 0;
		if (x.result && (!["retried", "requeued", "queued"].includes(x.result) || left || x.refused_again || x.bytes_changed)) failed++;
		out(`${x.client} ${x.session}: ${x.skip ? `skipped (${x.skip})` : x.result}`
			+ (x.profile ? ` -> ${x.profile}${x.evidence ? ` by ${x.evidence}` : ""}${x.routed_by ? ` (${x.routed_by})` : ""}` : "")
			+ (x.result === "retried" ? `, ${x.rebuilt} rebuilt, ${x.adopted} adopted` : "")
			+ (x.ids ? `, ${x.ids.length - left} of ${x.ids.length} consolidated` : "")
			+ (x.bytes_changed ? `, ${x.bytes_changed} changed on disk` : "")
			+ (x.reason || x.refused_again ? `: ${x.reason ?? x.refused_again}` : "") + "\n");
	}
	if (!report.some((x) => x.result)) out("Nothing to retry.\n");
	return failed || report.some((x) => x.result === "offline") ? 1 : 0;
}
