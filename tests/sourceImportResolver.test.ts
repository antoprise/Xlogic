import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { generateProjectAdapterPlan } from '../src/core/adapter/eclipseProjectGenerator';
import {
	collectImportedJavaPackages,
	resolveSmartSourceExclusions,
	stripJavaComments,
} from '../src/core/adapter/sourceImportResolver';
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

	it('does not treat //** comments or /* inside string literals as block comments and supports cross-module seeds', () => {
		const raw = [
			'package com.app.service;',
			'//** Spec Version 1.7',
			'String x = "/* keep me";',
			'/* block comment */',
			'import com.app.data.TargetDao;',
			'public class Caller { TargetDao d; }',
		].join('\n');
		const stripped = stripJavaComments(raw);
		assert.ok(stripped.includes('import com.app.data.TargetDao;'));
		assert.ok(stripped.includes('"/* keep me"'));
		assert.equal(stripped.includes('block comment'), false);

		const wsRoot = createTempDir('jdev-cross-mod-');
		const modelRoot = path.join(wsRoot, 'Model');
		const viewRoot = path.join(wsRoot, 'View');
		const modelSrc = path.join(modelRoot, 'src');
		const viewSrc = path.join(viewRoot, 'src');

		writeJava(
			modelSrc,
			'com/app/service/SeedWithSlashStar.java',
			'package com.app.service;\n//** Legacy header\nimport com.app.data.DirectDao;\npublic class SeedWithSlashStar { DirectDao dao; }\n'
		);
		writeJava(modelSrc, 'com/app/data/DirectDao.java', 'package com.app.data;\npublic class DirectDao {}\n');
		writeJava(
			modelSrc,
			'com/app/data/CrossTarget.java',
			'package com.app.data;\nimport com.app.data.CrossChain;\npublic class CrossTarget { CrossChain chain; }\n'
		);
		writeJava(modelSrc, 'com/app/data/CrossChain.java', 'package com.app.data;\npublic class CrossChain {}\n');
		writeJava(modelSrc, 'com/app/data/UnusedDead.java', 'package com.app.data;\npublic class UnusedDead {}\n');
		writeJava(
			viewSrc,
			'com/app/web/ViewBean.java',
			'package com.app.web;\nimport com.app.data.CrossTarget;\nimport com.sun.jersey.api.client.Client;\npublic class ViewBean { CrossTarget target; Client client; }\n'
		);

		const modelProj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(modelRoot, 'Model.jpr'),
			rootDir: modelRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [
				'-com/app/data/DirectDao.java',
				'-com/app/data/CrossTarget.java',
				'-com/app/data/CrossChain.java',
				'-com/app/data/UnusedDead.java',
				'+**',
			],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};
		const viewProj: JDeveloperProject = {
			name: 'View',
			filePath: path.join(viewRoot, 'View.jpr'),
			rootDir: viewRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['+**'],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [{ projectPath: '../Model/Model.jpr' }],
			deploymentProfiles: [],
			warnings: [],
		};
		const ws: JDeveloperWorkspace = {
			name: 'CrossApp',
			filePath: path.join(wsRoot, 'CrossApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [modelProj, viewProj],
			deploymentProfiles: [],
			warnings: [],
		};

		const plan = generateProjectAdapterPlan(ws, modelProj, undefined, { sourceExclusionMode: 'smart' });
		const cp = plan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.equal(plan.smartUnexcludedCount, 3);
		assert.ok(cp.includes('excluding="com/app/data/UnusedDead.java"'));

		const imported = collectImportedJavaPackages([{ rootDir: viewSrc, excludedPatterns: [] }]);
		assert.equal(imported.has('com/sun/jersey/api/client/'), true);
	});
});
