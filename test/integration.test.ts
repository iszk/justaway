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
		const request = async (
			path: string,
			init: RequestInit = {},
			auth = true,
		) => {
			const headers = new Headers(init.headers);
			if (auth) headers.set("Authorization", `Bearer ${token}`);
			const response = await fetch(`http://127.0.0.1:${port}${path}`, {
				...init,
				headers,
			});
			expect(response.headers.get("X-Request-Id")).toMatch(uuidv7);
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
		return { close, request, run, get, logs, until };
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
