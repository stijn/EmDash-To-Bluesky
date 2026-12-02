import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import { afterEach, describe, expect, it } from "vitest";

const API = "https://bsky.social/xrpc";
const SITE = "https://example.com";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const BLOB = { $type: "blob", ref: { $link: "bafk" }, mimeType: "image/png", size: 11 };
const POST_URI = "at://did:plc:me/app.bsky.feed.post/abc";
const FEED = `${API}/app.bsky.feed.getAuthorFeed?actor=did%3Aplc%3Ame&limit=50&filter=posts_no_replies`;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let host: PluginRuntimeTestHost | undefined;

afterEach(async () => {
	await host?.dispose();
	host = undefined;
});

async function setup({ configured = true } = {}) {
	host = await createPluginRuntimeTestHost({
		site: { url: SITE, name: "Site", locale: "ja" },
		i18n: { defaultLocale: "ja", locales: ["ja", "en"] } as never,
	});
	await host.fixtures.collection({
		slug: "posts",
		label: "Posts",
		urlPattern: "/posts/{slug}",
		supports: ["drafts", "revisions"],
		fields: [
			{ slug: "title", label: "Title", type: "string" },
			{ slug: "excerpt", label: "Excerpt", type: "text" },
			{ slug: "featured_image", label: "Image", type: "image" },
		],
	} as never);
	await host.actions.plugin.activate();
	if (configured) {
		await host.fixtures.plugin.setting("handle", "example.com");
		await host.fixtures.plugin.setting("appPassword", "aaaa-bbbb-cccc-dddd");
	}
	return host;
}

async function respondOk(h: PluginRuntimeTestHost, { thumb = false } = {}) {
	await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
	await h.http.respond(FEED, json({ feed: [] }));
	if (thumb) await h.http.respond(`${API}/com.atproto.repo.uploadBlob`, json({ blob: BLOB }));
	await h.http.respond(`${API}/com.atproto.repo.createRecord`, json({ uri: POST_URI, cid: "c" }));
}

async function draft(h: PluginRuntimeTestHost, data: Record<string, unknown> = {}) {
	return h.fixtures.content("posts", {
		slug: "hello",
		status: "draft",
		locale: "ja",
		data: { title: "こんにちは", ...data },
	});
}

async function publish(h: PluginRuntimeTestHost, id: string) {
	const result = await h.actions.content.publish("posts", id);
	expect(result.success).toBe(true);
	await h.waitForDeferredTasks();
}

const sent = (h: PluginRuntimeTestHost, method: string) =>
	h.http.requests().filter((request) => request.url === `${API}/${method}`);
const created = (h: PluginRuntimeTestHost) => sent(h, "com.atproto.repo.createRecord");
const bodyOf = (request: { body: Uint8Array }) => JSON.parse(new TextDecoder().decode(request.body));

async function onlyShare(h: PluginRuntimeTestHost) {
	const shares = await h.inspect.storage.list<{ status: string; note?: string; uri?: string }>("shares");
	expect(shares).toHaveLength(1);
	return shares[0]!;
}

describe("content:afterPublish", () => {
	it("reads the post text and collections from one settings read", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("template", "New: {title} {url}");
		await h.fixtures.plugin.setting("collections", " Pages, POSTS ");
		await respondOk(h);
		const entry = await draft(h);
		await publish(h, entry.id);

		expect(bodyOf(created(h)[0]!).record.text).toBe(`New: こんにちは ${SITE}/posts/hello`);
	});

	it("leaves out a collection that isn't in the setting", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("collections", "pages");
		await respondOk(h);
		const entry = await draft(h);
		await publish(h, entry.id);

		expect(created(h)).toHaveLength(0);
		expect(await h.inspect.storage.list("shares")).toHaveLength(0);
	});

	it("posts a new article once, with a working link", async () => {
		const h = await setup();
		await respondOk(h);
		const entry = await draft(h);
		await publish(h, entry.id);

		expect(created(h)).toHaveLength(1);
		const { record, repo } = bodyOf(created(h)[0]!);
		const url = `${SITE}/posts/hello`;
		expect(repo).toBe("did:plc:me");
		expect(record.text).toBe(`こんにちは\n\n${url}`);
		expect(record.facets[0].features[0].uri).toBe(url);
		expect(record.embed.external.uri).toBe(url);
		expect(record.embed.external.thumb).toBeUndefined();
		const share = await onlyShare(h);
		expect(share.data.status).toBe("shared");
		expect(share.data.uri).toBe(POST_URI);

		// Publishing again must not post again.
		await publish(h, entry.id);
		expect(created(h)).toHaveLength(1);
	});

	it("attaches the featured image as the card thumbnail", async () => {
		const h = await setup();
		await respondOk(h, { thumb: true });
		const media = await h.fixtures.media({ filename: "t.png", mimeType: "image/png", bytes: PNG, width: 1200, height: 630 });
		const entry = await draft(h, { featured_image: { id: media.id, provider: "local" } });
		await publish(h, entry.id);

		const [upload] = sent(h, "com.atproto.repo.uploadBlob");
		expect(upload?.headers["content-type"] ?? upload?.headers["Content-Type"]).toBe("image/png");
		expect(bodyOf(created(h)[0]!).record.embed.external.thumb).toEqual(BLOB);
	});

	it("still posts when the thumbnail cannot be sent", async () => {
		const h = await setup();
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(FEED, json({ feed: [] }));
		await h.http.respond(`${API}/com.atproto.repo.uploadBlob`, json({ error: "BlobTooLarge" }, 400));
		await h.http.respond(`${API}/com.atproto.repo.createRecord`, json({ uri: POST_URI, cid: "c" }));
		const media = await h.fixtures.media({ filename: "t.png", mimeType: "image/png", bytes: PNG, width: 1200, height: 630 });
		const entry = await draft(h, { featured_image: { id: media.id, provider: "local" } });
		await publish(h, entry.id);

		expect(bodyOf(created(h)[0]!).record.embed.external.thumb).toBeUndefined();
		const share = await onlyShare(h);
		expect(share.data.status).toBe("shared");
		expect(share.data.note).toContain("No thumbnail");
	});

	it("does not post an article that was published before the plugin started", async () => {
		const h = await setup();
		const old = await h.fixtures.content("posts", {
			slug: "old",
			status: "published",
			publishedAt: "2020-01-01T00:00:00.000Z",
			data: { title: "古い記事" },
		});
		await publish(h, old.id);
		expect(h.http.requests()).toHaveLength(0);
		expect(await h.inspect.storage.list("shares")).toHaveLength(0);
	});

	it("ignores collections that are not selected", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("collections", "works");
		const entry = await draft(h);
		await publish(h, entry.id);
		expect(h.http.requests()).toHaveLength(0);
		expect(await h.inspect.storage.list("shares")).toHaveLength(0);
	});

	it("records an unconfigured site as not sent, and sends nothing", async () => {
		const h = await setup({ configured: false });
		const entry = await draft(h);
		await publish(h, entry.id);
		expect(h.http.requests()).toHaveLength(0);
		expect((await onlyShare(h)).data.status).toBe("skipped");
	});

	it("records a failure, keeps the password out of it, and does not resend on republish", async () => {
		const h = await setup();
		await h.http.respond(
			`${API}/com.atproto.server.createSession`,
			json({ error: "AuthenticationRequired", message: "Invalid identifier or password" }, 401),
		);
		const entry = await draft(h);
		await publish(h, entry.id);

		const share = await onlyShare(h);
		expect(share.data.status).toBe("failed");
		expect(share.data.note).toContain("Invalid identifier or password");
		expect(JSON.stringify(share)).not.toContain("aaaa-bbbb");

		await publish(h, entry.id);
		expect(sent(h, "com.atproto.server.createSession")).toHaveLength(1);
	});
});

describe("translations", () => {
	it("posts once for an article and its translation", async () => {
		const h = await setup();
		await respondOk(h);
		const entry = await draft(h);
		await publish(h, entry.id);
		const english = await h.fixtures.content("posts", {
			slug: "hello",
			status: "draft",
			locale: "en",
			translationOf: entry.id,
			data: { title: "Hello" },
		});
		await publish(h, english.id);
		expect(created(h)).toHaveLength(1);
	});

	it("links to the English page when the English version is published first", async () => {
		const h = await setup();
		await respondOk(h);
		const entry = await h.fixtures.content("posts", {
			slug: "hello",
			status: "draft",
			locale: "en",
			data: { title: "Hello" },
		});
		await publish(h, entry.id);
		const { record } = bodyOf(created(h)[0]!);
		expect(record.embed.external.uri).toBe(`${SITE}/en/posts/hello`);
		expect(record.langs).toEqual(["en"]);
	});
});

describe("admin page", () => {
	it("sends a failed article again, and only once", async () => {
		const h = await setup();
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ error: "Oops" }, 500));
		const entry = await draft(h);
		await publish(h, entry.id);
		const share = await onlyShare(h);
		expect(share.data.status).toBe("failed");

		await respondOk(h);
		const page = await h.admin.act("/shares", "send", { value: share.id });
		expect(page.toast?.type).toBe("success");
		expect(created(h)).toHaveLength(1);
		expect((await onlyShare(h)).data.status).toBe("shared");

		await h.admin.act("/shares", "send", { value: share.id });
		expect(created(h)).toHaveLength(1);
	});

	it("shows the list with a link to the post", async () => {
		const h = await setup();
		await respondOk(h);
		const entry = await draft(h);
		await publish(h, entry.id);
		const page = await h.admin.loadPage("/shares");
		expect(JSON.stringify(page.blocks)).toContain("https://bsky.app/profile/did:plc:me/post/abc");
	});
});

const MINUTE = 60_000;
const later = (minutes: number) => new Date(Date.now() + minutes * MINUTE);

async function publishNew(h: PluginRuntimeTestHost, slug: string, title = slug) {
	const entry = await h.fixtures.content("posts", { slug, status: "draft", locale: "ja", data: { title } });
	await publish(h, entry.id);
	return entry;
}

async function shareFor(h: PluginRuntimeTestHost, id: string) {
	const rows = await h.inspect.storage.list<{ id: string; status: string; note?: string; uri?: string; dueAt?: string | null; attempts?: number }>("shares");
	const row = rows.find((share) => share.data.id === id);
	expect(row).toBeDefined();
	return row!.data;
}

describe("gap between posts", () => {
	it("queues the next article and sends it when the gap has passed", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("spacingMinutes", 60);
		await respondOk(h);
		await respondOk(h);
		const first = await publishNew(h, "one");
		const second = await publishNew(h, "two");

		expect(created(h)).toHaveLength(1);
		expect((await shareFor(h, first.id)).status).toBe("shared");
		const waiting = await shareFor(h, second.id);
		expect(waiting.status).toBe("queued");
		expect((await h.inspect.scheduledTasks()).length).toBeGreaterThan(0);

		// Too early: still waiting.
		h.scheduled.setTime(later(30));
		await h.scheduled.run();
		await h.waitForDeferredTasks();
		expect(created(h)).toHaveLength(1);

		h.scheduled.setTime(later(61));
		await h.scheduled.run();
		await h.waitForDeferredTasks();
		expect(created(h)).toHaveLength(2);
		expect((await shareFor(h, second.id)).status).toBe("shared");
	});

	it("posts right away with a gap of 0", async () => {
		const h = await setup();
		await respondOk(h);
		await respondOk(h);
		await publishNew(h, "one");
		await publishNew(h, "two");
		expect(created(h)).toHaveLength(2);
	});

	it("sends a waiting article at once with Send now", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("spacingMinutes", 120);
		await respondOk(h);
		await respondOk(h);
		await publishNew(h, "one");
		const second = await publishNew(h, "two");
		const rows = await h.inspect.storage.list<{ id: string }>("shares");
		const key = rows.find((row) => row.data.id === second.id)!.id;

		const page = await h.admin.act("/shares", "send", { value: key });
		expect(page.toast?.type).toBe("success");
		expect(created(h)).toHaveLength(2);
	});
});

describe("retries", () => {
	it("tries a failed post again after the set minutes", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("retryMinutes", 10);
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ error: "UpstreamFailure" }, 502));
		const entry = await publishNew(h, "one");
		const failed = await shareFor(h, entry.id);
		expect(failed.status).toBe("failed");
		expect(failed.attempts).toBe(1);
		expect(failed.note).toContain("retry 1 of 3 in 10 min");
		expect(typeof failed.dueAt).toBe("string");

		await respondOk(h);
		h.scheduled.setTime(later(11));
		await h.scheduled.run();
		await h.waitForDeferredTasks();
		expect(created(h)).toHaveLength(1);
		expect((await shareFor(h, entry.id)).status).toBe("shared");
	});

	it("stops after the set number of retries", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("retryMinutes", 5);
		await h.fixtures.plugin.setting("maxRetries", 1);
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ error: "UpstreamFailure" }, 502));
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ error: "UpstreamFailure" }, 502));
		const entry = await publishNew(h, "one");

		h.scheduled.setTime(later(6));
		await h.scheduled.run();
		await h.waitForDeferredTasks();
		const share = await shareFor(h, entry.id);
		expect(share.status).toBe("failed");
		expect(share.attempts).toBe(2);
		expect(share.dueAt ?? null).toBeNull();
		expect(sent(h, "com.atproto.server.createSession")).toHaveLength(2);

		h.scheduled.setTime(later(60));
		await h.scheduled.run();
		await h.waitForDeferredTasks();
		expect(sent(h, "com.atproto.server.createSession")).toHaveLength(2);
	});

	it("does not retry with retries set to 0 minutes", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("retryMinutes", 0);
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ error: "UpstreamFailure" }, 502));
		const entry = await publishNew(h, "one");
		expect((await shareFor(h, entry.id)).dueAt ?? null).toBeNull();
	});
});

describe("check on Bluesky", () => {
	it("does not post an article that is already on the account, also when shared by hand", async () => {
		const h = await setup();
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(
			FEED,
			json({
				feed: [
					{
						post: {
							uri: "at://did:plc:me/app.bsky.feed.post/byhand",
							author: { did: "did:plc:me" },
							record: { text: "example.com/posts/one", embed: { external: { uri: "https://www.example.com/posts/one/" } } },
						},
					},
				],
			}),
		);
		await h.http.respond(`${API}/com.atproto.repo.createRecord`, json({ uri: POST_URI, cid: "c" }));
		const entry = await publishNew(h, "one");

		expect(created(h)).toHaveLength(0);
		const share = await shareFor(h, entry.id);
		expect(share.status).toBe("duplicate");
		expect(share.uri).toBe("at://did:plc:me/app.bsky.feed.post/byhand");
	});

	it("ignores someone else's repost of the article", async () => {
		const h = await setup();
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(
			FEED,
			json({
				feed: [
					{
						reason: { $type: "app.bsky.feed.defs#reasonRepost" },
						post: {
							uri: "at://did:plc:other/app.bsky.feed.post/x",
							author: { did: "did:plc:other" },
							record: { embed: { external: { uri: `${SITE}/posts/one` } } },
						},
					},
				],
			}),
		);
		await h.http.respond(`${API}/com.atproto.repo.createRecord`, json({ uri: POST_URI, cid: "c" }));
		await publishNew(h, "one");
		expect(created(h)).toHaveLength(1);
	});

	it("does not post blind when the check fails", async () => {
		const h = await setup();
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(FEED, json({ error: "InternalServerError" }, 500));
		const entry = await publishNew(h, "one");
		expect(created(h)).toHaveLength(0);
		expect((await shareFor(h, entry.id)).status).toBe("failed");
	});

	it("skips the check when it is switched off", async () => {
		const h = await setup();
		await h.fixtures.plugin.setting("checkDuplicates", false);
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(`${API}/com.atproto.repo.createRecord`, json({ uri: POST_URI, cid: "c" }));
		await publishNew(h, "one");
		expect(h.http.requests().some((request) => request.url.startsWith(`${API}/app.bsky.feed.getAuthorFeed`))).toBe(false);
		expect(created(h)).toHaveLength(1);
	});
});

describe("interrupted sends", () => {
	it("checks an interrupted row on Bluesky and does not post it twice", async () => {
		const h = await setup();
		const stuck = await h.fixtures.content("posts", { slug: "stuck", status: "published", locale: "ja", data: { title: "Stuck" } });
		const past = new Date(Date.now() - 20 * MINUTE).toISOString();
		await h.fixtures.plugin.storage("shares", `posts:${stuck.translationGroup ?? stuck.id}`, {
			collection: "posts",
			id: stuck.id,
			title: "Stuck",
			status: "pending",
			updatedAt: past,
			dueAt: past,
		});
		// The interrupted send did reach Bluesky.
		await h.http.respond(`${API}/com.atproto.server.createSession`, json({ accessJwt: "jwt", did: "did:plc:me" }));
		await h.http.respond(
			FEED,
			json({ feed: [{ post: { uri: "at://did:plc:me/app.bsky.feed.post/stuck", author: { did: "did:plc:me" }, record: { embed: { external: { uri: `${SITE}/posts/stuck` } } } } }] }),
		);
		await respondOk(h);
		const fresh = await publishNew(h, "fresh");
		// The new article waits its turn behind the older row, then goes out on the next run.
		h.scheduled.setTime(later(2));
		await h.scheduled.run();
		await h.waitForDeferredTasks();

		expect((await shareFor(h, stuck.id)).status).toBe("duplicate");
		expect((await shareFor(h, fresh.id)).status).toBe("shared");
		expect(created(h)).toHaveLength(1);
	});
});
