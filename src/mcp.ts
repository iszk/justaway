import { AsyncLocalStorage } from "node:async_hooks";
import {
	createMcpHandler,
	ProtocolError,
	ProtocolErrorCode,
	Server,
	specTypeSchemas,
} from "@modelcontextprotocol/server";
import type { Logger } from "pino";
import { z } from "zod";
import { projectName } from "./config.ts";
import { ApiError, invalidRequest } from "./errors.ts";
import { type Jobs, jobStatuses } from "./jobs.ts";
import { maxLogLines, readLogPage } from "./mcp-logs.ts";

const jobId = z.string().min(1).describe("ID of an accepted job.");
const count = z.int().nonnegative();

function tool<Input>(
	description: string,
	schema: z.ZodType<Input>,
	call: (
		input: Input,
		requestId: string,
	) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
	return {
		description,
		inputSchema: z.toJSONSchema(schema, { io: "input" }),
		execute(input: unknown, requestId: string) {
			const parsed = schema.safeParse(input ?? {});
			if (!parsed.success) throw invalidRequest("Invalid tool arguments.");
			return call(parsed.data, requestId);
		},
	};
}

function result(structuredContent: Record<string, unknown>, isError = false) {
	return {
		structuredContent,
		content: [
			{ type: "text" as const, text: JSON.stringify(structuredContent) },
		],
		...(isError ? { isError: true as const } : {}),
	};
}

export function createMcp(jobs: Jobs, logger: Logger) {
	const tools = new Map(
		Object.entries({
			list_projects: tool(
				"List configured Justaway projects.",
				z.strictObject({}),
				() => ({
					projects: jobs.projectNames(),
				}),
			),
			list_recipes: tool(
				"List the recipes currently public in a configured project.",
				z.strictObject({ project: projectName }),
				async ({ project }, requestId) => ({
					name: project,
					recipes: await jobs.recipes(project, requestId),
				}),
			),
			run_recipe: tool(
				"Queue a public recipe with no arguments and return its job ID immediately after acceptance.",
				z.strictObject({ project: projectName, recipe: z.string().min(1) }),
				async ({ project, recipe }, requestId) => ({
					...(await jobs.submit(project, recipe, requestId)).job,
				}),
			),
			list_jobs: tool(
				"List retained jobs in reverse acceptance order, including jobs accepted before a disconnect.",
				z.strictObject({
					project: projectName.optional(),
					status: z.enum(jobStatuses).optional(),
				}),
				({ project, status }) => ({ jobs: jobs.list(project, status) }),
			),
			get_job: tool(
				"Get the current state of a job by ID.",
				z.strictObject({ jobId }),
				({ jobId }) => ({ ...jobs.get(jobId) }),
			),
			get_logs: tool(
				"Get up to 100 retained log lines. Omit tail and offset for the latest 100 lines. Use offset 0 to start at the beginning and nextOffset to continue.",
				z.strictObject({
					jobId,
					tail: count
						.max(maxLogLines)
						.optional()
						.describe(
							"Maximum number of latest lines. Cannot be combined with offset.",
						),
					offset: count
						.optional()
						.describe(
							"First log offset to read. Cannot be combined with tail.",
						),
				}),
				({ jobId, tail, offset }) => {
					if (tail !== undefined && offset !== undefined)
						throw invalidRequest("tail and offset cannot be combined.");
					return { ...readLogPage(jobs, jobId, { tail, offset }) };
				},
			),
		}),
	);
	const definitions = Array.from(
		tools,
		([name, { description, inputSchema }]) => {
			const checked = specTypeSchemas.Tool["~standard"].validate({
				name,
				description,
				inputSchema,
			});
			if (checked.issues)
				throw new Error(`Invalid MCP tool definition: ${name}.`);
			return checked.value;
		},
	);
	const requests = new AsyncLocalStorage<string>();
	const handler = createMcpHandler(
		() => {
			const requestId = requests.getStore();
			if (requestId === undefined) throw new Error("Missing HTTP request ID.");
			const server = new Server(
				{ name: "justaway", version: "0.2.0" },
				{ capabilities: { tools: { listChanged: false } } },
			);
			server.setRequestHandler("tools/list", () => ({ tools: definitions }));
			server.setRequestHandler("tools/call", async ({ params }) => {
				const selected = tools.get(params.name);
				if (!selected)
					throw new ProtocolError(
						ProtocolErrorCode.InvalidParams,
						"Unknown tool.",
					);
				try {
					return result(await selected.execute(params.arguments, requestId));
				} catch (error) {
					if (error instanceof ApiError) return result(error.body(), true);
					logger.error({ requestId, err: error }, "MCP tool failed");
					return result(
						{ error: "internal_error", message: "Internal server error." },
						true,
					);
				}
			});
			return server;
		},
		{
			onerror: (err) =>
				logger.warn(
					{ requestId: requests.getStore(), err },
					"MCP request failed",
				),
		},
	);
	return (request: Request, requestId: string) =>
		requests.run(requestId, () => handler.fetch(request));
}
