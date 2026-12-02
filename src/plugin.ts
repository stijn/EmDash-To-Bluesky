import type { StorageCollection } from "emdash";
import type { PluginContext, SandboxedPlugin } from "emdash/plugin";

import { buildPost, DEFAULT_TEMPLATE, findSharedPost, type BlobRef, type FeedItem } from "./post";

/**
 * Posts an article to Bluesky the first time it is published.
 *
 * Every new article joins a queue. The queue sends one article at a time and
 * keeps the minimum gap between posts that the settings ask for (0 sends right
 * away). A failed post is tried again after the set number of minutes, up to
 * the set number of times. Before it posts, the plugin can read the account's
 * latest posts on Bluesky and skip an article that is already there, also when
 * it was shared by hand.
 *
 * A row is claimed before anything is sent. A crash can leave a row "pending".
 * With the Bluesky check on, such a row is looked at again after 10 minutes:
 * the check stops it from being posted twice. With the check off, it waits for
 * the admin's Send button, as before.
 *
 * A sandbox allows 30 subrequests per run from EmDash 1.5, and every storage,
 * settings, content, media, cron and kv call counts as well as every fetch. A
 * publish uses at most 18, a queue run at most 16 and a send from the admin at
 * most 13. Count again before adding a call.
 */

type ShareStatus = "queued" | "pending" | "shared" | "duplicate" | "failed" | "skipped";

/** One record per article, keyed "<collection>:<translation group or id>". */
interface ShareRecord {
	collection: string;
	id: string;
	title: string;
	status: ShareStatus;
	uri?: string;
	/** Why the post failed, why it was not sent, or why the thumbnail was left off. */
	note?: string;
	updatedAt: string;
	/**
	 * When the queue looks at this row next. Queued: its place in the line.
	 * Failed: the next retry. Pending: when an interrupted send is checked.
	 * Null when nothing happens by itself.
	 */
	dueAt?: string | null;
	/** Failed sends so far, for the retry limit. */
	attempts?: number;
}

interface Entry {
	id: string;
	slug?: string | null;
	status?: string;
	locale?: string | null;
	publishedAt?: string | null;
	translationGroup?: string | null;
	data?: Record<string, unknown>;
}

interface Settings {
	handle?: string;
	appPassword?: string;
	collections: string;
	template: string;
	/** Minimum minutes between two posts. 0 sends right away. */
	spacingMinutes: number;
	/** Minutes before a failed post is tried again. 0 turns retries off. */
	retryMinutes: number;
	/** How many times a failed post is tried again. */
	maxRetries: number;
	/** Read the account's latest posts first and skip an article that is already there. */
	checkDuplicates: boolean;
	/** Why the settings could not be read, such as a missing encryption key. */
	readError?: string;
}

type Row = { id: string; data: ShareRecord };

const API = "https://bsky.social/xrpc";
/** Bluesky's limit for a link card's thumbnail. */
const MAX_THUMB_BYTES = 1_000_000;
const DEFAULT_COLLECTIONS = "posts";
const DEFAULTS = { spacingMinutes: 0, retryMinutes: 15, maxRetries: 3, checkDuplicates: true };
const SINCE_KEY = "state:since";
/** When this plugin last posted, for the gap between posts. */
const LAST_POST_KEY = "state:lastPostAt";
const ADMIN_LIMIT = 50;
/** How many of the account's latest posts the duplicate check reads (Bluesky allows 100). */
const FEED_LIMIT = 50;
/** Rows the queue can be waiting on. */
const WORK_STATUSES: ShareStatus[] = ["queued", "failed", "pending"];
/** A send that has not finished after this long was interrupted. */
const STALE_PENDING_MS = 10 * 60_000;
const MINUTE = 60_000;
/** A Worker's after-response work ends at 30 s. Stop before that. */
const HOOK_TIMEOUT = 25_000;
/** Queue runs are one-shot cron tasks named "drain-<UTC minute>". */
const DRAIN_PREFIX = "drain-";

const iso = (time: number) => new Date(time).toISOString();

function sharesOf(ctx: PluginContext) {
	return ctx.storage.shares as StorageCollection<ShareRecord>;
}

function shareKey(collection: string, entry: Entry) {
	return `${collection}:${entry.translationGroup || entry.id}`;
}

function titleOf(entry: Entry) {
	const title = entry.data?.title;
	return typeof title === "string" && title ? title : (entry.slug ?? entry.id);
}

/** All settings in one call, to stay within the subrequest limit. */
async function readSettings(ctx: PluginContext): Promise<Settings> {
	try {
		const values = new Map((await ctx.settings.list()).map(({ key, value }) => [key, value]));
		const text = (key: string) => {
			const value = values.get(key);
			return typeof value === "string" ? value : undefined;
		};
		const number = (key: string, fallback: number, min: number, max: number) => {
			const value = values.get(key);
			const parsed =
				typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
			return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
		};
		const flag = (key: string, fallback: boolean) => {
			const value = values.get(key);
			if (typeof value === "boolean") return value;
			if (value === "true") return true;
			if (value === "false") return false;
			return fallback;
		};
		return {
			handle: text("handle")?.trim().replace(/^@/, ""),
			appPassword: text("appPassword")?.trim(),
			collections: text("collections") ?? DEFAULT_COLLECTIONS,
			template: text("template") || DEFAULT_TEMPLATE,
			spacingMinutes: number("spacingMinutes", DEFAULTS.spacingMinutes, 0, 1440),
			retryMinutes: number("retryMinutes", DEFAULTS.retryMinutes, 0, 1440),
			maxRetries: Math.floor(number("maxRetries", DEFAULTS.maxRetries, 0, 10)),
			checkDuplicates: flag("checkDuplicates", DEFAULTS.checkDuplicates),
		};
	} catch (error) {
		return {
			collections: DEFAULT_COLLECTIONS,
			template: DEFAULT_TEMPLATE,
			...DEFAULTS,
			readError: `The settings could not be read: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function isCollectionAllowed(settings: Settings, collection: string) {
	return settings.collections
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.includes(collection.toLowerCase());
}

/** Only Bluesky's error code and message: never the request, which holds the password. */
async function apiError(step: string, response: Response) {
	let detail = "";
	try {
		const body = (await response.json()) as { error?: unknown; message?: unknown };
		detail = [body.error, body.message].filter((part) => typeof part === "string").join(": ");
	} catch {
		// Not JSON: the status is all there is.
	}
	return new Error(`${step}: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
}

async function sendJson<T>(ctx: PluginContext, method: string, body: unknown, jwt?: string) {
	const response = await ctx.http!.fetch(`${API}/${method}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
		},
		body: JSON.stringify(body),
	});
	if (!response.ok) throw await apiError(method, response);
	return (await response.json()) as T;
}

async function getJson<T>(ctx: PluginContext, method: string, params: Record<string, string>, jwt: string) {
	const response = await ctx.http!.fetch(`${API}/${method}?${new URLSearchParams(params)}`, {
		method: "GET",
		headers: { Authorization: `Bearer ${jwt}` },
	});
	if (!response.ok) throw await apiError(method, response);
	return (await response.json()) as T;
}

/** The featured image as a card thumbnail. A missing thumbnail must not stop the post. */
async function uploadThumb(
	ctx: PluginContext,
	entry: Entry,
	jwt: string,
): Promise<{ thumb?: BlobRef; note?: string }> {
	const image = entry.data?.featured_image as { id?: unknown; provider?: unknown } | null | undefined;
	if (typeof image?.id !== "string" || !image.id) return {};
	if (image.provider && image.provider !== "local") return {};
	try {
		const media = await ctx.media!.readBytes!(image.id, { maxBytes: MAX_THUMB_BYTES });
		const response = await ctx.http!.fetch(`${API}/com.atproto.repo.uploadBlob`, {
			method: "POST",
			headers: { "Content-Type": media.mimeType, Authorization: `Bearer ${jwt}` },
			body: media.bytes as unknown as BodyInit,
		});
		if (!response.ok) throw await apiError("uploadBlob", response);
		const { blob } = (await response.json()) as { blob: BlobRef };
		return { thumb: blob };
	} catch (error) {
		ctx.log.warn(`bluesky-share: posting without a thumbnail: ${String(error)}`);
		return { note: "No thumbnail: the image could not be sent (it may be over 1 MB). / サムネイルなし：画像を送れませんでした（1 MB を超えている可能性があります）。" };
	}
}

/**
 * Sends the post and returns its AT URI. With the duplicate check on, an
 * article that is already on the account returns that post instead. Throws on
 * failure, also when the check itself fails: posting blind could post twice.
 */
async function send(
	ctx: PluginContext,
	collection: string,
	entry: Entry,
	settings: Settings & { handle: string; appPassword: string },
): Promise<{ uri: string; note?: string; duplicate?: boolean }> {
	const url = await ctx.content!.getPublicUrl!(collection, entry.id);
	if (!url) throw new Error("The entry has no public URL.");
	const session = await sendJson<{ accessJwt: string; did: string }>(
		ctx,
		"com.atproto.server.createSession",
		{ identifier: settings.handle, password: settings.appPassword },
	);
	if (settings.checkDuplicates) {
		const { feed } = await getJson<{ feed?: FeedItem[] }>(
			ctx,
			"app.bsky.feed.getAuthorFeed",
			{ actor: session.did, limit: String(FEED_LIMIT), filter: "posts_no_replies" },
			session.accessJwt,
		);
		const existing = findSharedPost(feed ?? [], session.did, url);
		if (existing) return { uri: existing, duplicate: true };
	}
	const { thumb, note } = await uploadThumb(ctx, entry, session.accessJwt);
	const excerpt = entry.data?.excerpt;
	const record = buildPost(settings.template, {
		title: titleOf(entry),
		url,
		excerpt: typeof excerpt === "string" ? excerpt : undefined,
		locale: entry.locale,
		thumb,
		now: new Date().toISOString(),
	});
	const created = await sendJson<{ uri: string }>(
		ctx,
		"com.atproto.repo.createRecord",
		{ repo: session.did, collection: "app.bsky.feed.post", record },
		session.accessJwt,
	);
	return { uri: created.uri, note };
}

/**
 * Sends a claimed row and saves how it went. A failure gets a retry time while
 * retries are left. Never throws: publishing must not depend on this.
 */
async function sendAndRecord(
	ctx: PluginContext,
	key: string,
	collection: string,
	entry: Entry,
	settings: Settings,
	attemptsSoFar: number,
	now: number,
): Promise<ShareRecord> {
	const base = { collection, id: entry.id, title: titleOf(entry) };
	let record: ShareRecord;
	try {
		if (settings.readError) throw new Error(settings.readError);
		const { handle, appPassword } = settings;
		if (!handle || !appPassword) {
			record = {
				...base,
				status: "skipped",
				note: "The handle or app password is not set. / ハンドルかアプリパスワードが未設定です。",
				updatedAt: iso(now),
				dueAt: null,
			};
		} else {
			const result = await send(ctx, collection, entry, { ...settings, handle, appPassword });
			record = result.duplicate
				? {
						...base,
						status: "duplicate",
						uri: result.uri,
						note: "Already on Bluesky, so not posted again. / すでに Bluesky にあるため、投稿しませんでした。",
						updatedAt: iso(now),
						dueAt: null,
					}
				: { ...base, status: "shared", uri: result.uri, note: result.note, updatedAt: iso(now), dueAt: null };
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.log.error(`bluesky-share: could not post ${collection}/${entry.id}: ${message}`);
		const attempts = attemptsSoFar + 1;
		const retry = settings.retryMinutes > 0 && attempts <= settings.maxRetries;
		record = {
			...base,
			status: "failed",
			note: retry
				? `${message} (retry ${attempts} of ${settings.maxRetries} in ${settings.retryMinutes} min)`
				: message,
			attempts,
			updatedAt: iso(now),
			dueAt: retry ? iso(now + settings.retryMinutes * MINUTE) : null,
		};
	}
	await sharesOf(ctx).put(key, record);
	if (record.status === "shared") await ctx.kv.set(LAST_POST_KEY, iso(now));
	return record;
}

/** Claims one due row and sends it. Undefined when another run claimed it first. */
async function processRow(ctx: PluginContext, row: Row, settings: Settings, now: number) {
	const shares = sharesOf(ctx);
	const claim = await shares.updateIf(row.id, {
		where: { status: row.data.status, dueAt: row.data.dueAt! },
		set: {
			status: "pending",
			updatedAt: iso(now),
			// Only a row that will be checked on Bluesky may be picked up again after a crash.
			dueAt: settings.checkDuplicates ? iso(now + STALE_PENDING_MS) : null,
		},
	});
	if (!claim.applied) return undefined;
	const entry = (await ctx.content!.get(row.data.collection, row.data.id)) as Entry | null;
	if (!entry || entry.status !== "published") {
		const record: ShareRecord = {
			...row.data,
			status: "skipped",
			note: "The article is not published any more. / 記事が公開されていません。",
			updatedAt: iso(now),
			dueAt: null,
		};
		await shares.put(row.id, record);
		return record;
	}
	return sendAndRecord(ctx, row.id, row.data.collection, entry, settings, row.data.attempts ?? 0, now);
}

/** Wakes the queue at `at` (rounded up to the minute), unless that is the run going on now. */
async function scheduleDrain(ctx: PluginContext, at: number, runningTask?: string) {
	let minute = Math.ceil(at / MINUTE) * MINUTE;
	const nameFor = (time: number) => `${DRAIN_PREFIX}${iso(time).slice(0, 16).replace(/\D/g, "")}`;
	// A one-shot task is deleted when its run ends, so the running task can't be reused.
	if (nameFor(minute) === runningTask) minute += MINUTE;
	await ctx.cron?.schedule(nameFor(minute), { schedule: iso(minute) });
}

/**
 * Sends the first due row, if the gap since the last post allows it, and
 * schedules the next run for whatever is left.
 */
async function drain(ctx: PluginContext, settings: Settings, now: number, runningTask?: string) {
	const { items } = await sharesOf(ctx).query({
		where: { status: { in: WORK_STATUSES } },
		orderBy: { dueAt: "asc" },
		limit: 100,
	});
	let rows = items
		.filter(({ data }) => typeof data.dueAt === "string")
		.filter(({ data }) => data.status !== "pending" || settings.checkDuplicates)
		.sort((a, b) => Date.parse(a.data.dueAt!) - Date.parse(b.data.dueAt!));
	if (rows.length === 0) return;

	const lastPost = await ctx.kv.get<string>(LAST_POST_KEY);
	let readyAt = lastPost ? Date.parse(lastPost) + settings.spacingMinutes * MINUTE : 0;
	const [first] = rows;
	if (first && Math.max(Date.parse(first.data.dueAt!), readyAt) <= now) {
		rows = rows.slice(1);
		// If this run dies mid-send, this wake-up checks the row on Bluesky later.
		if (settings.checkDuplicates) await scheduleDrain(ctx, now + STALE_PENDING_MS, runningTask);
		const result = await processRow(ctx, first, settings, now);
		if (result?.status === "shared") readyAt = now + settings.spacingMinutes * MINUTE;
		if (typeof result?.dueAt === "string") rows.push({ id: first.id, data: result });
	}
	const next = Math.min(...rows.map(({ data }) => Date.parse(data.dueAt!)));
	if (Number.isFinite(next)) await scheduleDrain(ctx, Math.max(next, readyAt, now), runningTask);
}

async function shareOnPublish(ctx: PluginContext, collection: string, entry: Entry) {
	if (entry.status !== "published") return;
	const settings = await readSettings(ctx);
	if (!isCollectionAllowed(settings, collection)) return;

	// Republishing keeps publishedAt, so an article from before the plugin was
	// installed is still old when it is edited and republished.
	const since = await ctx.kv.get<string>(SINCE_KEY);
	if (!since || !entry.publishedAt || Date.parse(entry.publishedAt) < Date.parse(since)) return;

	const now = Date.now();
	const claim = await sharesOf(ctx).compareAndSet(shareKey(collection, entry), null, {
		collection,
		id: entry.id,
		title: titleOf(entry),
		status: "queued",
		updatedAt: iso(now),
		dueAt: iso(now),
	});
	if (!claim.applied) return;
	await drain(ctx, settings, now);
}

/** The start line for "new". Kept when the plugin is switched off and on again. */
async function markStart(ctx: PluginContext) {
	await ctx.kv.compareAndSet(SINCE_KEY, null, new Date().toISOString());
}

// ── Admin page ──────────────────────────────────────────────────

const STATUS_LABEL: Record<ShareStatus, string> = {
	queued: "Waiting / 待機中",
	pending: "Interrupted? / 中断の可能性",
	shared: "Shared / 投稿済み",
	duplicate: "Already on Bluesky / 投稿済み（既存）",
	failed: "Failed / 失敗",
	skipped: "Not sent / 未送信",
};

function postLink(uri: string | undefined) {
	const match = uri?.match(/^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
	return match ? `https://bsky.app/profile/${match[1]}/post/${match[2]}` : undefined;
}

async function sharesPage(
	ctx: PluginContext,
	toast?: { type: "success" | "error"; message: string },
	/** Rows to show without reading them again, when a run has used up its subrequests. */
	known?: Row[],
) {
	const items =
		known ?? (await sharesOf(ctx).query({ orderBy: { updatedAt: "desc" }, limit: ADMIN_LIMIT })).items;
	return {
		blocks: [
			{ type: "header", text: "Bluesky Share" },
			{
				type: "context",
				text: "New articles are posted once, when first published, with the gap and retries set in the settings. “Next” shows when a waiting or failed row is tried. Send now skips the wait. / 新しい記事を、最初の公開時に 1 回だけ投稿します。間隔と再試行は設定で決めます。",
			},
			{
				type: "table",
				page_action_id: "shares_page",
				columns: [
					{ key: "title", label: "Article / 記事" },
					{ key: "status", label: "Status / 状態", format: "badge" },
					{ key: "note", label: "Note / メモ" },
					{ key: "dueAt", label: "Next / 次回", format: "relative_time" },
					{ key: "updatedAt", label: "Updated / 更新", format: "relative_time" },
					{ key: "action", label: "Action / 操作", format: "element" },
				],
				rows: items.map(({ id, data }) => {
					const link = postLink(data.uri);
					const waiting = data.status === "queued" || data.status === "failed" || data.status === "pending";
					return {
						title: data.title,
						status: STATUS_LABEL[data.status] ?? data.status,
						note: data.note ?? "",
						dueAt: waiting && data.dueAt ? data.dueAt : "",
						updatedAt: data.updatedAt,
						action: link
							? { type: "link", label: "Open / 開く", target: { kind: "external", url: link } }
							: { type: "button", action_id: "send", label: "Send now / 今すぐ送る", value: id },
					};
				}),
				empty_text: "Nothing yet. / まだありません。",
			},
		],
		...(toast ? { toast } : {}),
	};
}

async function resend(ctx: PluginContext, key: string) {
	const current = await sharesOf(ctx).getVersioned(key);
	if (!current || current.value.status === "shared" || current.value.status === "duplicate") return sharesPage(ctx);
	const entry = (await ctx.content!.get(current.value.collection, current.value.id)) as Entry | null;
	if (!entry || entry.status !== "published") {
		return sharesPage(ctx, { type: "error", message: "This article is not published. / この記事は公開されていません。" });
	}
	// Two presses (or two admins, or the queue) must not post twice.
	const claim = await sharesOf(ctx).compareAndSet(key, current.revision, {
		...current.value,
		status: "pending",
		updatedAt: new Date().toISOString(),
		dueAt: null,
	});
	if (!claim.applied) return sharesPage(ctx);
	const settings = await readSettings(ctx);
	// A send by hand starts the retry count again.
	const after = await sendAndRecord(ctx, key, current.value.collection, entry, settings, 0, Date.now());
	// Only this row: reading the whole list would use subrequests for nothing.
	// Opening the page again shows the rest.
	return sharesPage(
		ctx,
		after.status === "shared"
			? { type: "success", message: "Posted. / 投稿しました。" }
			: after.status === "duplicate"
				? { type: "success", message: "Already on Bluesky: linked, not posted again. / すでに Bluesky にあります。" }
				: { type: "error", message: after.note ?? "Could not post. / 投稿できませんでした。" },
		[{ id: key, data: after }],
	);
}

const plugin: SandboxedPlugin = {
	hooks: {
		"plugin:install": async (_event, ctx) => markStart(ctx),
		"plugin:activate": async (_event, ctx) => markStart(ctx),
		"content:afterPublish": {
			timeout: HOOK_TIMEOUT,
			handler: async (event, ctx) => {
				await shareOnPublish(ctx, event.collection, event.content as unknown as Entry);
			},
		},
		cron: async (event, ctx) => {
			if (!event.name.startsWith(DRAIN_PREFIX)) return;
			const settings = await readSettings(ctx);
			// The task never runs before its time, so its time is a safe floor for "now".
			const scheduled = Date.parse(event.scheduledAt);
			const now = Math.max(Date.now(), Number.isFinite(scheduled) ? scheduled : 0);
			await drain(ctx, settings, now, event.name);
		},
	},
	routes: {
		admin: {
			handler: async (routeCtx, ctx) => {
				const input = routeCtx.input as { type?: unknown; action_id?: unknown; value?: unknown } | null;
				if (input?.type === "block_action" && input.action_id === "send" && typeof input.value === "string") {
					return resend(ctx, input.value);
				}
				return sharesPage(ctx);
			},
		},
	},
};

export default plugin;
