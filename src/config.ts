import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const timeUnits = { s: 1_000, m: 60_000, h: 3_600_000 };
const sizeUnits = { B: 1, KiB: 1_024, MiB: 1_048_576 };

function quantity(
	value: string,
	units: Record<string, number>,
): number | undefined {
	const parts = /^([0-9]+)([a-zA-Z]+)$/.exec(value);
	if (!parts?.[1] || !parts[2]) return undefined;
	const unit = Object.hasOwn(units, parts[2]) ? units[parts[2]] : undefined;
	const amount = Number(parts[1]) * (unit ?? Number.NaN);
	return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}

export function parseDuration(value: string): number | undefined {
	return quantity(value, timeUnits);
}

function quantitySchema(
	parseValue: (value: string) => number | undefined,
	message: string,
) {
	return z.string().transform((value, context) => {
		const amount = parseValue(value);
		if (amount !== undefined) return amount;
		context.addIssue({ code: "custom", message });
		return z.NEVER;
	});
}

const duration = quantitySchema(
	parseDuration,
	"Expected a positive duration in s, m, or h.",
);
const size = quantitySchema(
	(value) => quantity(value, sizeUnits),
	"Expected a positive size in B, KiB, or MiB.",
);
const expose = z.strictObject({ group: z.string().min(1) });
export const projectName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const projectSchema = z.strictObject({
	justfile: z
		.string()
		.refine(
			(value) => isAbsolute(value) && !value.includes("\0"),
			"Expected an absolute justfile path.",
		),
	expose: expose.optional(),
	timeout: duration.optional(),
});
const configSchema = z.strictObject({
	server: z
		.strictObject({
			host: z.string().trim().min(1).default("0.0.0.0"),
			port: z.number().int().min(1).max(65_535).default(8080),
			logLevel: z
				.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"])
				.default("info"),
		})
		.prefault({}),
	jobs: z
		.strictObject({
			retention: duration.prefault("1h"),
			maxJobs: z.number().int().positive().default(100),
			maxLogSize: size.prefault("1MiB"),
		})
		.prefault({}),
	defaults: z
		.strictObject({
			expose: expose.default({ group: "justaway" }),
			timeout: duration.prefault("10m"),
		})
		.prefault({}),
	projects: z.preprocess(
		(value) =>
			value !== null && typeof value === "object" && !Array.isArray(value)
				? Object.entries(value)
				: undefined,
		z.array(z.tuple([projectName, projectSchema])),
	),
});

export interface Project {
	justfile: string;
	group: string;
	timeout: number;
}

export function parseConfig(source: string, token: string | undefined) {
	if (!token?.trim())
		throw new Error("JUSTAWAY_TOKEN must be set and non-empty.");
	if (token !== token.trim() || !/^[ -~]+$/.test(token)) {
		throw new Error(
			"JUSTAWAY_TOKEN must contain printable ASCII and have no leading or trailing whitespace.",
		);
	}
	const document = configSchema.parse(parse(source));
	const projects = new Map<string, Project>();
	for (const [name, project] of document.projects) {
		projects.set(name, {
			justfile: project.justfile,
			group: project.expose?.group ?? document.defaults.expose.group,
			timeout: project.timeout ?? document.defaults.timeout,
		});
	}
	return { server: document.server, jobs: document.jobs, projects, token };
}

export async function loadConfig(path: string, token: string | undefined) {
	return parseConfig(await readFile(path, "utf8"), token);
}

export type Config = ReturnType<typeof parseConfig>;
