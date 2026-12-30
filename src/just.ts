import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import type { Project } from "./config.ts";
import type { JobLogs } from "./logs.ts";
import { schedule } from "./timer.ts";

const dumpSchema = z.object({
	recipes: z.preprocess(
		(value) =>
			value !== null && typeof value === "object" && !Array.isArray(value)
				? Object.values(value)
				: undefined,
		z.array(
			z.object({
				name: z.string(),
				doc: z.string().nullable(),
				attributes: z.array(z.unknown()),
			}),
		),
	),
});

export interface Recipe {
	name: string;
	description: string | null;
}

const supervisor = fileURLToPath(
	new URL("../dist/job-supervisor", import.meta.url),
);
const dumpStderrLimit = 4096;

function summarizeDumpStderr(stderr: Buffer) {
	const lines = stripVTControlCharacters(stderr.toString("utf8")).split("\n");
	const error = lines.findIndex((line) => line.startsWith("error:"));
	const index = error >= 0 ? error : lines.findIndex((line) => line.trim());
	const message = lines[index]?.trim();
	if (!message) return "";

	// just prints the source excerpt below the diagnostic and its location.
	const location = lines[index + 1]?.trim();
	const summary = location?.startsWith("——▶ ")
		? `${message}\n${location}`
		: message;
	const token = process.env.JUSTAWAY_TOKEN;
	const redacted = token ? summary.replaceAll(token, "*") : summary;
	return new TextDecoder().decode(
		Buffer.from(redacted).subarray(0, dumpStderrLimit),
		{ stream: true },
	);
}

function invocation(project: Project, args: readonly string[]) {
	const directory = dirname(project.justfile);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !name.startsWith("JUSTAWAY_"),
		),
	);
	return {
		args: [
			"--justfile",
			project.justfile,
			"--working-directory",
			directory,
			...args,
		],
		cwd: directory,
		env,
	};
}

export async function listRecipes(
	project: Project,
	signal: AbortSignal,
): Promise<Recipe[]> {
	const { args, cwd, env } = invocation(project, [
		"--dump",
		"--dump-format",
		"json",
	]);
	const child = spawn("just", args, {
		cwd,
		env,
		signal,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const output: Buffer[] = [];
	const stderr = Buffer.alloc(dumpStderrLimit);
	let stderrLength = 0;
	let stderrTruncated = false;
	child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => {
		const copied = chunk.copy(stderr, stderrLength);
		stderrLength += copied;
		stderrTruncated ||= copied < chunk.length;
	});
	await new Promise<void>((resolve, reject) => {
		child.on("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(
					Object.assign(
						new Error("just could not read the configured justfile."),
						{
							justExitCode: code,
							justSignal: signal,
							justStderr: summarizeDumpStderr(stderr.subarray(0, stderrLength)),
							justStderrTruncated: stderrTruncated,
						},
					),
				);
		});
	});
	const { recipes } = dumpSchema.parse(
		JSON.parse(Buffer.concat(output).toString("utf8")),
	);
	return recipes
		.filter((recipe) =>
			recipe.attributes.some(
				(attribute) =>
					typeof attribute === "object" &&
					attribute !== null &&
					"group" in attribute &&
					attribute.group === project.group,
			),
		)
		.map((recipe) => ({ name: recipe.name, description: recipe.doc }));
}

export class UnconfirmedCleanup extends Error {
	constructor() {
		super("Could not confirm that the recipe's local processes stopped.");
	}
}

export interface Execution {
	exitCode: number | null;
	timedOut: boolean;
	error: Error | null;
}

export async function executeRecipe(
	project: Project,
	recipe: string,
	logs: JobLogs,
	shutdown: AbortSignal,
): Promise<Execution> {
	shutdown.throwIfAborted();
	const { args, cwd, env } = invocation(project, ["--", recipe]);
	const child = spawn(supervisor, [String(project.timeout), "just", ...args], {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe", "pipe"],
	});
	const { stdout, stderr } = child;
	const report = child.stdio[3];
	assert(stdout && stderr && report instanceof Readable);
	stdout.on("data", (chunk: Buffer) => logs.write("stdout", chunk));
	stderr.on("data", (chunk: Buffer) => logs.write("stderr", chunk));
	stdout.once("end", () => logs.end("stdout"));
	stderr.once("end", () => logs.end("stderr"));
	let status = "";
	report.setEncoding("ascii").on("data", (chunk: string) => {
		status += chunk;
	});

	const exited = Promise.withResolvers<number | null>();
	const closed = Promise.withResolvers<void>();
	let spawnError: Error | undefined;
	child.once("exit", (code) => exited.resolve(code));
	child.once("close", () => closed.resolve());
	child.on("error", (error) => {
		if (child.pid === undefined) {
			spawnError = error;
			exited.resolve(null);
		}
	});

	// A broken supervisor must not leave the API waiting for inherited pipes.
	// Its own cleanup deadline is shorter than this watchdog.
	const watchdog = () => {
		child.kill("SIGKILL");
		exited.resolve(null);
	};
	const cleanupAllowance = 3_000;
	const cancelWatchdog = schedule(
		Math.min(Number.MAX_SAFE_INTEGER, project.timeout + cleanupAllowance),
		watchdog,
	);
	let cancelShutdownWatchdog: (() => void) | undefined;
	const onShutdown = () => {
		child.kill("SIGTERM");
		cancelShutdownWatchdog = schedule(cleanupAllowance, watchdog);
	};
	shutdown.addEventListener("abort", onShutdown, { once: true });
	try {
		const code = await exited.promise;
		if (code === 0)
			await Promise.race([
				closed.promise,
				sleep(100, undefined, { ref: false }),
			]);
		if (spawnError)
			return { exitCode: null, timedOut: false, error: spawnError };
		const fields =
			code === 0 &&
			/^(exit|signal|timeout|shutdown|start_failed|cleanup_failed) (-?\d+)\n$/.exec(
				status,
			);
		if (!fields || fields[1] === "cleanup_failed")
			throw new UnconfirmedCleanup();
		const exitCode = fields[2] === "-1" ? null : Number(fields[2]);
		const errors: Record<string, string> = {
			signal: "just exited on a signal.",
			shutdown: "The server is stopping.",
			start_failed: "Could not start the recipe supervisor.",
		};
		const error = fields[1] && errors[fields[1]];
		return {
			exitCode,
			timedOut: fields[1] === "timeout",
			error: error ? new Error(error) : null,
		};
	} finally {
		cancelWatchdog();
		cancelShutdownWatchdog?.();
		shutdown.removeEventListener("abort", onShutdown);
		stdout.destroy();
		stderr.destroy();
		report.destroy();
		logs.end("stdout");
		logs.end("stderr");
	}
}
