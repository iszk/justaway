import { createHash, randomUUIDv7, timingSafeEqual } from "node:crypto";
import { type Context, Hono } from "hono";
import type { Logger } from "pino";
import { z } from "zod";
import { parseDuration, projectName } from "./config.ts";
import { ApiError, invalidRequest, notFound } from "./errors.ts";
import { type Jobs, jobStatuses } from "./jobs.ts";
import { createMcp } from "./mcp.ts";

type Env = { Variables: { requestId: string } };

function tokenDigest(token: string) {
	return createHash("sha256").update(token).digest();
}

function queryParams(context: Context<Env>, allowed: readonly string[]) {
	const params = new URL(context.req.url).searchParams;
	for (const key of params.keys()) {
		if (!allowed.includes(key) || params.getAll(key).length !== 1) {
			throw invalidRequest("Unknown or repeated query parameter.");
		}
	}
	return params;
}

function count(params: URLSearchParams, key: string): number | undefined {
	const raw = params.get(key);
	if (raw === null) return undefined;
	const value = Number(raw);
	if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value)) {
		throw invalidRequest(`${key} must be a non-negative integer.`);
	}
	return value;
}

async function requireEmptyBody(request: Request) {
	const body = request.body;
	if (!body) return;
	const reader = body.getReader();
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) return;
			if (chunk.value.byteLength) {
				void reader.cancel().catch(() => undefined);
				throw invalidRequest("The request body must be empty.");
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export function createApp(jobs: Jobs, token: string, logger: Logger) {
	const app = new Hono<Env>();
	const digest = tokenDigest(token);
	const serveMcp = createMcp(jobs, logger);

	app.use("*", async (context, next) => {
		const requestId = randomUUIDv7();
		context.set("requestId", requestId);
		context.header("X-Request-Id", requestId);
		logger.info({ requestId, method: context.req.method }, "Request received");
		if (context.req.path === "/mcp" && context.req.raw.headers.has("Origin")) {
			throw new ApiError(403, "forbidden", "Origin is not allowed.");
		}
		if (context.req.path !== "/health") {
			const authorization = context.req.header("Authorization");
			const supplied = /^Bearer /i.test(authorization ?? "")
				? authorization?.slice("Bearer ".length)
				: undefined;
			if (
				supplied === undefined ||
				!timingSafeEqual(digest, tokenDigest(supplied))
			) {
				logger.warn({ requestId }, "Authentication failed");
				context.header("WWW-Authenticate", "Bearer");
				throw new ApiError(
					401,
					"unauthorized",
					"Bearer authentication is required.",
				);
			}
		}
		await next();
	});

	app.all("/mcp", async (context) => {
		const requestId = context.get("requestId");
		const response = await serveMcp(context.req.raw, requestId);
		response.headers.set("X-Request-Id", requestId);
		return response;
	});

	app.get("/health", (context) => context.json({ status: "ok" }));
	app.get("/v1/projects", (context) => {
		queryParams(context, []);
		return context.json({ projects: jobs.projectNames() });
	});
	app.get("/v1/projects/:project", async (context) => {
		queryParams(context, []);
		const name = context.req.param("project");
		return context.json({
			name,
			recipes: await jobs.recipes(name, context.get("requestId")),
		});
	});

	app.post("/v1/run/:project/:recipe", async (context) => {
		const raw = queryParams(context, ["wait"]).get("wait");
		const timeout = raw === null ? undefined : parseDuration(raw);
		if (raw !== null && timeout === undefined)
			throw invalidRequest("Invalid wait duration.");
		await requireEmptyBody(context.req.raw);
		const { project, recipe } = context.req.param();
		const record = await jobs.submit(project, recipe, context.get("requestId"));
		const { completed, job } = await jobs.wait(
			record,
			timeout,
			context.req.raw.signal,
		);
		context.header("Location", `/v1/jobs/${job.id}`);
		return context.json(job, completed ? 200 : 202);
	});

	app.get("/v1/jobs", (context) => {
		const params = queryParams(context, ["project", "status"]);
		const project = params.get("project") ?? undefined;
		if (project !== undefined && !projectName.safeParse(project).success) {
			throw invalidRequest("Invalid project name.");
		}
		const status = z
			.enum(jobStatuses)
			.optional()
			.safeParse(params.get("status") ?? undefined);
		if (!status.success) throw invalidRequest("Unknown job status.");
		return context.json({ jobs: jobs.list(project, status.data) });
	});
	app.get("/v1/jobs/:id", (context) => {
		queryParams(context, []);
		return context.json(jobs.get(context.req.param("id")));
	});
	app.get("/v1/jobs/:id/logs", (context) => {
		const params = queryParams(context, ["tail", "offset"]);
		const tail = count(params, "tail");
		const offset = count(params, "offset");
		if (tail !== undefined && offset !== undefined)
			throw invalidRequest("tail and offset cannot be combined.");
		return context.json(jobs.logs(context.req.param("id"), { tail, offset }));
	});

	app.notFound(() => {
		throw notFound("Unknown endpoint.");
	});
	app.onError((error, context) => {
		if (error instanceof ApiError) {
			return context.json(error.body(), error.status);
		}
		logger.error(
			{ requestId: context.get("requestId"), err: error },
			"Request failed",
		);
		return context.json(
			{ error: "internal_error", message: "Internal server error." },
			500,
		);
	});
	return app;
}
