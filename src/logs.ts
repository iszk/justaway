export type Stream = "stdout" | "stderr";

export interface LogLine {
	offset: number;
	stream: Stream;
	message: string;
	truncated?: true;
}

export interface LogQuery {
	tail?: number;
	offset?: number;
}

const rowsPerBlock = 1024;
const bytesPerBlock = 32 * 1024;
const present = 1;
const stderr = 2;
const truncated = 4;

class LineBlock {
	readonly offset: number;
	end: number;
	live = 0;
	private used = 0;
	private bytes = Buffer.alloc(0);
	private flags = new Uint8Array(1);
	// Each slot stores the current start and the original end in the byte slab.
	private bounds: Uint16Array | Float64Array;

	constructor(offset: number, length: number) {
		this.offset = this.end = offset;
		this.bounds =
			length <= bytesPerBlock ? new Uint16Array(2) : new Float64Array(2);
	}

	fits(offset: number, length: number) {
		return (
			offset - this.offset < rowsPerBlock && this.used + length <= bytesPerBlock
		);
	}

	append(offset: number, stream: Stream, bytes: Buffer, partial: boolean) {
		const slot = offset - this.offset;
		const end = this.used + bytes.length;
		if (slot >= this.flags.length) {
			const capacity = 2 ** Math.ceil(Math.log2(slot + 1));
			const flags = new Uint8Array(capacity);
			flags.set(this.flags);
			this.flags = flags;
			const bounds = new Uint16Array(capacity * 2);
			bounds.set(this.bounds);
			this.bounds = bounds;
		}
		if (end > this.bytes.length) {
			const capacity = Math.max(
				end,
				Math.min(bytesPerBlock, Math.max(128, this.bytes.length * 2)),
			);
			const buffer = Buffer.allocUnsafeSlow(capacity);
			this.bytes.copy(buffer, 0, 0, this.used);
			this.bytes = buffer;
		}
		bytes.copy(this.bytes, this.used);
		this.flags[slot] =
			present | (stream === "stderr" ? stderr : 0) | (partial ? truncated : 0);
		this.bounds[slot * 2] = this.used;
		this.bounds[slot * 2 + 1] = end;
		this.used = end;
		this.end = offset + 1;
		this.live++;
		return slot;
	}

	cost(slot: number) {
		return Math.max(
			1,
			(this.bounds[slot * 2 + 1] ?? 0) - (this.bounds[slot * 2] ?? 0),
		);
	}

	discard(slot: number, count: number) {
		if (this.cost(slot) === count) {
			this.flags[slot] = 0;
			this.live--;
			return;
		}
		const position = slot * 2;
		const start = (this.bounds[position] ?? 0) + count;
		this.flags[slot] = (this.flags[slot] ?? 0) | truncated;
		this.bounds[position] = start;
		// A dedicated large line can release its discarded prefix while it is still retained.
		if (this.used > bytesPerBlock && start >= this.bytes.length / 2) {
			this.bytes = Buffer.copyBytesFrom(this.bytes.subarray(start, this.used));
			this.used -= start;
			this.bounds[position] = 0;
			this.bounds[position + 1] = this.used;
		}
	}

	read(slot: number, maxBytes?: number): LogLine | undefined {
		const flags = this.flags[slot] ?? 0;
		if (!(flags & present)) return undefined;
		let start = this.bounds[slot * 2] ?? 0;
		const end = this.bounds[slot * 2 + 1] ?? 0;
		const cutoff =
			maxBytes === undefined ? start : Math.max(start, end - maxBytes);
		const partial = Boolean(flags & truncated) || cutoff > start;
		start = cutoff;
		// Skip leading continuation bytes if the cutoff bisected a character.
		if (partial) {
			while (start < end && ((this.bytes[start] ?? 0) & 0xc0) === 0x80) start++;
		}
		return {
			offset: this.offset + slot,
			stream: flags & stderr ? "stderr" : "stdout",
			message: this.bytes.toString("utf8", start, end),
			...(partial ? { truncated: true } : {}),
		};
	}
}

interface PendingLine {
	fragments: Set<Fragment>;
	truncated: boolean;
	cr?: Fragment;
}

interface Link {
	previous?: Retained;
	next?: Retained;
}

interface Fragment extends Link {
	kind: "pending";
	line: PendingLine;
	bytes: Buffer;
	cost: number;
}

interface Span extends Link {
	kind: "span";
	block: LineBlock;
	first: number;
	end: number;
}

interface Part extends Link {
	kind: "part";
	block: LineBlock;
	slot: number;
	cost: number;
}

type Retained = Fragment | Span | Part;

function pendingLine(): PendingLine {
	return { fragments: new Set(), truncated: false };
}

const empty = Buffer.alloc(0);
const carriageReturn = Buffer.from("\r");

export class JobLogs {
	private readonly pending = { stdout: pendingLine(), stderr: pendingLine() };
	private readonly blocks: LineBlock[] = [];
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
		const line = this.pending[stream];
		let start = 0;
		for (
			let end = chunk.indexOf(10);
			end !== -1;
			end = chunk.indexOf(10, start)
		) {
			if (!line.fragments.size && !line.truncated) {
				const textEnd = end > start && chunk[end - 1] === 13 ? end - 1 : end;
				this.complete(stream, chunk.subarray(start, textEnd));
			} else {
				if (end > start) this.fragment(line, chunk.subarray(start, end));
				this.finishPending(stream);
			}
			start = end + 1;
		}
		if (start < chunk.length) this.fragment(line, chunk.subarray(start));
	}

	end(stream: Stream) {
		const line = this.pending[stream];
		this.resolveCR(line, true);
		if (line.fragments.size || line.truncated) this.finishPending(stream);
	}

	private fragment(line: PendingLine, bytes: Buffer) {
		this.resolveCR(line, true);
		const trailingCR = bytes.at(-1) === 13;
		const text = trailingCR ? bytes.subarray(0, -1) : bytes;
		if (text.length) this.appendFragment(line, Buffer.from(text), text.length);
		// Preserve the position of a CR until the next byte distinguishes content from a delimiter.
		if (trailingCR) line.cr = this.appendFragment(line, carriageReturn, 0);
		this.trim();
	}

	private resolveCR(line: PendingLine, literal: boolean) {
		const cr = line.cr;
		if (!cr) return;
		line.cr = undefined;
		if (literal) {
			cr.cost = 1;
			this.size++;
		} else {
			this.unlink(cr);
			line.fragments.delete(cr);
		}
		this.trim();
	}

	private appendFragment(line: PendingLine, bytes: Buffer, cost: number) {
		const fragment: Fragment = { kind: "pending", line, bytes, cost };
		this.link(fragment);
		line.fragments.add(fragment);
		this.size += cost;
		return fragment;
	}

	private link(entry: Retained, next?: Retained) {
		const previous = next ? next.previous : this.last;
		entry.previous = previous;
		entry.next = next;
		if (previous) previous.next = entry;
		else this.first = entry;
		if (next) next.previous = entry;
		else this.last = entry;
	}

	private unlink({ previous, next }: Retained) {
		if (previous) previous.next = next;
		else this.first = next;
		if (next) next.previous = previous;
		else this.last = previous;
	}

	private trim() {
		let entry = this.first;
		while (entry && this.size > this.limit) {
			const cost =
				entry.kind === "span" ? entry.block.cost(entry.first) : entry.cost;
			const discarded = Math.min(this.size - this.limit, cost);
			this.size -= discarded;
			if (entry.kind === "pending") {
				if (!cost) {
					entry = entry.next;
					continue;
				}
				entry.line.truncated = true;
				if (discarded === cost) entry.line.fragments.delete(entry);
				else {
					entry.bytes = entry.bytes.subarray(discarded);
					entry.cost -= discarded;
				}
			} else {
				const slot = entry.kind === "span" ? entry.first : entry.slot;
				entry.block.discard(slot, discarded);
				if (!entry.block.live)
					this.blocks.splice(this.blocks.indexOf(entry.block), 1);
				if (
					entry.kind === "span" &&
					discarded === cost &&
					++entry.first < entry.end
				)
					continue;
				if (entry.kind === "part") entry.cost -= discarded;
			}
			if (discarded === cost) {
				this.unlink(entry);
				entry = entry.next;
			}
		}
	}

	private store(stream: Stream, bytes: Buffer, partial: boolean) {
		const offset = this.nextOffset++;
		let block = this.blocks.at(-1);
		if (!block?.fits(offset, bytes.length)) {
			block = new LineBlock(offset, bytes.length);
			this.blocks.push(block);
		}
		return { block, slot: block.append(offset, stream, bytes, partial) };
	}

	private linkSpan(block: LineBlock, slot: number, next?: Retained) {
		const previous = next ? next.previous : this.last;
		if (
			previous?.kind === "span" &&
			previous.block === block &&
			previous.end === slot
		) {
			previous.end++;
		} else {
			this.link({ kind: "span", block, first: slot, end: slot + 1 }, next);
		}
	}

	private complete(stream: Stream, bytes: Buffer) {
		const discarded = Math.max(0, bytes.length - this.limit);
		const retained = discarded ? bytes.subarray(discarded) : bytes;
		const { block, slot } = this.store(stream, retained, discarded > 0);
		this.linkSpan(block, slot);
		this.size += Math.max(1, retained.length);
		this.trim();
		this.emit(block, slot);
	}

	private finishPending(stream: Stream) {
		const line = this.pending[stream];
		this.resolveCR(line, false);
		const fragments = [...line.fragments];
		if (fragments.length === 0) {
			if (line.truncated) this.nextOffset++;
			else this.complete(stream, empty);
		} else {
			const bytes = Buffer.concat(fragments.map((fragment) => fragment.bytes));
			const { block, slot } = this.store(stream, bytes, line.truncated);
			// A contiguous line needs one span. If the streams interleaved mid-line,
			// keep the original eviction positions and share the packed body.
			if (
				fragments.every(
					(fragment, index) =>
						index === 0 || fragments[index - 1]?.next === fragment,
				)
			) {
				const next = fragments.at(-1)?.next;
				for (const fragment of fragments) this.unlink(fragment);
				this.linkSpan(block, slot, next);
			} else {
				for (const fragment of fragments) {
					const next = fragment.next;
					this.unlink(fragment);
					this.link({ kind: "part", block, slot, cost: fragment.cost }, next);
				}
			}
			this.emit(block, slot);
		}
		line.fragments.clear();
		line.truncated = false;
	}

	private emit(block: LineBlock, slot: number) {
		const line = block.read(slot);
		if (line) this.onLine(line);
	}

	read(query: LogQuery) {
		const start =
			query.tail === undefined
				? (query.offset ?? 0)
				: Math.max(0, this.nextOffset - query.tail);
		const lines = [...this.readLines(start)];
		return {
			lines,
			nextOffset: this.nextOffset,
			truncated:
				lines.length < this.nextOffset - start ||
				lines.some((line) => line.truncated),
		};
	}

	completedLines(offset: number | undefined, maxLineBytes: number) {
		return {
			lines: this.readLines(offset ?? 0, offset === undefined, maxLineBytes),
			nextOffset: this.nextOffset,
		};
	}

	private firstBlock(start: number) {
		let first = 0;
		let end = this.blocks.length;
		while (first < end) {
			const middle = first + Math.floor((end - first) / 2);
			const block = this.blocks[middle];
			if (block && block.end <= start) first = middle + 1;
			else end = middle;
		}
		return first;
	}

	private *readLines(start: number, newestFirst = false, maxBytes?: number) {
		const first = this.firstBlock(start);
		const step = newestFirst ? -1 : 1;
		for (
			let index = newestFirst ? this.blocks.length - 1 : first;
			index >= first && index < this.blocks.length;
			index += step
		) {
			const block = this.blocks[index];
			if (!block) break;
			const low = Math.max(0, start - block.offset);
			const high = block.end - block.offset - 1;
			for (
				let slot = newestFirst ? high : low;
				slot >= low && slot <= high;
				slot += step
			) {
				const line = block.read(slot, maxBytes);
				if (line) yield line;
			}
		}
	}
}
