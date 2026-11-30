import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import {
	formatWebLogicLogLine,
	parseJavaStackTraceLinks,
	resolveStackTraceSourceFile,
	stripAnsiCodes
} from '../src/core/weblogic/weblogicLogFormatter';

test('formatWebLogicLogLine colorizes severity, BEA codes, states, and normalizes CRLF', () => {
	const errorOut = formatWebLogicLogLine('java.lang.NullPointerException: boom\nCaused by: bad');
	assert.ok(errorOut.includes('\x1b[31m'));
	assert.ok(errorOut.includes('\r\n'));

	const warnOut = formatWebLogicLogLine('<Warning> <HTTP> <BEA-101020> Slow response');
	assert.ok(warnOut.includes('\x1b[33m'));
	assert.ok(warnOut.includes('\x1b[36m<BEA-101020>\x1b[0m'));

	const runningOut = formatWebLogicLogLine('<Notice> <WebLogicServer> <BEA-000360> Server started in RUNNING mode');
	assert.ok(runningOut.includes('\x1b[36m<BEA-000360>\x1b[0m'));
	assert.ok(runningOut.includes('\x1b[32mRUNNING\x1b[0m'));
});

test('parseJavaStackTraceLinks handles inner classes and ANSI-stripped indices', () => {
	const coloredLine = '\x1b[31m\tat com.example.pms.OuterService$InnerTask.execute(OuterService.java:142)\x1b[0m';
	const links = parseJavaStackTraceLinks(coloredLine);
	assert.equal(links.length, 1);
	const link = links[0];
	assert.equal(link.className, 'com.example.pms.OuterService');
	assert.equal(link.packagePath, 'com/example/pms');
	assert.equal(link.fileName, 'OuterService.java');
	assert.equal(link.lineNumber, 142);

	const plain = stripAnsiCodes(coloredLine);
	assert.equal(plain.slice(link.startIndex, link.startIndex + link.length), 'OuterService.java:142');
});

test('resolveStackTraceSourceFile disambiguates duplicate filenames across projects by package path', () => {
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jdev-logfmt-'));
	try {
		const srcA = path.join(tmpRoot, 'projA', 'src');
		const srcB = path.join(tmpRoot, 'projB', 'src');
		const fileA = path.join(srcA, 'com', 'alpha', 'Helper.java');
		const fileB = path.join(srcB, 'com', 'beta', 'Helper.java');
		fs.mkdirSync(path.dirname(fileA), { recursive: true });
		fs.mkdirSync(path.dirname(fileB), { recursive: true });
		fs.writeFileSync(fileA, 'package com.alpha;\nclass Helper {}\n', 'utf8');
		fs.writeFileSync(fileB, 'package com.beta;\nclass Helper {}\n', 'utf8');

		const resolved = resolveStackTraceSourceFile(
			{ packagePath: 'com/beta', fileName: 'Helper.java' },
			[srcA, srcB]
		);
		assert.equal(resolved, fileB);

		const fallback = resolveStackTraceSourceFile(
			{ packagePath: 'com/unknown', fileName: 'Helper.java' },
			[srcA, srcB]
		);
		assert.equal(fallback, fileA);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});
