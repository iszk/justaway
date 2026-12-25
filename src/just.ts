import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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

function spawnJust(
	project: Project,
	args: readonly string[],
	detached = false,
	signal?: AbortSignal,
) {
	const directory = dirname(project.justfile);
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !name.startsWith("JUSTAWAY_"),
		),
	);
	return spawn(
		"just",
		["--justfile", project.justfile, "--working-directory", directory, ...args],
		{
			cwd: directory,
			env,
			detached,
			signal,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
}

export async function listRecipes(
	project: Project,
	signal: AbortSignal,
): Promise<Recipe[]> {
	const child = spawnJust(
		project,
		["--dump", "--dump-format", "json"],
		false,
		signal,
	);
	const output: Buffer[] = [];
	const errors: Buffer[] = [];
	child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
	await new Promise<void>((resolve, reject) => {
		child.on("error", reject);
		child.once("close", (code) => {
			if (code === 0) resolve();
			else
				reject(
					new Error("just could not read the configured justfile.", {
						cause: Buffer.concat(errors).toString("utf8").trim(),
					}),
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

function sendSignal(pid: number, signal: NodeJS.Signals | 0): boolean {
	try {
		process.kill(-pid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

async function groupIsRunning(pid: number) {
	if (!sendSignal(pid, 0)) return false;
	if (process.platform !== "linux") return true;
	// A Linux process group can outlive all its executing processes when PID 1
	// hasn't reaped their zombies. Zombies can no longer perform any work.
	for (const entry of await readdir("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const stat = await readFile(`/proc/${entry}/stat`, "utf8");
			const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (Number(group) === pid && state !== "Z" && state !== "X") return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES")
				throw error;
		}
	}
	return false;
}

async function stopProcessGroup(pid: number) {
	if (!sendSignal(pid, "SIGTERM")) return;
	const deadline = performance.now() + 250;
	while (sendSignal(pid, 0) && performance.now() < deadline) await sleep(20);
	while (sendSignal(pid, "SIGKILL") && (await groupIsRunning(pid)))
		await sleep(20);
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
	const child = spawnJust(project, ["--", recipe], true);
	child.stdout.on("data", (chunk: Buffer) => logs.write("stdout", chunk));
	child.stderr.on("data", (chunk: Buffer) => logs.write("stderr", chunk));
	child.stdout.once("end", () => logs.end("stdout"));
	child.stderr.once("end", () => logs.end("stderr"));

	let spawnError: Error | null = null;
	let interrupted: "timeout" | "shutdown" | undefined;
	let stopped: Promise<void> | undefined;
	let cleanupError: unknown;
	const interrupt = (reason: "timeout" | "shutdown") => {
		if (interrupted || child.pid === undefined) return;
		interrupted = reason;
		stopped = stopProcessGroup(child.pid).catch((error: unknown) => {
			cleanupError = error;
		});
	};
	const finished = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
	}>((resolve) => {
		child.on("error", (error) => {
			spawnError = error;
		});
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	const cancelTimeout = schedule(project.timeout, () => interrupt("timeout"));
	const onShutdown = () => interrupt("shutdown");
	shutdown.addEventListener("abort", onShutdown, { once: true });
	if (shutdown.aborted) onShutdown();
	const { code, signal } = await finished;
	cancelTimeout();
	shutdown.removeEventListener("abort", onShutdown);
	await stopped;
	if (cleanupError !== undefined) throw cleanupError;

	return {
		exitCode: code,
		timedOut: interrupted === "timeout",
		error:
			spawnError ?? (signal ? new Error(`just exited on ${signal}.`) : null),
	};
}
