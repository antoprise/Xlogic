import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateProjectAdapterPlan } from '../src/core/adapter/eclipseProjectGenerator';
import { resolveSmartSourceExclusions } from '../src/core/adapter/sourceImportResolver';
import { JDeveloperProject, JDeveloperWorkspace } from '../src/core/models/jdeveloperModel';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeJava(root: string, relPath: string, content: string): void {
	const full = path.join(root, relPath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, 'utf8');
}

after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('sourceImportResolver', () => {
	it('transitively un-excludes A -> B -> C with cycle safety while keeping dead files excluded', () => {
		const srcDir = createTempDir('jdev-smart-chain-');
		writeJava(srcDir, 'com/app/service/ActiveService.java', 'package com.app.service;\nimport com.app.data.ModelB;\npublic class ActiveService { ModelB b; }\n');
		writeJava(srcDir, 'com/app/data/ModelB.java', 'package com.app.data;\nimport com.app.data.HelperC;\npublic class ModelB { HelperC c; }\n');
		writeJava(srcDir, 'com/app/data/HelperC.java', 'package com.app.data;\nimport com.app.data.ModelB;\npublic class HelperC { ModelB b; }\n');
		writeJava(srcDir, 'com/app/data/DeadUnused.java', 'package com.app.data;\npublic class DeadUnused {}\n');

		const [res] = resolveSmartSourceExclusions([
			{
				rootDir: srcDir,
				explicitPatterns: [
					'com/app/data/ModelB.java',
					'com/app/data/HelperC.java',
					'com/app/data/DeadUnused.java',
				],
				nestedExcludes: [],
			},
		]);

		assert.deepEqual(res.patterns, ['com/app/data/DeadUnused.java']);
		assert.deepEqual(res.unexcludedFiles.sort(), ['com/app/data/HelperC.java', 'com/app/data/ModelB.java']);
	});

	it('resolves wildcard pkg.* imports and same-package class references', () => {
		const srcDir = createTempDir('jdev-smart-wild-');
		writeJava(
			srcDir,
			'com/app/Entry.java',
			'package com.app;\nimport com.app.ext.*;\npublic class Entry { SiblingRef s; WildTarget w; }\n'
		);
		writeJava(srcDir, 'com/app/SiblingRef.java', 'package com.app;\npublic class SiblingRef {}\n');
		writeJava(srcDir, 'com/app/ext/WildTarget.java', 'package com.app.ext;\npublic class WildTarget {}\n');
		writeJava(srcDir, 'com/app/ext/DeadInExt.java', 'package com.app.ext;\npublic class DeadInExt {}\n');

		const [res] = resolveSmartSourceExclusions([
			{
				rootDir: srcDir,
				explicitPatterns: [
					'com/app/SiblingRef.java',
					'com/app/ext/WildTarget.java',
					'com/app/ext/DeadInExt.java',
				],
				nestedExcludes: [],
			},
		]);

		assert.deepEqual(res.patterns, ['com/app/ext/DeadInExt.java']);
		assert.deepEqual(res.unexcludedFiles.sort(), ['com/app/SiblingRef.java', 'com/app/ext/WildTarget.java']);
	});

	it('splits directory exclusion when a file inside is imported and supports smart/strict/off modes', () => {
		const wsRoot = createTempDir('jdev-smart-modes-');
		const modelRoot = path.join(wsRoot, 'Model');
		const srcDir = path.join(modelRoot, 'src');
		fs.mkdirSync(path.join(srcDir, 'generated'), { recursive: true });
		writeJava(srcDir, 'com/app/Main.java', 'package com.app;\nimport com.app.legacy.Needed;\npublic class Main { Needed n; }\n');
		writeJava(srcDir, 'com/app/legacy/Needed.java', 'package com.app.legacy;\npublic class Needed {}\n');
		writeJava(srcDir, 'com/app/legacy/Broken.java', 'package com.app.legacy;\npublic class Broken {}\n');

		const project: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(modelRoot, 'Model.jpr'),
			rootDir: modelRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/', 'src/generated/'],
			sourcePatternFilters: ['-com/app/legacy', '+**'],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};
		const ws: JDeveloperWorkspace = {
			name: 'TestApp',
			filePath: path.join(wsRoot, 'TestApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [project],
			deploymentProfiles: [],
			warnings: [],
		};

		const smartPlan = generateProjectAdapterPlan(ws, project, undefined, { sourceExclusionMode: 'smart' });
		const smartCp = smartPlan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.equal(smartPlan.smartUnexcludedCount, 1);
		assert.ok(smartCp.includes('excluding="com/app/legacy/Broken.java|generated/"'));

		const strictPlan = generateProjectAdapterPlan(ws, project, undefined, { sourceExclusionMode: 'strict' });
		const strictCp = strictPlan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.equal(strictPlan.smartUnexcludedCount, undefined);
		assert.ok(strictCp.includes('excluding="com/app/legacy/|generated/"'));

		const offPlan = generateProjectAdapterPlan(ws, project, undefined, { sourceExclusionMode: 'off' });
		const offCp = offPlan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.equal(offPlan.smartUnexcludedCount, undefined);
		assert.ok(offCp.includes('excluding="generated/"'));
		assert.equal(offCp.includes('legacy'), false);
	});
});
