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

const emptyChunk = Buffer.alloc(0);
const carriageReturn = Buffer.from("\r");

class PendingLine {
	private chunks: Buffer[] = [];
	private head = 0;
	length = 0;
	truncated = false;
	trailingCR = false;

	append(bytes: Buffer) {
		if (!bytes.length) return;
		this.chunks.push(Buffer.from(bytes));
		this.length += bytes.length;
	}

	discard(count: number) {
		if (count === 0) return;
		this.length -= count;
		this.truncated = true;
		while (count > 0) {
			const chunk = this.chunks[this.head];
			if (!chunk) throw new Error("Pending log length is inconsistent.");
			if (count < chunk.length) {
				this.chunks[this.head] = chunk.subarray(count);
				break;
			}
			count -= chunk.length;
			this.chunks[this.head] = emptyChunk;
			this.head++;
		}
		if (
			this.head === this.chunks.length ||
			(this.head >= 64 && this.head * 2 >= this.chunks.length)
		) {
			this.chunks = this.chunks.slice(this.head);
			this.head = 0;
		}
	}

	take() {
		const bytes = Buffer.concat(this.chunks.slice(this.head), this.length);
		this.chunks = [];
		this.head = 0;
		this.length = 0;
		this.trailingCR = false;
		const truncated = this.truncated;
		this.truncated = false;
		return { bytes, truncated };
	}
}

export class JobLogs {
	private readonly pending = {
		stdout: new PendingLine(),
		stderr: new PendingLine(),
	};
	private readonly lines = new Map<
		number,
		{ stream: Stream; bytes: Buffer; truncated: boolean }
	>();
	private firstOffset = 0;
	private nextOffset = 0;
	private lineBytes = 0;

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
			this.fragment(stream, chunk.subarray(start, end));
			this.finishLine(stream);
			start = end + 1;
		}
		this.fragment(stream, chunk.subarray(start));
	}

	end(stream: Stream) {
		const pending = this.pending[stream];
		if (pending.trailingCR) this.append(stream, carriageReturn);
		if (pending.length || pending.truncated) this.finishLine(stream);
	}

	private fragment(stream: Stream, bytes: Buffer) {
		if (!bytes.length) return;
		const pending = this.pending[stream];
		if (pending.trailingCR) this.append(stream, carriageReturn);
		pending.trailingCR = bytes.at(-1) === 13;
		this.append(stream, pending.trailingCR ? bytes.subarray(0, -1) : bytes);
	}

	private append(stream: Stream, bytes: Buffer) {
		const pending = this.pending[stream];
		const discard = this.makeRoom(stream, bytes.length);
		if (discard) pending.truncated = true;
		pending.append(bytes.subarray(discard));
	}

	private makeRoom(stream: Stream, incomingBytes: number) {
		const current = this.pending[stream];
		const other = this.pending[stream === "stdout" ? "stderr" : "stdout"];
		let overflow = Math.max(
			0,
			this.lineBytes +
				current.length +
				other.length +
				incomingBytes -
				this.limit,
		);
		while (overflow > 0 && this.firstOffset < this.nextOffset) {
			const offset = this.firstOffset++;
			const line = this.lines.get(offset);
			if (!line) throw new Error("Retained log offsets are inconsistent.");
			const cost = Math.max(1, line.bytes.length);
			this.lines.delete(offset);
			this.lineBytes -= cost;
			overflow -= cost;
		}
		const fromOther = Math.min(Math.max(0, overflow), other.length);
		other.discard(fromOther);
		overflow -= fromOther;
		const fromCurrent = Math.min(Math.max(0, overflow), current.length);
		current.discard(fromCurrent);
		return Math.max(0, overflow - fromCurrent);
	}

	private finishLine(stream: Stream) {
		const { bytes, truncated } = this.pending[stream].take();
		let start = 0;
		// A byte-based cutoff can bisect a UTF-8 character.
		while (
			truncated &&
			start < bytes.length &&
			((bytes[start] ?? 0) & 0xc0) === 0x80
		)
			start++;
		const retained = bytes.subarray(start);
		const cost = Math.max(1, retained.length);
		this.makeRoom(stream, cost);
		const offset = this.nextOffset++;
		const line = { stream, bytes: retained, truncated };
		this.lines.set(offset, line);
		this.lineBytes += cost;
		this.onLine(this.format(offset, line));
	}

	private format(
		offset: number,
		line: { stream: Stream; bytes: Buffer; truncated: boolean },
	): LogLine {
		return {
			offset,
			stream: line.stream,
			message: line.bytes.toString("utf8"),
			...(line.truncated ? { truncated: true } : {}),
		};
	}

	read(query: LogQuery) {
		const start =
			query.tail === undefined
				? (query.offset ?? 0)
				: Math.max(0, this.nextOffset - query.tail);
		const lines: LogLine[] = [];
		let truncated = start < this.firstOffset;
		for (
			let offset = Math.max(start, this.firstOffset);
			offset < this.nextOffset;
			offset++
		) {
			const entry = this.lines.get(offset);
			if (!entry) throw new Error("Retained log offsets are inconsistent.");
			const line = this.format(offset, entry);
			lines.push(line);
			if (line.truncated) truncated = true;
		}
		return { lines, nextOffset: this.nextOffset, truncated };
	}
}
