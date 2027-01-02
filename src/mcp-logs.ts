import type { Jobs } from "./jobs.ts";
import type { LogLine, LogQuery } from "./logs.ts";

export const maxLogLines = 100;
const maxLogBytes = 32 * 1024;

interface LogPage {
	lines: LogLine[];
	nextOffset: number;
	truncated: boolean;
	hasMore: boolean;
}

function byteLength(page: LogPage) {
	return Buffer.byteLength(JSON.stringify(page));
}

function fitSingleLine(page: LogPage, line: LogLine) {
	const message = line.message;
	line.truncated = page.truncated = true;
	// Find the longest suffix that fits after JSON escaping. Advance past a
	// low surrogate when the cutoff falls within a Unicode code point.
	let low = 0;
	let high = message.length;
	while (low < high) {
		const middle = low + Math.floor((high - low) / 2);
		const code = message.charCodeAt(middle);
		line.message = message.slice(
			code >= 0xdc00 && code <= 0xdfff ? middle + 1 : middle,
		);
		if (byteLength(page) <= maxLogBytes) high = middle;
		else low = middle + 1;
	}
	const code = message.charCodeAt(low);
	line.message = message.slice(
		code >= 0xdc00 && code <= 0xdfff ? low + 1 : low,
	);
}

export function readLogPage(
	jobs: Jobs,
	id: string,
	{ tail, offset }: LogQuery,
) {
	const { lines, nextOffset } = jobs.completedLogLines(id, offset, maxLogBytes);
	const count = tail ?? maxLogLines;
	let page: LogPage = {
		lines: [],
		nextOffset,
		truncated: offset !== undefined && offset < nextOffset,
		hasMore: false,
	};
	if (count === 0) return page;

	let current = lines.next();
	while (!current.done) {
		const line = current.value;
		const following = lines.next();
		const selected = [...page.lines, line];
		const hasMore = offset !== undefined && !following.done;
		const end = hasMore ? line.offset + 1 : nextOffset;
		const start = offset ?? Math.min(line.offset, Math.max(0, end - count));
		const candidate = {
			lines: selected,
			nextOffset: end,
			truncated:
				end - start > selected.length || selected.some((row) => row.truncated),
			hasMore,
		};
		if (byteLength(candidate) > maxLogBytes) {
			if (selected.length === 1) {
				fitSingleLine(candidate, line);
				return candidate;
			}
			if (offset === undefined) page.truncated = true;
			break;
		}
		page = candidate;
		if (selected.length === count) break;
		current = following;
	}

	if (offset === undefined) {
		page.lines.reverse();
		if (!page.lines.length) page.truncated = nextOffset > 0;
	}
	return page;
}
