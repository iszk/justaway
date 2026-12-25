export type Stream = "stdout" | "stderr";

interface LogLine {
	offset: number;
	stream: Stream;
	message: string;
	truncated?: true;
}

export interface LogQuery {
	tail?: number;
	offset?: number;
}

interface Line {
	fragments: Set<Fragment>;
	truncated: boolean;
	offset?: number;
	cr?: Fragment;
}

interface Link {
	previous?: Retained;
	next?: Retained;
}

interface Fragment extends Link {
	kind: "fragment";
	line: Line;
	bytes: Buffer;
	cost: number;
}

interface EmptyRun extends Link {
	kind: "empty";
	offset: number;
	length: number;
	skipped: number;
	stream: Stream;
	alternate?: Uint8Array;
}

type Retained = Fragment | EmptyRun;
type Completed = { kind: "line"; stream: Stream; line: Line } | EmptyRun;

// Consecutive empty lines share an eviction entry and an offset index entry.
// Mixed streams within a run use a bit per line.
const emptyRunSize = 1024;

function pendingLine(): Line {
	return { fragments: new Set(), truncated: false };
}

const carriageReturn = Buffer.from("\r");

export class JobLogs {
	private readonly pending = { stdout: pendingLine(), stderr: pendingLine() };
	private readonly lines = new Map<number, Completed>();
	private readonly limit: number;
	private readonly onLine: (line: LogLine) => void;
	private first?: Retained;
	private last?: Retained;
	private size = 0;
	private nextOffset = 0;

	constructor(limit: number, onLine: (line: LogLine) => void) {
		this.limit = limit;
		this.onLine = onLine;
	}

	write(stream: Stream, chunk: Buffer) {
		let start = 0;
		for (
			let end = chunk.indexOf(10);
			end !== -1;
			end = chunk.indexOf(10, start)
		) {
			if (end > start)
				this.fragment(this.pending[stream], chunk.subarray(start, end));
			this.finishLine(stream);
			start = end + 1;
		}
		if (start < chunk.length)
			this.fragment(this.pending[stream], chunk.subarray(start));
	}

	end(stream: Stream) {
		const line = this.pending[stream];
		this.resolveCR(line, true);
		if (line.fragments.size || line.truncated) this.finishLine(stream);
	}

	private fragment(line: Line, bytes: Buffer) {
		if (!bytes.length) return;
		this.resolveCR(line, true);
		const trailingCR = bytes.at(-1) === 13;
		const text = trailingCR ? bytes.subarray(0, -1) : bytes;
		if (text.length) this.append(line, Buffer.from(text), text.length);
		// Keep the CR in receive order until the next chunk distinguishes
		// literal content from a CRLF delimiter.
		if (trailingCR) line.cr = this.append(line, carriageReturn, 0);
		this.trim();
	}

	private resolveCR(line: Line, literal: boolean) {
		const cr = line.cr;
		if (!cr) return;
		line.cr = undefined;
		if (literal) {
			cr.cost = 1;
			this.size++;
		} else {
			this.remove(cr);
		}
		this.trim();
	}

	private append(line: Line, bytes: Buffer, cost: number) {
		const fragment: Fragment = { kind: "fragment", line, bytes, cost };
		this.link(fragment);
		line.fragments.add(fragment);
		this.size += cost;
		return fragment;
	}

	private link(entry: Retained) {
		entry.previous = this.last;
		if (this.last) this.last.next = entry;
		else this.first = entry;
		this.last = entry;
	}

	private unlink({ previous, next }: Retained) {
		if (previous) previous.next = next;
		else this.first = next;
		if (next) next.previous = previous;
		else this.last = previous;
	}

	private remove(fragment: Fragment) {
		const { line } = fragment;
		this.unlink(fragment);
		line.fragments.delete(fragment);
		this.size -= fragment.cost;
		if (line.offset !== undefined && line.fragments.size === 0)
			this.lines.delete(line.offset);
	}

	private trim() {
		for (
			let entry = this.first;
			entry && this.size > this.limit;
			entry = entry.next
		) {
			const excess = this.size - this.limit;
			if (entry.kind === "empty") {
				const discarded = Math.min(excess, entry.length - entry.skipped);
				entry.skipped += discarded;
				this.size -= discarded;
				if (entry.skipped === entry.length) {
					this.unlink(entry);
					this.lines.delete(entry.offset);
				}
				continue;
			}
			if (entry.cost === 0) continue;
			entry.line.truncated = true;
			if (excess >= entry.cost) {
				this.remove(entry);
			} else {
				entry.bytes = entry.bytes.subarray(excess);
				entry.cost -= excess;
				this.size -= excess;
			}
		}
	}

	private finishLine(stream: Stream) {
		const line = this.pending[stream];
		this.resolveCR(line, false);
		const offset = this.nextOffset++;
		if (!line.fragments.size) {
			// A fully discarded line advances the cursor without evicting newer bytes.
			if (!line.truncated) this.finishEmptyLine(offset, stream);
			line.truncated = false;
			return;
		}
		line.offset = offset;
		this.pending[stream] = pendingLine();
		this.lines.set(offset, { kind: "line", stream, line });
		this.onLine(this.format(offset, stream, line));
	}

	private finishEmptyLine(offset: number, stream: Stream) {
		let run = this.last;
		if (
			run?.kind !== "empty" ||
			run.length === emptyRunSize ||
			run.offset + run.length !== offset
		) {
			run = { kind: "empty", offset, length: 0, skipped: 0, stream };
			this.link(run);
			this.lines.set(offset, run);
		}
		if (stream !== run.stream) {
			run.alternate ??= new Uint8Array(emptyRunSize / 8);
			const index = run.length >> 3;
			run.alternate[index] =
				(run.alternate[index] ?? 0) | (1 << (run.length & 7));
		}
		run.length++;
		this.size++;
		this.trim();
		this.onLine({ offset, stream, message: "" });
	}

	private format(offset: number, stream: Stream, line: Line): LogLine {
		const bytes = Buffer.concat(
			Array.from(line.fragments, (fragment) => fragment.bytes),
		);
		let start = 0;
		// Skip leading continuation bytes if the cutoff bisected a character.
		while (
			line.truncated &&
			start < bytes.length &&
			((bytes[start] ?? 0) & 0xc0) === 0x80
		)
			start++;
		return {
			offset,
			stream,
			message: bytes.toString("utf8", start),
			...(line.truncated ? { truncated: true } : {}),
		};
	}

	read(query: LogQuery) {
		const start =
			query.tail === undefined
				? (query.offset ?? 0)
				: Math.max(0, this.nextOffset - query.tail);
		const lines: LogLine[] = [];
		if (start >= this.nextOffset) {
			return { lines, nextOffset: this.nextOffset, truncated: false };
		}
		for (const [offset, entry] of this.lines) {
			if (entry.kind === "line") {
				if (offset >= start)
					lines.push(this.format(offset, entry.stream, entry.line));
			} else {
				const other = entry.stream === "stdout" ? "stderr" : "stdout";
				for (
					let position = Math.max(entry.skipped, start - offset);
					position < entry.length;
					position++
				) {
					const alternate =
						(entry.alternate?.[position >> 3] ?? 0) & (1 << (position & 7));
					lines.push({
						offset: offset + position,
						stream: alternate ? other : entry.stream,
						message: "",
					});
				}
			}
		}
		return {
			lines,
			nextOffset: this.nextOffset,
			truncated:
				lines.length < Math.max(0, this.nextOffset - start) ||
				lines.some((line) => line.truncated),
		};
	}
}
