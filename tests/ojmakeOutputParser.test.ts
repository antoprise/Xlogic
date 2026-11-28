import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import {
	isIgnorableJvmWarning,
	parseOjmakeOutput,
} from '../src/core/build/ojmakeOutputParser';

describe('ojmakeOutputParser', () => {
	it('ignores HotSpot JVM deprecation warnings on stderr', () => {
		const stderrLine =
			'Java HotSpot(TM) 64-Bit Server VM warning: Using incremental CMS is deprecated and will likely be removed in a future release';
		assert.equal(isIgnorableJvmWarning(stderrLine), true);

		const summary = parseOjmakeOutput(`${stderrLine}\nBuilding project CoreModule...\n`);
		assert.equal(summary.errorCount, 0);
		assert.equal(summary.warningCount, 0);
		assert.equal(summary.diagnostics.length, 0);
	});

	it('parses javac Windows path errors and warnings with or without column numbers', () => {
		const output = [
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Service.java:42:13: error: cannot find symbol',
			'D:\\work\\SampleApp\\WebModule\\src\\com\\example\\PageBean.java:18: warning: [deprecation] oldMethod() in Helper has been deprecated',
		].join('\n');

		const summary = parseOjmakeOutput(output);
		assert.equal(summary.errorCount, 1);
		assert.equal(summary.warningCount, 1);
		assert.deepEqual(summary.diagnostics[0], {
			filePath: 'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Service.java',
			line: 42,
			column: 13,
			severity: 'error',
			message: 'cannot find symbol',
			rawLine: output.split('\n')[0],
		});
		assert.deepEqual(summary.diagnostics[1], {
			filePath: 'D:\\work\\SampleApp\\WebModule\\src\\com\\example\\PageBean.java',
			line: 18,
			column: 1,
			severity: 'warning',
			message: '[deprecation] oldMethod() in Helper has been deprecated',
			rawLine: output.split('\n')[1],
		});
	});

	it('parses both inline and multi-line OJC error/warning formats', () => {
		const output = [
			'Compiling D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Dao.java',
			'Error(15,8): method findAll() not found',
			'Warning: (29,4) unchecked conversion',
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Model.java(9,2): error: missing return statement',
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Util.java: Warning(5,1): unused import',
		].join('\n');

		const summary = parseOjmakeOutput(output);
		assert.equal(summary.errorCount, 2);
		assert.equal(summary.warningCount, 2);

		assert.equal(
			summary.diagnostics[0].filePath,
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Dao.java'
		);
		assert.equal(summary.diagnostics[0].line, 15);
		assert.equal(summary.diagnostics[0].column, 8);
		assert.equal(summary.diagnostics[0].severity, 'error');

		assert.equal(
			summary.diagnostics[1].filePath,
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Dao.java'
		);
		assert.equal(summary.diagnostics[1].line, 29);
		assert.equal(summary.diagnostics[1].column, 4);
		assert.equal(summary.diagnostics[1].severity, 'warning');

		assert.equal(
			summary.diagnostics[2].filePath,
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Model.java'
		);
		assert.equal(summary.diagnostics[2].line, 9);
		assert.equal(summary.diagnostics[2].column, 2);

		assert.equal(
			summary.diagnostics[3].filePath,
			'D:\\work\\SampleApp\\CoreModule\\src\\com\\example\\Util.java'
		);
		assert.equal(summary.diagnostics[3].severity, 'warning');
	});
});
