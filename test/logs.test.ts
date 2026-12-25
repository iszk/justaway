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
		lines: [
			{ offset: 1, stream: "stderr", message: "い", truncated: true },
			{ offset: 2, stream: "stdout", message: "", truncated: true },
		],
		nextOffset: 3,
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
