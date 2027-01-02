import { randomUUIDv7 } from "node:crypto";
import type { Logger } from "pino";
import type { Config, Project } from "./config.ts";
import { ApiError, notFound } from "./errors.ts";
import { executeRecipe, listRecipes, UnconfirmedCleanup } from "./just.ts";
import { JobLogs, type LogQuery } from "./logs.ts";
import { schedule } from "./timer.ts";

export const jobStatuses = [
	"queued",
	"running",
	"succeeded",
	"failed",
	"timed_out",
] as const;
export type JobStatus = (typeof jobStatuses)[number];
type TerminalStatus = Exclude<JobStatus, "queued" | "running">;

interface Job {
	id: string;
	project: string;
	recipe: string;
	status: JobStatus;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	exitCode: number | null;
	error: string | null;
}

interface JobRecord {
	job: Job;
	logs: JobLogs;
	finished: Promise<void>;
	complete: () => void;
}

interface ProjectQueue {
	project: Project;
	acceptances: Promise<void>;
	queued: JobRecord[];
	processing?: Promise<void>;
	cleanupUnconfirmed?: true;
}

const maxWaiting = 10;
const unconfirmedPreviousJob =
	"The previous job's local processes could not be confirmed stopped.";

function requireConfirmedCleanup(queue: ProjectQueue) {
	if (queue.cleanupUnconfirmed) {
		throw new ApiError(503, "project_unavailable", unconfirmedPreviousJob);
	}
}

export class Jobs {
	private readonly projects: Map<string, ProjectQueue>;
	private readonly settings: Config["jobs"];
	private readonly logger: Logger;
	private readonly records = new Map<string, JobRecord>();
	private readonly completed = new Map<string, number>();
	private readonly shutdown = new AbortController();
	private cancelExpiry?: () => void;

	constructor(
		projects: Config["projects"],
		settings: Config["jobs"],
		logger: Logger,
	) {
		this.settings = settings;
		this.logger = logger;
		this.projects = new Map(
			Array.from(projects, ([name, project]) => [
				name,
				{
					project,
					acceptances: Promise.resolve(),
					queued: [],
				},
			]),
		);
	}

	projectNames() {
		return [...this.projects.keys()];
	}

	private queueFor(name: string) {
		const queue = this.projects.get(name);
		if (!queue) throw notFound("Unknown project.");
		return queue;
	}

	async recipes(name: string, requestId: string) {
		return this.inspect(name, this.queueFor(name).project, { requestId });
	}

	private async inspect(
		name: string,
		project: Project,
		ids: { requestId: string } | { jobId: string },
	) {
		try {
			return await listRecipes(project, this.shutdown.signal);
		} catch (err) {
			this.logger.error(
				{ ...ids, project: name, err },
				"Could not inspect justfile",
			);
			throw new ApiError(
				503,
				"project_unavailable",
				"The configured justfile could not be read.",
			);
		}
	}

	async submit(
		project: string,
		recipe: string,
		requestId: string,
	): Promise<JobRecord> {
		const queue = this.queueFor(project);
		requireConfirmedCleanup(queue);
		// Serialize admission for a project, including the fresh definition check.
		const accepted = queue.acceptances.then(async () => {
			requireConfirmedCleanup(queue);
			const recipes = await this.inspect(project, queue.project, { requestId });
			if (this.shutdown.signal.aborted) {
				throw new ApiError(
					503,
					"project_unavailable",
					"The server is stopping.",
				);
			}
			requireConfirmedCleanup(queue);
			if (!recipes.some(({ name }) => name === recipe))
				throw notFound("Unknown recipe.");

			const duplicate = queue.queued.find(({ job }) => job.recipe === recipe);
			if (duplicate) {
				this.logger.info(
					{ requestId, jobId: duplicate.job.id, project, recipe },
					"Duplicate job rejected",
				);
				throw new ApiError(
					409,
					"duplicate_job",
					"An identical job is already queued.",
					duplicate.job.id,
				);
			}
			if (queue.queued.length >= maxWaiting) {
				throw new ApiError(429, "queue_full", "The project queue is full.");
			}

			const id = randomUUIDv7();
			const job: Job = {
				id,
				project,
				recipe,
				status: "queued",
				createdAt: new Date().toISOString(),
				startedAt: null,
				finishedAt: null,
				exitCode: null,
				error: null,
			};
			const { promise: finished, resolve: complete } =
				Promise.withResolvers<void>();
			const logs = new JobLogs(this.settings.maxLogSize, (line) => {
				this.logger.info({ jobId: id, ...line }, "Recipe output");
			});
			const record = { job, logs, finished, complete };
			this.records.set(id, record);
			queue.queued.push(record);
			this.logger.info(
				{ requestId, jobId: id, project, recipe },
				"Job registered",
			);
			queue.processing ??= this.process(queue);
			return record;
		});
		queue.acceptances = accepted.then(
			() => undefined,
			() => undefined,
		);
		return accepted;
	}

	private async process(queue: ProjectQueue) {
		try {
			for (let record = queue.queued[0]; record; record = queue.queued[0]) {
				const { job } = record;
				let preflightError: string | null = null;
				if (queue.cleanupUnconfirmed) {
					queue.queued.shift();
					this.finish(record, "failed", null, unconfirmedPreviousJob, null);
					continue;
				}
				try {
					this.shutdown.signal.throwIfAborted();
					const recipes = await this.inspect(job.project, queue.project, {
						jobId: job.id,
					});
					if (!recipes.some(({ name }) => name === job.recipe))
						preflightError = "The recipe is no longer public.";
				} catch {
					preflightError = "The configured justfile could not be read.";
				}

				// Until inspection finishes, the head is still waiting and participates
				// in both admission checks. Dequeue and transition without awaiting.
				queue.queued.shift();
				if (this.shutdown.signal.aborted)
					preflightError = "The server is stopping.";
				if (preflightError) {
					this.finish(record, "failed", null, preflightError, null);
					continue;
				}

				const started = performance.now();
				job.startedAt = new Date().toISOString();
				job.status = "running";
				this.logger.info({ jobId: job.id }, "Job started");
				try {
					const result = await executeRecipe(
						queue.project,
						job.recipe,
						record.logs,
						this.shutdown.signal,
					);
					const elapsed = Math.round(performance.now() - started);
					if (result.timedOut) {
						this.finish(
							record,
							"timed_out",
							result.exitCode,
							"The recipe timed out.",
							elapsed,
						);
					} else if (result.exitCode === 0 && !result.error) {
						this.finish(record, "succeeded", 0, null, elapsed);
					} else {
						this.finish(
							record,
							"failed",
							result.exitCode,
							result.error?.message ??
								`just exited with code ${result.exitCode}.`,
							elapsed,
						);
					}
				} catch (err) {
					if (err instanceof UnconfirmedCleanup)
						queue.cleanupUnconfirmed = true;
					this.logger.error({ jobId: job.id, err }, "Could not execute recipe");
					this.finish(
						record,
						"failed",
						null,
						err instanceof UnconfirmedCleanup
							? err.message
							: "Could not execute the recipe.",
						Math.round(performance.now() - started),
					);
				}
			}
		} finally {
			queue.processing = undefined;
		}
	}

	private finish(
		record: JobRecord,
		status: TerminalStatus,
		exitCode: number | null,
		error: string | null,
		durationMs: number | null,
	) {
		const { job } = record;
		job.status = status;
		job.finishedAt = new Date().toISOString();
		job.exitCode = exitCode;
		job.error = error;
		const fields = { jobId: job.id, status, exitCode, durationMs, error };
		if (status === "timed_out") this.logger.warn(fields, "Job finished");
		else if (status === "failed") this.logger.error(fields, "Job finished");
		else this.logger.info(fields, "Job finished");
		this.completed.set(job.id, performance.now() + this.settings.retention);
		this.expire();
		record.complete();
	}

	private expire() {
		this.cancelExpiry?.();
		this.cancelExpiry = undefined;
		const now = performance.now();
		for (const [id, expiry] of this.completed) {
			if (expiry > now && this.completed.size <= this.settings.maxJobs) {
				if (!this.shutdown.signal.aborted)
					this.cancelExpiry = schedule(Math.ceil(expiry - now), () =>
						this.expire(),
					);
				return;
			}
			this.completed.delete(id);
			this.records.delete(id);
		}
	}

	get(id: string) {
		return { ...this.find(id).job };
	}

	private find(id: string) {
		this.expire();
		const record = this.records.get(id);
		if (!record) throw notFound("Unknown job.");
		return record;
	}

	list(project?: string, status?: JobStatus) {
		this.expire();
		return [...this.records.values()]
			.reverse()
			.map(({ job }) => job)
			.filter(
				(job) =>
					(project === undefined || job.project === project) &&
					(status === undefined || job.status === status),
			)
			.map((job) => ({ ...job }));
	}

	logs(id: string, query: LogQuery) {
		return this.find(id).logs.read(query);
	}

	completedLogLines(
		id: string,
		offset: number | undefined,
		maxLineBytes: number,
	) {
		return this.find(id).logs.completedLines(offset, maxLineBytes);
	}

	async wait(
		record: JobRecord,
		timeout: number | undefined,
		signal: AbortSignal,
	) {
		let completed = false;
		if (timeout !== undefined && !signal.aborted) {
			const { promise, resolve } = Promise.withResolvers<false>();
			const cancel = schedule(timeout, () => resolve(false));
			const onAbort = () => resolve(false);
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				completed = await Promise.race([
					record.finished.then(() => true),
					promise,
				]);
			} finally {
				cancel();
				signal.removeEventListener("abort", onAbort);
			}
		}
		return { completed, job: { ...record.job } };
	}

	async stop() {
		this.shutdown.abort();
		this.cancelExpiry?.();
		await Promise.all(
			Array.from(this.projects.values(), async (queue) => {
				await queue.acceptances;
				await queue.processing;
			}),
		);
	}
}
