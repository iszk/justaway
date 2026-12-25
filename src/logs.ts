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

interface Fragment {
	line: Line;
	bytes: Buffer;
	cost: number;
	previous?: Fragment;
	next?: Fragment;
}

function pendingLine(): Line {
	return { fragments: new Set(), truncated: false };
}

const carriageReturn = Buffer.from("\r");

export class JobLogs {
	private readonly pending = { stdout: pendingLine(), stderr: pendingLine() };
	private readonly lines = new Map<number, { stream: Stream; line: Line }>();
	private first?: Fragment;
	private last?: Fragment;
	private size = 0;
	private nextOffset = 0;

	constructor(
		private readonly limit: number,
		private readonly onLine: (line: LogLine) => void,
	) {}

	write(stream: Stream, chunk: Buffer) {
		let start = 0;
		for (
			let end = chunk.indexOf(10);
			end !== -1;
			end = chunk.indexOf(10, start)
		) {
			this.fragment(this.pending[stream], chunk.subarray(start, end));
			this.finishLine(stream);
			start = end + 1;
		}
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
		const fragment: Fragment = { line, bytes, cost, previous: this.last };
		if (this.last) this.last.next = fragment;
		else this.first = fragment;
		this.last = fragment;
		line.fragments.add(fragment);
		this.size += cost;
		return fragment;
	}

	private remove(fragment: Fragment) {
		const { line, previous, next } = fragment;
		if (previous) previous.next = next;
		else this.first = next;
		if (next) next.previous = previous;
		else this.last = previous;
		line.fragments.delete(fragment);
		this.size -= fragment.cost;
		if (line.offset !== undefined && line.fragments.size === 0)
			this.lines.delete(line.offset);
	}

	private trim() {
		for (
			let fragment = this.first;
			fragment && this.size > this.limit;
			fragment = fragment.next
		) {
			if (fragment.cost === 0) continue;
			const excess = this.size - this.limit;
			fragment.line.truncated = true;
			if (excess >= fragment.cost) {
				this.remove(fragment);
			} else {
				fragment.bytes = fragment.bytes.subarray(excess);
				fragment.cost -= excess;
				this.size -= excess;
			}
		}
	}

	private finishLine(stream: Stream) {
		const line = this.pending[stream];
		this.resolveCR(line, false);
		const offset = this.nextOffset++;
		line.offset = offset;
		this.pending[stream] = pendingLine();
		this.lines.set(offset, { stream, line });
		// Charge empty lines one byte so empty output cannot grow storage without bound.
		if (!line.fragments.size) this.append(line, Buffer.alloc(0), 1);
		this.trim();
		this.onLine(this.format(offset, stream, line));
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
		for (const [offset, { stream, line }] of this.lines) {
			if (offset >= start) lines.push(this.format(offset, stream, line));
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
