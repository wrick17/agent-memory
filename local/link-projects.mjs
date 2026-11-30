// `agent-memory link-projects [--dry-run] [--limit N] [--confirm-backup]` (#139): links sessions captured before project tagging
// to their GitHub project. Each session's working directory comes from this machine's capture state (state/<client>/<id>.json,
// source.cwd); its project key comes from placeOf, exactly as capture computes it (read-only git, SSH aliases folded, workspace and
// fixture rules). The server (POST /v1/ingest `links`) routes like capture, plans per session and writes each batch as one
// record_knowledge activity, so undoing that activity removes exactly the links the batch added. Staged: at most --limit new links
// per invocation (default 25); a later invocation continues, since already-linked sessions are skipped. Every real batch is logged
// to <home>/link-projects/<run>.jsonl as an intent before it is sent and a receipt (profile, activity ids) after; an intent left
// without a receipt is sent again first on the next run, and the server replays its original receipt.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { home, loadConfig, placeOf, readJson, repoOf } from "./agent-memory.mjs";

const CLIENTS = ["claude-code", "codex"];
const SESSION = /^[A-Za-z0-9._:-]{1,128}$/;
const BATCH = 25; // the Worker's per-call maximum

/**
 * Every session this machine captured something for, with its project key or why none can be recovered: no_cwd (the state never
 * recorded a working directory), cwd_gone (the directory no longer exists, such as a removed worktree) or no_project (not a GitHub
 * checkout, a fixture, or a checkout above its workspace root).
 */
export async function plan({ config = loadConfig(), root = home() } = {}) {
	const out = [];
	for (const client of CLIENTS) {
		let files = [];
		try { files = fs.readdirSync(path.join(root, "state", client)).filter((f) => f.endsWith(".json")).sort(); } catch { continue; }
		for (const f of files) {
			const st = readJson(path.join(root, "state", client, f), null);
			if (!st?.epoch) continue; // nothing digested, so nothing was uploaded
			const session = typeof st.source?.session === "string" ? st.source.session : f.slice(0, -5);
			if (!SESSION.test(session)) continue;
			const cwd = typeof st.source?.cwd === "string" ? st.source.cwd : null;
			if (!cwd) { out.push({ client, session, reason: "no_cwd" }); continue; }
			if (!fs.existsSync(cwd)) { out.push({ client, session, reason: "cwd_gone" }); continue; }
			const repo = repoOf(cwd);
			const { project } = await placeOf(cwd, repo?.remote, config.capture.workspaces).catch(() => ({}));
			out.push(project ? { client, session, project, repo } : { client, session, reason: "no_project" });
		}
	}
	return out;
}

/** The `links` body to /v1/ingest with the job token; an HTTP failure throws with its status. `origin` is the server it sends to. */
function sender(config) {
	const token = fs.readFileSync(config.token_file, "utf8").trim();
	const send = async (body) => {
		const res = await fetch(new URL("/v1/ingest", config.server), { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
		const r = await res.json().catch(() => null);
		if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}${r?.error?.message ? `: ${r.error.message}` : ""}`), { status: res.status });
		return r;
	};
	return Object.assign(send, { origin: new URL(config.server).origin });
}

/** Intents in the run logs with no receipt: batches that were sent (or about to be) whose reply never arrived (see linkProjects). */
export function pendingIntents(dir) {
	const lines = [];
	let files = [];
	try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort(); } catch { return []; }
	for (const f of files) for (const l of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) { try { if (l) lines.push(JSON.parse(l)); } catch { /* a torn last line */ } }
	const done = new Set(lines.filter((e) => e.kind === "receipt").map((e) => e.id));
	return lines.filter((e) => e.kind === "intent" && !done.has(e.id));
}

/** The destination refused a pinned batch (its profile is not this token's or not active, or it is at another generation): nothing was written. */
const refused = (e) => e?.status >= 400 && e?.status < 500;

/**
 * Sends the plan in batches of one project and one routing input (remote and path, so path rules route each checkout's own
 * sessions). Each new batch is planned by the server (dry run, routed by its repo); unless dryRun, only the sessions it would link,
 * up to the remaining limit, are then sent for real, pinned to the server, profile and generation the dry run named and without the
 * checkout path. The intent is logged before that send and the receipt (profile, activity ids) after it. Every real send carries
 * the remaining allowance as max_links, which the Worker enforces in its transaction and reports the rest as deferred. Intents of
 * earlier runs without a receipt go first: a committed one's receipt is recovered by a dry run of the same batch, which the server
 * answers with the stored receipt (or `expired` once its activity is past retention); an uncommitted one is sent again within the
 * remaining allowance and its receipt marked `resent`: either it never committed, or a point-in-time restore rewound it, and the
 * Worker cannot tell those apart. A pending intent stays pending when no allowance is left, or when its server, profile or
 * generation no longer takes it.
 */
export async function linkProjects({ dryRun = false, limit = BATCH, send, log = () => {}, run = `link-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`, items, pending = [] }) {
	const counts = { linked: 0, would_link: 0, already_linked: 0, other_project: 0, not_found: 0, skipped: 0, no_cwd: 0, cwd_gone: 0, no_project: 0,
		recovered: 0, resent: 0, expired: 0, deferred: 0, blocked: 0 };
	const batches = [];
	let n = 0;
	const record = (id, body, done, how) => {
		const linked = done.results.filter((r) => r.status === "linked").map((r) => r.source);
		if (done.expired) counts.expired++; else if (how === "recovered") counts.recovered++; else counts.linked += linked.length;
		if (how === "resent") counts.resent++;
		if (!done.replayed) counts.deferred += done.results.filter((r) => r.status === "deferred").length;
		const entry = { kind: "receipt", id, at: new Date().toISOString(), profile: done.profile, project: body.links.project, activity_id: done.activity_id ?? null,
			project_activity_id: done.project_activity_id ?? null, linked, ...(how ? { [how]: true } : {}), ...(done.expired ? { expired: true } : {}), ...(done.undone ? { undone: done.undone } : {}) };
		log(entry);
		batches.push(entry);
	};
	const dryOf = (body) => ({ ...body, links: { ...body.links, dry_run: true } });
	if (!dryRun) {
		const open = [];
		for (const p of pending) {
			const probe = p.server === send.origin ? await send(dryOf(p.body)).catch((e) => { if (refused(e)) return null; throw e; }) : null;
			if (!probe) counts.blocked++;
			else if (probe.replayed) record(p.id, p.body, probe, "recovered");
			else open.push(p);
		}
		for (const p of open) {
			if (counts.linked >= limit) { counts.deferred += p.body.links.sessions.length; continue; }
			const body = { ...p.body, links: { ...p.body.links, max_links: Math.min(BATCH, limit - counts.linked) } };
			const done = await send(body).catch((e) => { if (refused(e)) return null; throw e; });
			if (done) record(p.id, p.body, done, done.replayed ? "recovered" : "resent"); else counts.blocked++;
		}
	}
	const groups = new Map();
	for (const it of items) {
		if (it.reason) { counts[it.reason]++; continue; }
		const k = JSON.stringify([it.project, it.repo?.remote ?? null, it.repo?.path ?? null]);
		if (!groups.has(k)) groups.set(k, { project: it.project, repo: it.repo, sessions: [] });
		groups.get(k).sessions.push({ client: it.client, id: it.session });
	}
	for (const g of [...groups.values()].sort((a, b) => a.project.localeCompare(b.project))) {
		for (let i = 0; i < g.sessions.length; i += BATCH) {
			if (!dryRun && counts.linked >= limit) break;
			const chunk = g.sessions.slice(i, i + BATCH);
			const planned = await send({ links: { run, project: g.project, sessions: chunk, dry_run: true }, ...(g.repo ? { repo: g.repo } : {}) });
			const would = planned.replayed ? [] : planned.results.filter((r) => r.status === "would_link").map((r) => r.source);
			for (const r of planned.results) if (r.status !== "would_link" && !planned.replayed) counts[r.status]++;
			if (dryRun) { counts.would_link += would.length; batches.push({ profile: planned.profile, project: g.project, would_link: would.length }); continue; }
			const take = new Set(would.slice(0, limit - counts.linked));
			if (!take.size) continue;
			const id = `${run}:${++n}`;
			const body = { links: { run, project: g.project, sessions: chunk.filter((s) => take.has(`session:${s.client}:${s.id}`)), generation: planned.generation, max_links: take.size }, profile: planned.profile };
			log({ kind: "intent", id, at: new Date().toISOString(), server: send.origin, profile: planned.profile, generation: planned.generation, body });
			record(id, body, await send(body));
		}
	}
	return { run, counts, batches };
}

const USAGE = (prog) => `usage: ${prog} [--dry-run] [--limit N] [--confirm-backup]\n`
	+ "  --dry-run         ask the server what each batch would link; nothing is written\n"
	+ `  --limit N         link at most N sessions in this invocation (default ${BATCH}, at most 1000); run again to continue\n`
	+ "  --confirm-backup  required without --dry-run: you exported the affected profiles first\n";

/** Prints the counts, and for a real run the run log and the undo for each batch. Resolves to the exit code. */
export async function main(argv, prog = "agent-memory link-projects") {
	let dryRun = false, limit = BATCH, backup = false;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--help" || a === "-h") { process.stdout.write(USAGE(prog)); return 0; }
		if (a === "--dry-run") { dryRun = true; continue; }
		if (a === "--confirm-backup") { backup = true; continue; }
		if (a === "--limit" && /^[1-9]\d{0,3}$/.test(argv[i + 1] ?? "") && Number(argv[i + 1]) <= 1000) { limit = Number(argv[++i]); continue; }
		process.stderr.write(`${prog}: unexpected ${JSON.stringify(a)}\n${USAGE(prog)}`);
		return 2;
	}
	if (!dryRun && !backup) {
		process.stderr.write(`${prog}: export the profiles first (dashboard Settings, Backups, Export this profile), then pass --confirm-backup; or use --dry-run\n`);
		return 2;
	}
	const config = loadConfig();
	const dir = path.join(home(), "link-projects");
	if (!dryRun) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const run = `link-${new Date().toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}`, file = path.join(dir, `${run}.jsonl`);
	const log = (entry) => fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	let r;
	try { r = await linkProjects({ dryRun, limit, run, send: sender(config), log, items: await plan({ config }), pending: dryRun ? [] : pendingIntents(dir) }); } catch (e) {
		process.stderr.write(`${prog}: ${e?.message ?? e}${dryRun ? "" : `; batches sent so far are logged in ${file}, and the next run resends any without a receipt`}\n`);
		return 1;
	}
	const c = r.counts;
	process.stdout.write(`${dryRun ? `Would link ${c.would_link}` : `Linked ${c.linked}`} session${(dryRun ? c.would_link : c.linked) === 1 ? "" : "s"}; ${c.already_linked} already linked, ${c.other_project} already tagged with another project, `
		+ `${c.not_found} not captured in the routed profile, ${c.skipped} skipped by the server. Not recoverable here: ${c.no_cwd} with no recorded working directory, `
		+ `${c.cwd_gone} whose directory is gone, ${c.no_project} not in a GitHub project.\n`
		+ (c.recovered || c.resent || c.expired || c.deferred || c.blocked ? `Earlier batches: ${c.recovered} receipts recovered, ${c.resent} sent again (never committed, or reapplied after a point-in-time restore), `
			+ `${c.expired} past activity retention, ${c.blocked} left pending because their server, profile or generation no longer takes them. ${c.deferred} sessions deferred to a later run by --limit.\n` : ""));
	if (dryRun) for (const b of r.batches) process.stdout.write(`  ${b.profile} ${b.project}: would link ${b.would_link}\n`);
	else if (r.batches.length) {
		process.stdout.write(`Run ${r.run}, logged to ${file}. Undo removes exactly one batch's links: POST /api/profiles/<profile>/activity/<activity_id>/undo as the owner, or Undo on that activity in the dashboard. A project the run created has its own activity, which can be undone after its links.\n`);
		for (const b of r.batches) process.stdout.write(`  ${b.profile} activity ${b.activity_id}${b.project_activity_id ? ` (project created in activity ${b.project_activity_id})` : ""}: ${b.linked.length} → ${b.project}\n`);
	}
	return 0;
}
