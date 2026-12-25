import { expect, test } from "vitest";
import { JobLogs } from "../src/logs.ts";

test("caps partial stdout and stderr together and preserves UTF-8 suffix and offsets", () => {
	const logs = new JobLogs(6, () => {});
	logs.write("stdout", Buffer.from("old\nshort"));
	const unicode = Buffer.from("前半あい");
	logs.write("stderr", unicode.subarray(0, 7));
	logs.write("stderr", unicode.subarray(7));
	expect(logs.read({})).toEqual({ lines: [], nextOffset: 1, truncated: true });
	logs.end("stderr");
	expect(logs.read({ tail: 1 })).toEqual({
		lines: [{ offset: 1, stream: "stderr", message: "あい", truncated: true }],
		nextOffset: 2,
		truncated: true,
	});
	logs.end("stdout");
	expect(logs.read({ offset: 0 })).toEqual({
		lines: [{ offset: 1, stream: "stderr", message: "あい", truncated: true }],
		nextOffset: 3,
		truncated: true,
	});
});

test("uses a missing offset for a discarded line and charges only genuine empty lines", () => {
	const emitted: unknown[] = [];
	const logs = new JobLogs(3, (line) => emitted.push(line));
	logs.write("stdout", Buffer.from("old"));
	logs.write("stderr", Buffer.from("NEW\n"));
	logs.write("stdout", Buffer.from("\n"));
	expect(logs.read({ offset: 0 })).toEqual({
		lines: [{ offset: 0, stream: "stderr", message: "NEW" }],
		nextOffset: 2,
		truncated: true,
	});
	expect(logs.read({ tail: 1 })).toEqual({
		lines: [],
		nextOffset: 2,
		truncated: true,
	});
	expect(emitted).toEqual([{ offset: 0, stream: "stderr", message: "NEW" }]);
	logs.write("stdout", Buffer.from("\n"));
	expect(logs.read({ offset: 2 })).toEqual({
		lines: [{ offset: 2, stream: "stdout", message: "" }],
		nextOffset: 3,
		truncated: false,
	});
	expect(logs.read({ tail: 3 })).toEqual({
		lines: [
			{ offset: 0, stream: "stderr", message: "EW", truncated: true },
			{ offset: 2, stream: "stdout", message: "" },
		],
		nextOffset: 3,
		truncated: true,
	});
});

test("keeps the retained range and stream identity of many empty lines", () => {
	const limit = 1025;
	const nextOffset = 4099;
	const logs = new JobLogs(limit, () => {});
	const newline = Buffer.from("\n");
	for (let offset = 0; offset < nextOffset; offset++) {
		logs.write(offset % 2 === 0 ? "stdout" : "stderr", newline);
	}
	const range = {
		lines: Array.from({ length: limit }, (_, index) => {
			const offset = nextOffset - limit + index;
			return {
				offset,
				stream: offset % 2 === 0 ? "stdout" : "stderr",
				message: "",
			};
		}),
		nextOffset,
		truncated: false,
	};
	expect(logs.read({ tail: limit })).toEqual(range);
	expect(logs.read({ offset: nextOffset - limit })).toEqual(range);
	expect(logs.read({ offset: nextOffset - limit - 1 })).toEqual({
		...range,
		truncated: true,
	});
	expect(logs.read({ offset: nextOffset })).toEqual({
		lines: [],
		nextOffset,
		truncated: false,
	});
});

test("omits a UTF-8 character cut in the middle by log eviction", () => {
	const logs = new JobLogs(5, () => {});
	logs.write("stdout", Buffer.from("前あい\n"));
	expect(logs.read({ tail: 1 })).toEqual({
		lines: [{ offset: 0, stream: "stdout", message: "い", truncated: true }],
		nextOffset: 1,
		truncated: true,
	});
});

test("bounds empty lines and keeps a full-size line intact", () => {
	const logs = new JobLogs(4, () => {});
	logs.write("stdout", Buffer.from("\n\n\n\n\n"));
	expect(logs.read({}).lines.map(({ offset }) => offset)).toEqual([1, 2, 3, 4]);
	logs.write("stderr", Buffer.from("full\n"));
	expect(logs.read({ offset: 5 })).toEqual({
		lines: [{ offset: 5, stream: "stderr", message: "full" }],
		nextOffset: 6,
		truncated: false,
	});
});

test("returns a truncated long line and leaves later cursor reads untruncated", () => {
	const logs = new JobLogs(4, () => {});
	logs.write("stdout", Buffer.from("123456789\n"));
	expect(logs.read({ offset: 0 })).toEqual({
		lines: [{ offset: 0, stream: "stdout", message: "6789", truncated: true }],
		nextOffset: 1,
		truncated: true,
	});
	expect(logs.read({ offset: 1 })).toEqual({
		lines: [],
		nextOffset: 1,
		truncated: false,
	});
});

test("recognizes CRLF when the line ending is split across reads", () => {
	const logs = new JobLogs(4, () => {});
	logs.write("stdout", Buffer.from("full\r"));
	logs.write("stdout", Buffer.from("\n"));
	expect(logs.read({})).toEqual({
		lines: [{ offset: 0, stream: "stdout", message: "full" }],
		nextOffset: 1,
		truncated: false,
	});
});

test("evicts bytes across incomplete and completed lines in receive order", () => {
	const logs = new JobLogs(6, () => {});
	logs.write("stdout", Buffer.from("abc"));
	logs.write("stderr", Buffer.from("DEFG"));
	logs.write("stdout", Buffer.from("h\n"));
	logs.write("stderr", Buffer.from("\n"));
	expect(logs.read({})).toEqual({
		lines: [
			{ offset: 0, stream: "stdout", message: "ch", truncated: true },
			{ offset: 1, stream: "stderr", message: "DEFG" },
		],
		nextOffset: 2,
		truncated: true,
	});
	expect(logs.read({ offset: 1 }).truncated).toBe(false);
});

test("reports missing offsets even when an earlier completed line remains", () => {
	const logs = new JobLogs(4, () => {});
	logs.write("stdout", Buffer.from("abc"));
	logs.write("stderr", Buffer.from("D\n"));
	logs.write("stdout", Buffer.from("\n"));
	logs.write("stderr", Buffer.from("HJK\n"));
	expect(logs.read({})).toEqual({
		lines: [
			{ offset: 0, stream: "stderr", message: "D" },
			{ offset: 2, stream: "stderr", message: "HJK" },
		],
		nextOffset: 3,
		truncated: true,
	});
	expect(logs.read({ offset: 1 }).truncated).toBe(true);
	expect(logs.read({ tail: 1 }).truncated).toBe(false);
});

test("reads a small delta beyond several blocks of short and empty rows", () => {
	const history = 4103;
	const logs = new JobLogs(16_384, () => {});
	logs.write("stdout", Buffer.from("x\n".repeat(history)));
	const cursor = logs.read({ tail: 0 }).nextOffset;
	expect(cursor).toBe(history);
	expect(logs.read({ offset: cursor })).toEqual({
		lines: [],
		nextOffset: cursor,
		truncated: false,
	});
	logs.write("stderr", Buffer.from("\nk\n"));
	logs.write("stdout", Buffer.from("世\n"));
	const delta = [
		{ offset: cursor, stream: "stderr", message: "" },
		{ offset: cursor + 1, stream: "stderr", message: "k" },
		{ offset: cursor + 2, stream: "stdout", message: "世" },
	];
	expect(logs.read({ offset: cursor })).toEqual({
		lines: delta,
		nextOffset: cursor + 3,
		truncated: false,
	});
	expect(logs.read({ tail: 3 })).toEqual(logs.read({ offset: cursor }));
	expect(logs.read({ offset: cursor + 3 })).toEqual({
		lines: [],
		nextOffset: cursor + 3,
		truncated: false,
	});
	expect(logs.read({}).lines[0]).toEqual({
		offset: 0,
		stream: "stdout",
		message: "x",
	});
});

test("evicts the original fragments of interleaved lines after both are packed", () => {
	const logs = new JobLogs(10, () => {});
	logs.write("stdout", Buffer.from("abc"));
	logs.write("stderr", Buffer.from("12"));
	logs.write("stdout", Buffer.from("def\n"));
	logs.write("stderr", Buffer.from("34\n"));
	logs.write("stdout", Buffer.from("XYZ\nba\n"));
	expect(logs.read({})).toEqual({
		lines: [
			{ offset: 0, stream: "stdout", message: "def", truncated: true },
			{ offset: 1, stream: "stderr", message: "34", truncated: true },
			{ offset: 2, stream: "stdout", message: "XYZ" },
			{ offset: 3, stream: "stdout", message: "ba" },
		],
		nextOffset: 4,
		truncated: true,
	});
	logs.write("stderr", Buffer.from(`${"Z".repeat(10)}\n`));
	expect(logs.read({ offset: 3 })).toEqual({
		lines: [{ offset: 4, stream: "stderr", message: "Z".repeat(10) }],
		nextOffset: 5,
		truncated: true,
	});
});

test("evicts complete blocks and keeps the suffix of an older large line", () => {
	const logs = new JobLogs(70_000, () => {});
	logs.write("stdout", Buffer.from("a\n".repeat(4099)));
	logs.write("stderr", Buffer.from(`${"b".repeat(70_000)}\n`));
	logs.write("stdout", Buffer.from(`${"c".repeat(50_000)}\n`));
	const last = [
		{
			offset: 4099,
			stream: "stderr",
			message: "b".repeat(20_000),
			truncated: true,
		},
		{ offset: 4100, stream: "stdout", message: "c".repeat(50_000) },
	];
	expect(logs.read({})).toEqual({
		lines: last,
		nextOffset: 4101,
		truncated: true,
	});
	expect(logs.read({ tail: 1 })).toEqual({
		lines: last.slice(1),
		nextOffset: 4101,
		truncated: false,
	});
});
