import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve } from "@hono/node-server";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { createApp } from "../src/api.ts";
import { parseConfig } from "../src/config.ts";
import { Jobs } from "../src/jobs.ts";
import * as justAdapter from "../src/just.ts";

const token = "test-bearer-secret";
const uuidv7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const cleanup: Array<() => void | Promise<void>> = [];
const group = "[group('justaway')]";
const recipe = (name: string, command: string) =>
	`${group}\n${name}:\n    @${command}\n`;

afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(
	a: string,
	options: { b?: string; config?: Record<string, unknown> } = {},
) {
	const root = await mkdtemp(join(tmpdir(), "justaway-test-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const aPath = join(root, "a", "tasks.just");
	await mkdir(join(root, "a"));
	await writeFile(aPath, a);
	const projects = {
		a: { justfile: aPath },
		...(options.b !== undefined
			? {
					b: {
						justfile: join(root, "b", "tasks.just"),
						expose: { group: "alternate" },
					},
				}
			: {}),
	};
	if (projects.b && options.b !== undefined) {
		await mkdir(join(root, "b"));
		await writeFile(projects.b.justfile, options.b);
	}
	const config = parseConfig(stringify({ projects, ...options.config }), token);
	const records: Array<Record<string, unknown>> = [];
	const logger = pino({}, { write: (line) => records.push(JSON.parse(line)) });
	const start = async () => {
		const ready = Promise.withResolvers<number>();
		const jobs = new Jobs(config.projects, config.jobs, logger);
		const app = createApp(jobs, config.token, logger);
		const server = serve(
			{ fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
			({ port }) => ready.resolve(port),
		);
		const close = async () => {
			const closed = new Promise<void>((resolve) =>
				server.close(() => resolve()),
			);
			await Promise.all([closed, jobs.stop()]);
		};
		cleanup.push(close);
		const port = await ready.promise;
		const send = async (path: string, init: RequestInit = {}, auth = true) => {
			const headers = new Headers(init.headers);
			if (auth) headers.set("Authorization", `Bearer ${token}`);
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				...init,
				headers,
			});
			expect(response.headers.get("X-Request-Id")).toMatch(uuidv7);
			return response;
		};
		const request = async (
			path: string,
			init?: RequestInit,
			auth?: boolean,
		) => {
			const response = await send(path, init, auth);
			return { response, body: await response.json() };
		};
		const run = (name: string, query = "", project = "a") =>
			request(`/v1/run/${project}/${name}${query}`, { method: "POST" });
		const get = (id: string) => request(`/v1/jobs/${id}`);
		const logs = (id: string, query = "") =>
			request(`/v1/jobs/${id}/logs${query}`);
		const until = async (id: string, status: string) => {
			await expect
				.poll(async () => (await get(id)).body.status, { timeout: 4_000 })
				.toBe(status);
		};
		return { close, send, request, run, get, logs, until };
	};
	return { root, aPath, records, start, ...(await start()) };
}

test("validates startup configuration, defaults, and project overrides", () => {
	const config = parseConfig(
		"projects:\n  api-1:\n    justfile: /opt/api/tasks.just\n",
		token,
	);
	expect(config.server).toEqual({
		host: "0.0.0.0",
		port: 8080,
		logLevel: "info",
	});
	expect(config.jobs).toEqual({
		retention: 3_600_000,
		maxJobs: 100,
		maxLogSize: 1_048_576,
	});
	expect(config.projects.get("api-1")).toEqual({
		justfile: "/opt/api/tasks.just",
		group: "justaway",
		timeout: 600_000,
	});
	expect(() => parseConfig("projects: {}", undefined)).toThrow(
		"JUSTAWAY_TOKEN",
	);
	for (const source of [
		"jobs: {retention: 0s}\nprojects: {}",
		"projects: {a: {justfile: relative}}",
		"projects: {__proto__: {justfile: /tmp/tasks.just}}",
		"projects: []",
		"server: {port: 65536}\nprojects: {}",
		"projects: {}\ntoken: yaml-token",
	]) {
		expect(() => parseConfig(source, token)).toThrow();
	}
});

test("rejects a trailing-space token when Node starts the server", async () => {
	const root = await mkdtemp(join(tmpdir(), "justaway-token-test-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const config = join(root, "justaway.yaml");
	await writeFile(config, "server: { host: 127.0.0.1 }\nprojects: {}\n");
	await expect(
		promisify(execFile)(process.execPath, ["src/index.ts", config], {
			env: { ...process.env, JUSTAWAY_TOKEN: `${token} ` },
			timeout: 2_000,
		}),
	).rejects.toMatchObject({
		code: 1,
		stdout: expect.stringContaining("have no leading or trailing whitespace"),
	});
});

test("authenticates, reads an explicit file, and delegates argument defaults and failures to just", async () => {
	const fixtureSource = [
		"set fallback",
		"# Private description",
		"[private]",
		group,
		"hello value='default':",
		`    @printf '%s\\n' '{{value}}' "$PWD" "\${JUSTAWAY_TEST_SECRET-unset}" "$INHERITED_TEST_VALUE"`,
		"",
		recipe("requires value", "echo {{value}}"),
		recipe("__proto__", "echo valid"),
		"hidden:\n    @echo hidden",
	].join("\n");
	const app = await fixture(fixtureSource);
	await writeFile(
		join(app.root, "justfile"),
		recipe("fallback", "echo incorrect"),
	);
	await writeFile(
		join(app.root, "a", "justfile"),
		recipe("neighbor", "echo incorrect"),
	);
	const oldSecret = process.env.JUSTAWAY_TEST_SECRET;
	const oldValue = process.env.INHERITED_TEST_VALUE;
	process.env.JUSTAWAY_TEST_SECRET = token;
	process.env.INHERITED_TEST_VALUE = "inherited";
	cleanup.push(() => {
		if (oldSecret === undefined) delete process.env.JUSTAWAY_TEST_SECRET;
		else process.env.JUSTAWAY_TEST_SECRET = oldSecret;
		if (oldValue === undefined) delete process.env.INHERITED_TEST_VALUE;
		else process.env.INHERITED_TEST_VALUE = oldValue;
	});

	expect((await app.request("/health", {}, false)).response.status).toBe(200);
	expect((await app.request("/unknown", {}, false)).response.status).toBe(401);
	expect((await app.request("/unknown")).response.status).toBe(404);
	expect((await app.request("/v1/projects")).body).toEqual({ projects: ["a"] });
	expect((await app.request("/v1/projects/a")).body).toEqual({
		name: "a",
		recipes: [
			{ name: "__proto__", description: null },
			{ name: "hello", description: "Private description" },
			{ name: "requires", description: null },
		],
	});
	for (const name of ["hidden", "neighbor", "fallback", "--version"]) {
		expect((await app.run(name)).response.status).toBe(404);
	}
	for (const suffix of ["?wait=0s", "?wait=1s&wait=2s", "?args=another"]) {
		expect((await app.run("hello", suffix)).response.status).toBe(400);
	}
	expect(
		(await app.request("/v1/run/a/hello", { method: "POST", body: "{}" }))
			.response.status,
	).toBe(400);
	const ok = await app.run("hello", "?wait=2s");
	expect(ok.response.status).toBe(200);
	expect(ok.body).toMatchObject({
		status: "succeeded",
		exitCode: 0,
		error: null,
	});
	expect(ok.body.id).toMatch(uuidv7);
	expect(ok.body.id).not.toBe(ok.response.headers.get("X-Request-Id"));
	expect(ok.response.headers.get("Location")).toBe(`/v1/jobs/${ok.body.id}`);
	expect(
		(await app.logs(ok.body.id)).body.lines.map(
			({ message }: { message: string }) => message,
		),
	).toEqual(["default", join(app.root, "a"), "unset", "inherited"]);
	const failed = await app.run("requires", "?wait=2s");
	expect(failed.response.status).toBe(200);
	expect(failed.body).toMatchObject({
		status: "failed",
		exitCode: expect.any(Number),
	});
	expect(JSON.stringify((await app.logs(failed.body.id)).body)).toMatch(
		/argument|requires/i,
	);
	expect((await app.run("__proto__", "?wait=2s")).body.status).toBe(
		"succeeded",
	);

	expect(app.records).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				requestId: ok.response.headers.get("X-Request-Id"),
				jobId: ok.body.id,
				msg: "Job registered",
			}),
			expect.objectContaining({
				jobId: ok.body.id,
				stream: "stdout",
				message: "default",
			}),
			expect.objectContaining({
				jobId: ok.body.id,
				exitCode: 0,
				durationMs: expect.any(Number),
			}),
		]),
	);
	expect(JSON.stringify(app.records)).not.toContain(token);
	await rm(app.aPath);
	expect((await app.run("hello")).response.status).toBe(503);
	expect((await app.request("/v1/projects/a")).response.status).toBe(503);
});

test("keeps project FIFO, detects concurrent queued duplicates, enforces capacity, and runs other projects", async () => {
	const hold = recipe(
		"hold",
		"while [ ! -f release ]; do sleep 0.02; done; echo hold >> trace",
	);
	const items = Array.from({ length: 10 }, (_, index) =>
		recipe(`item${index}`, `echo item${index} >> trace`),
	);
	const app = await fixture([hold, ...items].join("\n"), {
		b: "[group('alternate')]\nparallel:\n    @echo parallel",
	});
	const first = await app.run("hold", "?wait=1s");
	expect(first.response.status).toBe(202);
	expect(first.body.status).toBe("running");

	const duplicates = await Promise.all([
		app.run("hold"),
		app.run("hold"),
		app.run("hold"),
	]);
	const queued = duplicates.find(({ response }) => response.status === 202);
	expect(queued?.body.status).toBe("queued");
	expect(duplicates.map(({ response }) => response.status).sort()).toEqual([
		202, 409, 409,
	]);
	for (const { body, response } of duplicates) {
		if (response.status === 409)
			expect(body).toMatchObject({
				error: "duplicate_job",
				jobId: queued?.body.id,
			});
	}
	const ids = [];
	for (let index = 0; index < 9; index++) {
		const entry = await app.run(`item${index}`);
		expect(entry.response.status).toBe(202);
		ids.push(entry.body.id);
	}
	expect((await app.run("item9")).response.status).toBe(429);
	expect((await app.run("hold")).response.status).toBe(409);
	expect((await app.run("parallel", "?wait=2s", "b")).body.status).toBe(
		"succeeded",
	);
	const list = await app.request("/v1/jobs?project=a&status=queued");
	expect(list.body.jobs.map(({ id }: { id: string }) => id)).toEqual(
		[...ids].reverse().concat(queued?.body.id),
	);
	await writeFile(join(app.root, "a", "release"), "");
	await app.until(ids.at(-1), "succeeded");
	expect((await app.get(first.body.id)).body.status).toBe("succeeded");
	const trace = await readFile(join(app.root, "a", "trace"), "utf8");
	expect(trace.trim().split("\n")).toEqual([
		"hold",
		"hold",
		...items.slice(0, 9).map((_, i) => `item${i}`),
	]);
});

test("uses new definitions at each check and does not run revoked jobs or cancel disconnected waits", async () => {
	const hold = recipe("hold", "while [ ! -f release ]; do sleep 0.02; done");
	const app = await fixture(
		[
			hold,
			recipe("revoked", "touch revoked"),
			recipe("edited", "echo old"),
		].join("\n"),
		{
			b: "[group('alternate')]\nother:\n    @echo works",
		},
	);
	const abort = new AbortController();
	const waiting = app.request("/v1/run/a/hold?wait=10s", {
		method: "POST",
		signal: abort.signal,
	});
	const disconnected = expect(waiting).rejects.toHaveProperty(
		"name",
		"AbortError",
	);
	await expect
		.poll(
			async () =>
				(await app.request("/v1/jobs?status=running")).body.jobs.length,
		)
		.toBe(1);
	abort.abort();
	await disconnected;
	const holdId = (await app.request("/v1/jobs?status=running")).body.jobs[0].id;
	const revoked = await app.run("revoked");
	const edited = await app.run("edited");
	await writeFile(
		app.aPath,
		[hold, "revoked:\n    @touch revoked", recipe("edited", "echo new")].join(
			"\n",
		),
	);
	expect(
		(await app.request("/v1/projects/a")).body.recipes.map(
			({ name }: { name: string }) => name,
		),
	).toEqual(["edited", "hold"]);
	expect((await app.run("revoked")).response.status).toBe(404);
	await writeFile(join(app.root, "a", "release"), "");
	await app.until(edited.body.id, "succeeded");
	expect((await app.get(holdId)).body.status).toBe("succeeded");
	expect((await app.get(revoked.body.id)).body).toMatchObject({
		status: "failed",
		startedAt: null,
		exitCode: null,
	});
	expect((await app.logs(edited.body.id)).body.lines).toEqual([
		{ offset: 0, stream: "stdout", message: "new" },
	]);
	await expect(readFile(join(app.root, "a", "revoked"))).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
	await writeFile(app.aPath, "invalid justfile %%%");
	expect((await app.request("/v1/projects/a")).response.status).toBe(503);
	expect((await app.run("other", "?wait=2s", "b")).body.status).toBe(
		"succeeded",
	);
});

test("logs a bounded justfile diagnostic while keeping the API error generic", async () => {
	const app = await fixture("mod missing # source-line-only-marker\n");
	const failure = await app.request("/v1/projects/a");
	expect(failure.response.status).toBe(503);
	expect(failure.body).toEqual({
		error: "project_unavailable",
		message: "The configured justfile could not be read.",
	});
	const requestId = failure.response.headers.get("X-Request-Id");
	const record = app.records.find(
		(entry) =>
			entry.requestId === requestId &&
			entry.msg === "Could not inspect justfile",
	);
	expect(record).toMatchObject({
		level: 50,
		project: "a",
		err: {
			justExitCode: 1,
			justSignal: null,
			justStderr: expect.stringMatching(
				/^error: could not find source file for module .*\n.*tasks\.just:1:5$/,
			),
			justStderrTruncated: false,
		},
	});
	expect(JSON.stringify(record)).not.toContain("source-line-only-marker");

	await writeFile(app.aPath, `mod ${"m".repeat(6500)}\n`);
	const submission = await app.run("visible");
	expect(submission.response.status).toBe(503);
	expect(submission.body).toEqual(failure.body);
	const longError = app.records.find(
		(entry) =>
			entry.requestId === submission.response.headers.get("X-Request-Id") &&
			entry.msg === "Could not inspect justfile",
	)?.err as { justStderr: string; justStderrTruncated: boolean };
	expect(longError.justStderrTruncated).toBe(true);
	expect(Buffer.byteLength(longError.justStderr)).toBeLessThanOrEqual(4096);
	expect((await app.request("/v1/jobs")).body).toEqual({ jobs: [] });
});

test("logs the signal when the just dump child is terminated", async () => {
	const app = await fixture(recipe("visible", "true"));
	const bin = join(app.root, "bin");
	await mkdir(bin);
	await writeFile(
		join(bin, "just"),
		`#!/bin/sh\nprintf '%s\\n' 'dump terminating ${token}' >&2\nkill -TERM "$$"\n`,
		{ mode: 0o700 },
	);
	const previousPath = process.env.PATH;
	const previousToken = process.env.JUSTAWAY_TOKEN;
	process.env.PATH = `${bin}:${previousPath ?? ""}`;
	process.env.JUSTAWAY_TOKEN = token;
	try {
		const failure = await app.request("/v1/projects/a");
		expect(failure.response.status).toBe(503);
		expect(app.records).toContainEqual(
			expect.objectContaining({
				requestId: failure.response.headers.get("X-Request-Id"),
				msg: "Could not inspect justfile",
				err: expect.objectContaining({
					justExitCode: null,
					justSignal: "SIGTERM",
					justStderr: "dump terminating *",
				}),
			}),
		);
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousToken === undefined) delete process.env.JUSTAWAY_TOKEN;
		else process.env.JUSTAWAY_TOKEN = previousToken;
	}
});

test.each(["inherited", "detached"])(
	"reaps a separate session with %s pipes before starting the next job",
	async (stdio) => {
		const unrelated = spawn("sleep", ["20"], { stdio: "ignore" });
		cleanup.push(() => {
			unrelated.kill();
		});
		const redirect = stdio === "detached" ? "</dev/null >/dev/null 2>&1 " : "";
		const app = await fixture(
			[
				group,
				"stubborn:",
				"    #!/usr/bin/env bash",
				`    setsid bash -c 'trap "" TERM; echo $$ > child.pid; exec sleep 30' ${redirect}&`,
				// Let the just leader exit while the separate-session child is alive.
				"    while [ ! -s child.pid ]; do sleep 0.01; done",
				"",
				recipe(
					"next",
					'test ! -e "/proc/$(cat child.pid)/stat"; test $? -eq 0 && echo processed',
				),
			].join("\n"),
			{ config: { defaults: { timeout: "1s" } } },
		);
		const first = await app.run("stubborn");
		await app.until(first.body.id, "running");
		const next = await app.run("next");
		await app.until(next.body.id, "succeeded");
		const timed = (await app.get(first.body.id)).body;
		expect(timed).toMatchObject({
			status: "timed_out",
			error: expect.any(String),
		});
		expect(
			(await app.get(next.body.id)).body.startedAt >= timed.finishedAt,
		).toBe(true);
		const pid = (
			await readFile(join(app.root, "a", "child.pid"), "utf8")
		).trim();
		await expect(readFile(`/proc/${pid}/stat`)).rejects.toHaveProperty(
			"code",
			"ENOENT",
		);
		expect(unrelated.exitCode).toBeNull();
		expect(unrelated.signalCode).toBeNull();
		expect(app.records).toContainEqual(
			expect.objectContaining({
				jobId: first.body.id,
				level: 40,
				status: "timed_out",
			}),
		);
	},
);

test("does not wait for inherited pipes or start the next job after the supervisor crashes", async () => {
	const app = await fixture(
		[
			group,
			"crash:",
			"    #!/usr/bin/env bash",
			"    pid=$PPID",
			'    while [[ "$(cat /proc/$pid/comm)" != job-supervisor ]]; do',
			"      pid=$(awk '/^PPid:/ {print $2}' /proc/$pid/status)",
			"      [[ $pid -gt 1 ]] || exit 1",
			"    done",
			"    echo $pid > supervisor.pid",
			"    exec sleep 5",
			"",
			recipe("next", "touch unexpectedly-ran"),
		].join("\n"),
		{ config: { defaults: { timeout: "10s" } } },
	);
	const first = await app.run("crash");
	const supervisorFile = join(app.root, "a", "supervisor.pid");
	await expect
		.poll(() => readFile(supervisorFile, "utf8").catch(() => ""), {
			timeout: 2_000,
		})
		.toMatch(/^\d+\n$/);
	const next = await app.run("next");
	const supervisorPid = Number(await readFile(supervisorFile, "utf8"));
	const resume = Promise.withResolvers<void>();
	const original = justAdapter.listRecipes;
	const listRecipes = vi
		.spyOn(justAdapter, "listRecipes")
		.mockImplementationOnce(async (...args) => {
			await resume.promise;
			return original(...args);
		});
	const racing = app.run("next");
	try {
		await expect.poll(() => listRecipes.mock.calls.length).toBe(1);
		process.kill(supervisorPid, "SIGKILL");
		await app.until(first.body.id, "failed");
		const blocked = await app.request("/v1/run/a/next", {
			method: "POST",
			signal: AbortSignal.timeout(1_000),
		});
		expect(blocked.response.status).toBe(503);
		expect(blocked.body.message).toMatch(/previous job/);
		expect(listRecipes).toHaveBeenCalledTimes(1);
	} finally {
		resume.resolve();
		await racing.finally(() => listRecipes.mockRestore());
	}
	expect((await racing).response.status).toBe(503);
	expect((await app.get(first.body.id)).body.error).toMatch(
		/Could not confirm/,
	);
	expect((await app.get(next.body.id)).body).toMatchObject({
		status: "failed",
		startedAt: null,
	});
	await expect(
		readFile(join(app.root, "a", "unexpectedly-ran")),
	).rejects.toHaveProperty("code", "ENOENT");
});

test("reports retained log ranges and enforces history length, expiry, and restart loss", async () => {
	const app = await fixture(
		[
			recipe(
				"logs",
				"echo previous; sleep 0.02; echo err >&2; sleep 0.02; printf '0123456789abcdefghijklmnop\\n'; echo end",
			),
			recipe("tiny", "echo done"),
		].join("\n"),
		{ config: { jobs: { retention: "1s", maxJobs: 2, maxLogSize: "16B" } } },
	);

	const logJob = await app.run("logs", "?wait=2s");
	const id = logJob.body.id;
	expect((await app.logs(id, "?tail=1")).body).toEqual({
		lines: [{ offset: 3, stream: "stdout", message: "end" }],
		nextOffset: 4,
		truncated: false,
	});
	expect((await app.logs(id, "?offset=1")).body).toEqual({
		lines: [
			{
				offset: 2,
				stream: "stdout",
				message: "defghijklmnop",
				truncated: true,
			},
			{ offset: 3, stream: "stdout", message: "end" },
		],
		nextOffset: 4,
		truncated: true,
	});
	expect((await app.logs(id, "?offset=4")).body).toEqual({
		lines: [],
		nextOffset: 4,
		truncated: false,
	});
	expect((await app.logs(id, "?tail=1&offset=0")).response.status).toBe(400);
	expect((await app.logs(id, "?offset=-1")).response.status).toBe(400);
	expect(app.records).toContainEqual(
		expect.objectContaining({
			jobId: id,
			offset: 2,
			stream: "stdout",
			message: "abcdefghijklmnop",
			truncated: true,
		}),
	);
	expect(app.records).toContainEqual(
		expect.objectContaining({
			jobId: id,
			offset: 1,
			stream: "stderr",
			message: "err",
		}),
	);
	const second = await app.run("tiny", "?wait=2s");
	const third = await app.run("tiny", "?wait=2s");
	expect((await app.get(id)).response.status).toBe(404);
	expect(
		(await app.request("/v1/jobs")).body.jobs.map(
			({ id }: { id: string }) => id,
		),
	).toEqual([third.body.id, second.body.id]);
	await expect
		.poll(async () => (await app.get(third.body.id)).response.status, {
			timeout: 3_000,
		})
		.toBe(404);

	const beforeRestart = await app.run("tiny", "?wait=2s");
	await app.close();
	const restarted = await app.start();
	expect((await restarted.request("/v1/jobs")).body).toEqual({ jobs: [] });
	expect((await restarted.logs(beforeRestart.body.id)).response.status).toBe(
		404,
	);
});

test("returns the truncated suffix of a line larger than the default log limit over HTTP", async () => {
	const app = await fixture(
		recipe(
			"long",
			"printf 'older\\n'; head -c 1048576 /dev/zero | tr '\\000' x; printf end",
		),
	);
	const result = await app.run("long", "?wait=2s");
	expect(result.body.status).toBe("succeeded");
	const { body } = await app.logs(result.body.id, "?tail=1");
	expect(body).toMatchObject({
		lines: [{ offset: 1, stream: "stdout", truncated: true }],
		nextOffset: 2,
		truncated: true,
	});
	expect(body.lines).toHaveLength(1);
	expect(Buffer.byteLength(body.lines[0].message)).toBe(1_048_576);
	expect(body.lines[0].message.endsWith("end")).toBe(true);
});

const modern = "2026-07-28";
const legacy = "2025-11-25";
const toolNames = [
	"get_job",
	"get_logs",
	"list_jobs",
	"list_projects",
	"list_recipes",
	"run_recipe",
];

function mcpClient(app: Awaited<ReturnType<typeof fixture>>, version = modern) {
	const clientInfo = { name: "justaway-http-test", version: "1.0.0" };
	const send = (
		method: string,
		params: Record<string, unknown> = {},
		options: {
			headers?: HeadersInit;
			auth?: boolean;
			signal?: AbortSignal;
		} = {},
	) => {
		const headers = new Headers(options.headers);
		headers.set("Accept", "application/json, text/event-stream");
		headers.set("Content-Type", "application/json");
		if (method !== "initialize") headers.set("MCP-Protocol-Version", version);
		if (version === modern) {
			headers.set("Mcp-Method", method);
			if (method === "tools/call") headers.set("Mcp-Name", String(params.name));
			params = {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": version,
					"io.modelcontextprotocol/clientInfo": clientInfo,
					"io.modelcontextprotocol/clientCapabilities": {},
				},
			};
		}
		return app.send(
			"/mcp",
			{
				method: "POST",
				headers,
				signal: options.signal,
				body: JSON.stringify({
					jsonrpc: "2.0",
					...(method === "notifications/initialized" ? {} : { id: 1 }),
					method,
					params,
				}),
			},
			options.auth,
		);
	};
	const rpc = async (method: string, params?: Record<string, unknown>) => {
		const response = await send(method, params);
		expect(response.status).toBe(200);
		expect(response.headers.get("Mcp-Session-Id")).toBeNull();
		const body = response.headers
			.get("Content-Type")
			?.startsWith("text/event-stream")
			? JSON.parse(
					(await response.text()).match(/^data: (.*)$/m)?.[1] ?? "null",
				)
			: await response.json();
		expect(body).toMatchObject({
			jsonrpc: "2.0",
			id: 1,
			result: expect.any(Object),
		});
		return { response, result: body.result };
	};
	const connect = async () => {
		if (version === modern) {
			const { result } = await rpc("server/discover");
			expect(result.supportedVersions).toContain(version);
		} else {
			const { result } = await rpc("initialize", {
				protocolVersion: version,
				capabilities: {},
				clientInfo,
			});
			expect(result.protocolVersion).toBe(version);
			expect((await send("notifications/initialized")).status).toBe(202);
		}
	};
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const { response, result } = await rpc("tools/call", {
			name,
			arguments: args,
		});
		const body = result.structuredContent;
		if (body !== undefined) {
			expect(result.content).toEqual([
				{ type: "text", text: JSON.stringify(body) },
			]);
		}
		return { response, result, body };
	};
	return { send, rpc, connect, call };
}

test.each([modern, legacy])(
	"serves fixed tools and enforces authentication and strict inputs on MCP %s",
	async (version) => {
		const app = await fixture(recipe("hello", "echo hello"));
		const mcp = mcpClient(app, version);
		const attemptedRun = {
			name: "run_recipe",
			arguments: { project: "a", recipe: "hello" },
		};
		for (const headers of [{}, { Authorization: "Bearer wrong" }]) {
			const response = await mcp.send("tools/call", attemptedRun, {
				auth: false,
				headers,
			});
			expect(response.status).toBe(401);
			expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
		}
		for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
			const response = await app.send("/mcp", {
				method,
				headers: { Origin: "null" },
			});
			expect(response.status).toBe(403);
		}
		expect(
			(await mcp.send("tools/call", attemptedRun, { headers: { Origin: "" } }))
				.status,
		).toBe(403);
		await mcp.connect();
		const { result } = await mcp.rpc("tools/list");
		expect(
			result.tools.map(({ name }: { name: string }) => name).sort(),
		).toEqual(toolNames);
		for (const tool of result.tools) {
			expect(tool.inputSchema).toMatchObject({
				type: "object",
				additionalProperties: false,
			});
		}
		expect((await mcp.call("list_projects")).body).toEqual({ projects: ["a"] });
		expect((await mcp.call("list_recipes", { project: "a" })).body).toEqual({
			name: "a",
			recipes: [{ name: "hello", description: null }],
		});
		for (const extra of [
			{ command: "echo hello" },
			{ args: ["hello"] },
			{ path: "tasks.just" },
			{ env: {} },
		]) {
			const rejected = await mcp.call("run_recipe", {
				...attemptedRun.arguments,
				...extra,
			});
			expect(rejected.result.isError).toBe(true);
			expect(rejected.body).toMatchObject({ error: "invalid_request" });
		}
		expect((await mcp.call("list_jobs")).body).toEqual({ jobs: [] });
		const accepted = await mcp.call("run_recipe", attemptedRun.arguments);
		await app.until(accepted.body.id, "succeeded");
		expect(app.records).toContainEqual(
			expect.objectContaining({
				msg: "Job registered",
				requestId: accepted.response.headers.get("X-Request-Id"),
				jobId: accepted.body.id,
			}),
		);
	},
);

test("shares MCP and REST queue capacity, duplicates, job IDs, FIFO and request IDs", async () => {
	const tasks = Array.from({ length: 11 }, (_, i) => `item${i}`);
	const app = await fixture(
		[
			recipe(
				"hold",
				"while [ ! -f release ]; do sleep 0.02; done; echo hold >> trace",
			),
			...tasks.map((name) => recipe(name, `echo ${name} >> trace`)),
		].join("\n"),
	);
	const mcp = mcpClient(app);
	const run = (name: string) =>
		mcp.call("run_recipe", { project: "a", recipe: name });
	const hold = await run("hold");
	expect(hold.body.id).toMatch(uuidv7);
	expect(["queued", "running"]).toContain(hold.body.status);
	await app.until(hold.body.id, "running");
	expect(app.records).toContainEqual(
		expect.objectContaining({
			msg: "Job registered",
			requestId: hold.response.headers.get("X-Request-Id"),
			jobId: hold.body.id,
		}),
	);

	const first = await app.run("item0");
	const second = await run("item1");
	const mcpDuplicate = await run("item0");
	expect(mcpDuplicate.result.isError).toBe(true);
	expect(mcpDuplicate.body).toMatchObject({
		error: "duplicate_job",
		jobId: first.body.id,
	});
	const restDuplicate = await app.run("item1");
	expect(restDuplicate.response.status).toBe(409);
	expect(restDuplicate.body.jobId).toBe(second.body.id);

	const ids = [first.body.id, second.body.id];
	for (const name of tasks.slice(2, 10)) ids.push((await run(name)).body.id);
	const full = await run("item10");
	expect(full.result.isError).toBe(true);
	expect(full.body).toMatchObject({ error: "queue_full" });
	expect((await app.run("item10")).response.status).toBe(429);
	expect((await mcp.call("get_job", { jobId: first.body.id })).body).toEqual(
		first.body,
	);
	expect((await app.get(second.body.id)).body).toEqual(second.body);
	const restQueued = await app.request("/v1/jobs?project=a&status=queued");
	const mcpQueued = await mcp.call("list_jobs", {
		project: "a",
		status: "queued",
	});
	expect(mcpQueued.body).toEqual(restQueued.body);
	expect(mcpQueued.body.jobs.map(({ id }: { id: string }) => id)).toEqual(
		[...ids].reverse(),
	);

	await writeFile(join(app.root, "a", "release"), "");
	await app.until(ids.at(-1), "succeeded");
	expect(
		(await readFile(join(app.root, "a", "trace"), "utf8")).trim().split("\n"),
	).toEqual(["hold", ...tasks.slice(0, 10)]);
});

test("recovers a job after losing the MCP response and rechecks queued recipe visibility", async () => {
	const holdRecipe = recipe(
		"hold",
		"while [ ! -f release ]; do sleep 0.02; done",
	);
	const app = await fixture(
		[
			holdRecipe,
			recipe("revoked", "touch revoked"),
			recipe("safe", "echo done"),
		].join("\n"),
	);
	const hold = await app.run("hold");
	await app.until(hold.body.id, "running");
	const old = mcpClient(app, legacy);
	await old.connect();
	expect(
		(await old.call("list_recipes", { project: "a" })).body.recipes,
	).toContainEqual({ name: "revoked", description: null });

	const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
	const { promise: paused, resolve: resume } = Promise.withResolvers<void>();
	const inspect = justAdapter.listRecipes;
	const spy = vi
		.spyOn(justAdapter, "listRecipes")
		.mockImplementationOnce(async (...args) => {
			enter();
			await paused;
			return inspect(...args);
		});
	const abort = new AbortController();
	const pending = old.send(
		"tools/call",
		{ name: "run_recipe", arguments: { project: "a", recipe: "revoked" } },
		{ signal: abort.signal },
	);
	const disconnected = expect(pending).rejects.toHaveProperty(
		"name",
		"AbortError",
	);
	try {
		await entered;
		abort.abort();
		await disconnected;
	} finally {
		resume();
		spy.mockRestore();
	}
	const mcp = mcpClient(app);
	await mcp.connect();
	const queued = () =>
		mcp.call("list_jobs", { project: "a", status: "queued" });
	await expect
		.poll(async () => (await queued()).body.jobs)
		.toMatchObject([{ project: "a", recipe: "revoked", status: "queued" }]);
	const jobId = (await queued()).body.jobs[0].id;
	const safe = await mcp.call("run_recipe", { project: "a", recipe: "safe" });

	await writeFile(
		app.aPath,
		[
			holdRecipe,
			"revoked:\n    @touch revoked\n",
			recipe("safe", "echo updated"),
		].join("\n"),
	);
	expect(
		(await mcp.call("list_recipes", { project: "a" })).body.recipes,
	).toEqual([
		{ name: "hold", description: null },
		{ name: "safe", description: null },
	]);
	const rejected = await mcp.call("run_recipe", {
		project: "a",
		recipe: "revoked",
	});
	expect(rejected.result.isError).toBe(true);
	expect(rejected.body).toEqual((await app.run("revoked")).body);
	await writeFile(join(app.root, "a", "release"), "");
	await app.until(safe.body.id, "succeeded");
	const failed = await mcp.call("get_job", { jobId });
	expect(failed.result.isError).toBeFalsy();
	expect(failed.body).toMatchObject({ status: "failed", startedAt: null });
	await expect(readFile(join(app.root, "a", "revoked"))).rejects.toHaveProperty(
		"code",
		"ENOENT",
	);
	expect(
		(await mcp.call("get_logs", { jobId: safe.body.id })).body.lines,
	).toMatchObject([{ message: "updated" }]);
});

test("paginates MCP logs by row and JSON byte limits and uses the final cursor for new output", async () => {
	const app = await fixture(
		[
			recipe(
				"rows",
				"seq 125; while [ ! -f release ]; do sleep 0.02; done; echo later",
			),
			recipe("wide", "for i in $(seq 80); do printf '%512s\\n' \"$i\"; done"),
			recipe(
				"single",
				'awk \'BEGIN { for(i=0; i<10000; i++) printf "😀"; print "end" }\'',
			),
			recipe(
				"long",
				'awk \'BEGIN { print "first"; for(i=0; i<14000; i++) printf "%c%s", 34, "😀"; print "終了"; print "last" }\'',
			),
		].join("\n"),
	);
	const mcp = mcpClient(app);
	const rows = await app.run("rows");
	const getLogs = (jobId: string, query = {}) =>
		mcp.call("get_logs", { jobId, ...query });
	await expect
		.poll(
			async () => (await getLogs(rows.body.id, { tail: 0 })).body.nextOffset,
		)
		.toBe(125);
	const tail = (await getLogs(rows.body.id)).body;
	expect(tail).toMatchObject({
		nextOffset: 125,
		hasMore: false,
		truncated: false,
	});
	expect(tail.lines).toHaveLength(100);
	expect(tail.lines[0]).toMatchObject({ offset: 25, message: "26" });
	const first = (await getLogs(rows.body.id, { offset: 0 })).body;
	expect(first).toMatchObject({
		nextOffset: 100,
		hasMore: true,
		truncated: false,
	});
	expect(first.lines).toHaveLength(100);
	expect(first.lines[0]).toMatchObject({ offset: 0, message: "1" });
	const last = (await getLogs(rows.body.id, { offset: first.nextOffset })).body;
	expect(last).toMatchObject({
		nextOffset: 125,
		hasMore: false,
		truncated: false,
	});
	expect(last.lines).toHaveLength(25);
	await writeFile(join(app.root, "a", "release"), "");
	await app.until(rows.body.id, "succeeded");
	expect(
		(await getLogs(rows.body.id, { offset: last.nextOffset })).body,
	).toEqual({
		lines: [{ offset: 125, stream: "stdout", message: "later" }],
		nextOffset: 126,
		hasMore: false,
		truncated: false,
	});
	for (const bad of [
		{ tail: 101 },
		{ tail: -1 },
		{ offset: 1.5 },
		{ offset: Number.MAX_SAFE_INTEGER + 1 },
		{ tail: 0, offset: 0 },
	]) {
		const rejected = await getLogs(rows.body.id, bad);
		expect(rejected.result.isError).toBe(true);
		expect(rejected.body).toMatchObject({ error: "invalid_request" });
	}
	expect(
		(await getLogs(rows.body.id, { offset: Number.MAX_SAFE_INTEGER })).body,
	).toEqual({
		lines: [],
		nextOffset: 126,
		hasMore: false,
		truncated: false,
	});

	const wide = await app.run("wide", "?wait=2s");
	const wideFirst = (await getLogs(wide.body.id, { offset: 0 })).body;
	expect(wideFirst).toMatchObject({ hasMore: true, truncated: false });
	const wideLast = (
		await getLogs(wide.body.id, { offset: wideFirst.nextOffset })
	).body;
	expect(wideLast).toMatchObject({
		nextOffset: 80,
		hasMore: false,
		truncated: false,
	});
	const restWide = (await app.logs(wide.body.id)).body;
	expect([...wideFirst.lines, ...wideLast.lines]).toEqual(restWide.lines);
	const wideTail = (await getLogs(wide.body.id)).body;
	expect(wideTail).toMatchObject({
		nextOffset: 80,
		hasMore: false,
		truncated: true,
	});
	expect(wideTail.lines).toEqual(restWide.lines.slice(-wideTail.lines.length));
	for (const page of [wideFirst, wideLast, wideTail]) {
		expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
			32 * 1024,
		);
	}

	const single = await app.run("single", "?wait=2s");
	const singleTail = (await getLogs(single.body.id, { tail: 1 })).body;
	expect(singleTail).toMatchObject({
		nextOffset: 1,
		hasMore: false,
		truncated: true,
	});
	expect(singleTail.lines).toHaveLength(1);
	expect(singleTail.lines[0]).toMatchObject({ offset: 0, truncated: true });
	expect(singleTail.lines[0].message).toMatch(/^😀+end$/u);
	expect(Buffer.byteLength(JSON.stringify(singleTail))).toBeLessThanOrEqual(
		32 * 1024,
	);

	const long = await app.run("long", "?wait=2s");
	const leading = (await getLogs(long.body.id, { offset: 0 })).body;
	expect(leading).toMatchObject({
		nextOffset: 1,
		hasMore: true,
		truncated: false,
	});
	const oversized = (
		await getLogs(long.body.id, { offset: leading.nextOffset })
	).body;
	expect(oversized).toMatchObject({
		nextOffset: 2,
		hasMore: true,
		truncated: true,
	});
	expect(oversized.lines).toHaveLength(1);
	expect(oversized.lines[0]).toMatchObject({ offset: 1, truncated: true });
	expect(oversized.lines[0].message).toMatch(/^(?:"?😀)+"?終了$/u);
	expect(Buffer.byteLength(JSON.stringify(oversized))).toBeLessThanOrEqual(
		32 * 1024,
	);
	expect(
		(await getLogs(long.body.id, { offset: oversized.nextOffset })).body,
	).toEqual({
		lines: [{ offset: 2, stream: "stdout", message: "last" }],
		nextOffset: 3,
		hasMore: false,
		truncated: false,
	});
	const latest = (await getLogs(long.body.id)).body;
	expect(latest).toEqual({
		lines: [{ offset: 2, stream: "stdout", message: "last" }],
		nextOffset: 3,
		hasMore: false,
		truncated: true,
	});
	const restLong = (await app.logs(long.body.id)).body;
	expect(restLong).toMatchObject({ nextOffset: 3, truncated: false });
	const longBody = '"😀'.repeat(14000);
	expect(restLong.lines[1].message).toBe(`${longBody}終了`);
	expect(restLong.lines[1].message.endsWith(oversized.lines[0].message)).toBe(
		true,
	);
});

test("distinguishes discarded MCP log offsets from pagination and preserves REST tail semantics", async () => {
	const app = await fixture(
		recipe(
			"gap",
			"printf abc; sleep 0.04; printf 'D\\n' >&2; sleep 0.04; printf '\\n'; sleep 0.04; printf 'HJK\\n' >&2",
		),
		{ config: { jobs: { maxLogSize: "4B" } } },
	);
	const mcp = mcpClient(app, legacy);
	const { body: job } = await app.run("gap", "?wait=2s");
	const retained = {
		lines: [
			{ offset: 0, stream: "stderr", message: "D" },
			{ offset: 2, stream: "stderr", message: "HJK" },
		],
		nextOffset: 3,
		truncated: true,
		hasMore: false,
	};
	expect(
		(await mcp.call("get_logs", { jobId: job.id, offset: 0 })).body,
	).toEqual(retained);
	expect((await mcp.call("get_logs", { jobId: job.id, tail: 2 })).body).toEqual(
		retained,
	);
	expect(
		(await mcp.call("get_logs", { jobId: job.id, offset: 1 })).body,
	).toEqual({ ...retained, lines: retained.lines.slice(1) });
	expect((await app.logs(job.id, "?tail=2")).body).toEqual({
		lines: retained.lines.slice(1),
		nextOffset: 3,
		truncated: true,
	});
});
