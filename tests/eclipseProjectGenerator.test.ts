import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildExclusionAttribute,
	DEFAULT_OUTPUT_DIR,
	detectUnmanagedConflicts,
	ensureGitInfoExclude,
	findInvalidPackageDirectories,
	generateProjectAdapterPlan,
	isManagedGeneratedContent,
	updateGitInfoExcludeContent,
} from '../src/core/adapter/eclipseProjectGenerator';
import { JDeveloperProject, JDeveloperWorkspace } from '../src/core/models/jdeveloperModel';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe('eclipseProjectGenerator', () => {
	it('builds exclusion attribute preserving spaces and adding trailing slashes to folders', () => {
		const root = createTempDir('jdev-excl-');
		fs.mkdirSync(path.join(root, 'src', 'com', 'example', 'Old Backup'), { recursive: true });
		fs.mkdirSync(path.join(root, 'src', 'com', 'example', 'service'), { recursive: true });
		fs.writeFileSync(path.join(root, 'src', 'com', 'example', 'service', 'Unused.java'), '');

		const res = buildExclusionAttribute(
			[
				'-com/example/service/Unused.java',
				'-com/example/Old Backup',
				'-com/example/MissingDir',
				'-com/example/Special&Dir',
				'+**',
			],
			root,
			'src/',
			true
		);

		assert.equal(res.count, 4);
		assert.equal(
			res.excluding,
			'com/example/service/Unused.java|com/example/Old Backup/|com/example/MissingDir/|com/example/Special&Dir/'
		);
	});

	it('generates .project, .classpath, and .settings with dependency and nested-source filtering', () => {
		const wsRoot = createTempDir('jdev-ws-');
		const coreRoot = path.join(wsRoot, 'CoreModule');
		const webRoot = path.join(wsRoot, 'WebModule');
		const libDir = path.join(wsRoot, 'ext-libs');

		fs.mkdirSync(path.join(coreRoot, 'src', 'com', 'example', 'util'), { recursive: true });
		fs.mkdirSync(path.join(coreRoot, 'src', 'com', 'example', 'Old Backup'), { recursive: true });
		fs.mkdirSync(path.join(webRoot, 'src'), { recursive: true });
		fs.mkdirSync(libDir, { recursive: true });

		const chartJar = path.join(libDir, 'chart.jar');
		fs.writeFileSync(chartJar, 'dummy');

		const coreProj: JDeveloperProject = {
			name: 'CoreModule',
			filePath: path.join(coreRoot, 'CoreModule.jpr'),
			rootDir: coreRoot,
			technologyScope: ['Java', 'EJB'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['-com/example/Old Backup', '-com/example/Unused.java', '+**'],
			webContentPaths: [],
			encoding: 'UTF-8',
			libraries: [
				{
					id: 'Additional Classpath',
					kind: 'internal',
					exported: true,
					classPaths: ['src/com/example/util/'],
				},
				{
					id: 'ChartLib',
					kind: 'internal',
					exported: true,
					classPaths: ['../ext-libs/chart.jar'],
				},
			],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const webProj: JDeveloperProject = {
			name: 'WebModule',
			filePath: path.join(webRoot, 'WebModule.jpr'),
			rootDir: webRoot,
			technologyScope: ['Java', 'JSP'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['+**'],
			webContentPaths: ['public_html/'],
			encoding: 'UTF-8',
			libraries: [
				{
					id: 'Additional Classpath',
					kind: 'internal',
					exported: true,
					classPaths: ['../CoreModule/src/com/example/util/'],
				},
				{
					id: 'ChartLib',
					kind: 'internal',
					exported: false,
					classPaths: ['../ext-libs/chart.jar'],
				},
				{
					id: 'ChartLibDup',
					kind: 'internal',
					exported: true,
					classPaths: ['../ext-libs/chart.jar'],
				},
			],
			projectDependencies: [{ projectPath: '../CoreModule/CoreModule.jpr' }],
			deploymentProfiles: [],
			warnings: [],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'SampleApp',
			filePath: path.join(wsRoot, 'SampleApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [coreProj, webProj],
			deploymentProfiles: [],
			warnings: [],
		};

		const corePlan = generateProjectAdapterPlan(workspace, coreProj);
		assert.equal(corePlan.files.length, 4);
		assert.equal(corePlan.excludedPatternCount, 2);
		assert.equal(corePlan.resolvedJarCount, 1);
		assert.equal(corePlan.skippedEntries.length, 1);
		assert.ok(corePlan.skippedEntries[0].includes('Additional Classpath'));

		const coreClasspath = corePlan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.ok(isManagedGeneratedContent(coreClasspath));
		assert.ok(coreClasspath.includes('excluding="com/example/Old Backup/|com/example/Unused.java"'));
		assert.ok(coreClasspath.includes('JavaSE-1.8'));
		assert.ok(coreClasspath.includes(`<classpathentry kind="output" path="${DEFAULT_OUTPUT_DIR}"/>`));

		const jdtPrefs =
			corePlan.files.find((f) => f.filePath.endsWith('org.eclipse.jdt.core.prefs'))?.content ?? '';
		assert.ok(jdtPrefs.includes('org.eclipse.jdt.core.compiler.compliance=1.8'));

		const webPlan = generateProjectAdapterPlan(workspace, webProj);
		assert.equal(webPlan.resolvedJarCount, 1);
		assert.equal(webPlan.skippedEntries.length, 1);

		const webClasspath = webPlan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.ok(webClasspath.includes('combineaccessrules="false" kind="src" path="/CoreModule"'));
		assert.ok(webClasspath.includes('exported="true" kind="lib"'));
		assert.ok(webClasspath.indexOf('JavaSE-1.8') < webClasspath.indexOf('kind="lib"'));
		if (process.platform === 'win32') {
			assert.equal(/kind="lib" path="[a-z]:\//.test(webClasspath), false);
		}
	});

	it('detects unmanaged files via marker comment and updates .git/info/exclude idempotently', () => {
		const wsRoot = createTempDir('jdev-git-');
		const coreRoot = path.join(wsRoot, 'CoreModule');
		const gitInfoDir = path.join(wsRoot, '.git', 'info');
		fs.mkdirSync(coreRoot, { recursive: true });
		fs.mkdirSync(gitInfoDir, { recursive: true });

		const managedFile = path.join(coreRoot, '.project');
		const unmanagedFile = path.join(coreRoot, '.classpath');
		fs.writeFileSync(managedFile, '<!-- Generated by vscode-jdeveloper (JDeveloper Tools). -->');
		fs.writeFileSync(unmanagedFile, '<classpath><!-- custom user file --></classpath>');

		const conflicts = detectUnmanagedConflicts([
			{ filePath: managedFile, content: 'x' },
			{ filePath: unmanagedFile, content: 'y' },
		]);
		assert.deepEqual(conflicts, [unmanagedFile]);

		const excludeFile = path.join(gitInfoDir, 'exclude');
		fs.writeFileSync(excludeFile, '# user comment\n*.bak\n');

		const projStub: JDeveloperProject = {
			name: 'CoreModule',
			filePath: path.join(coreRoot, 'CoreModule.jpr'),
			rootDir: coreRoot,
			technologyScope: [],
			sourcePaths: [],
			sourcePatternFilters: [],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const first = ensureGitInfoExclude(wsRoot, [projStub]);
		assert.equal(first.updated, true);

		const excludeText = fs.readFileSync(excludeFile, 'utf8');
		assert.ok(excludeText.includes('*.bak'));
		assert.ok(excludeText.includes('CoreModule/.project'));
		assert.ok(excludeText.includes('CoreModule/.classpath'));
		assert.ok(excludeText.includes('CoreModule/.settings/'));
		assert.ok(excludeText.includes('CoreModule/.jdev-vscode/'));

		const second = ensureGitInfoExclude(wsRoot, [projStub]);
		assert.equal(second.updated, false);

		const replaced = updateGitInfoExcludeContent(excludeText, ['WebModule']);
		assert.ok(!replaced.includes('CoreModule/.project'));
		assert.ok(replaced.includes('WebModule/.project'));
		assert.ok(replaced.includes('*.bak'));
	});

	it('detects non-excluded dot-named directories containing .java files as invalid package dirs', () => {
		const wsRoot = createTempDir('jdev-dotpkg-');
		const projRoot = path.join(wsRoot, 'WebService');

		// 1. Invalid dot-named folder with .java source
		const invalidDir = path.join(projRoot, 'src', 'customs.cfsapi.resource');
		fs.mkdirSync(invalidDir, { recursive: true });
		fs.writeFileSync(path.join(invalidDir, 'CFSService.java'), 'package customs.cfsapi.resource;\nclass CFSService {}\n');

		// 2. Resource-only dot-named folder (no .java) -> should NOT be reported
		const resourceDotDir = path.join(projRoot, 'src', 'config.resources');
		fs.mkdirSync(resourceDotDir, { recursive: true });
		fs.writeFileSync(path.join(resourceDotDir, 'app.properties'), 'key=value\n');

		// 3. Hidden / Java EE metadata folders -> should NOT be reported
		const hiddenDir = path.join(projRoot, 'src', '.svn');
		fs.mkdirSync(hiddenDir, { recursive: true });
		fs.writeFileSync(path.join(hiddenDir, 'Cached.java'), 'class Cached {}\n');

		const metaInfDir = path.join(projRoot, 'src', 'META-INF');
		fs.mkdirSync(metaInfDir, { recursive: true });
		fs.writeFileSync(path.join(metaInfDir, 'Foo.java'), 'class Foo {}\n');

		// 4. Excluded dot-named folder with .java -> should NOT be reported
		const excludedDotDir = path.join(projRoot, 'src', 'legacy.backup');
		fs.mkdirSync(excludedDotDir, { recursive: true });
		fs.writeFileSync(path.join(excludedDotDir, 'Old.java'), 'class Old {}\n');

		const directResult = findInvalidPackageDirectories(projRoot, 'src/', ['legacy.backup/']);
		assert.deepEqual(directResult, ['src/customs.cfsapi.resource']);

		const proj: JDeveloperProject = {
			name: 'WebService',
			filePath: path.join(projRoot, 'WebService.jpr'),
			rootDir: projRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['-legacy.backup', '+**'],
			webContentPaths: [],
			encoding: 'UTF-8',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'DotPkgApp',
			filePath: path.join(wsRoot, 'DotPkgApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [proj],
			deploymentProfiles: [],
			warnings: [],
		};

		const plan = generateProjectAdapterPlan(workspace, proj);
		assert.deepEqual(plan.invalidPackageDirs, ['src/customs.cfsapi.resource']);
	});

	it('handles multiple/nested source roots, backslash normalization, dot-folder precision, allowlist filters, and src/ fallback', () => {
		const wsRoot = createTempDir('jdev-generic-cp-');
		const modelRoot = path.join(wsRoot, 'Model');
		fs.mkdirSync(path.join(modelRoot, 'src', 'com', 'example', 'v1.0'), { recursive: true });
		fs.mkdirSync(path.join(modelRoot, 'src', 'com', 'example', 'v1'), { recursive: true });
		fs.mkdirSync(path.join(modelRoot, 'src', 'generated', 'com', 'example'), { recursive: true });
		fs.mkdirSync(path.join(modelRoot, 'extra-src', 'com', 'example'), { recursive: true });
		fs.writeFileSync(path.join(modelRoot, 'src', 'com', 'example', 'v1.0', 'Old.java'), '');
		fs.writeFileSync(path.join(modelRoot, 'src', 'com', 'example', 'v1', 'Valid.java'), '');
		fs.writeFileSync(path.join(modelRoot, 'src', 'com', 'example', 'Valid.java'), '');

		const modelProj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(modelRoot, 'Model.jpr'),
			rootDir: modelRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/', 'src\\generated\\', './extra-src/', 'src'],
			sourcePatternFilters: ['-com/example/v1.0', '+**'],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const ws: JDeveloperWorkspace = {
			name: 'GenericApp',
			filePath: path.join(wsRoot, 'GenericApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [modelProj],
			deploymentProfiles: [],
			warnings: [],
		};

		const plan = generateProjectAdapterPlan(ws, modelProj);
		const classpath = plan.files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';

		assert.ok(classpath.includes('<classpathentry kind="src" path="src" excluding="com/example/v1.0/|generated/"/>'));
		assert.ok(classpath.includes('<classpathentry kind="src" path="src/generated"'));
		assert.ok(classpath.includes('<classpathentry kind="src" path="extra-src"'));
		assert.equal(classpath.includes('path="src/generated" excluding="generated/"'), false);
		assert.equal(classpath.match(/kind="src" path="src"/g)?.length, 1);
		assert.equal(classpath.includes('v1/'), false);
		assert.deepEqual(plan.invalidPackageDirs, []);

		const allowlistExcl = buildExclusionAttribute(['+com/example/**', '-**'], modelRoot, 'src/', true);
		assert.equal(allowlistExcl.excluding, undefined);
		assert.equal(allowlistExcl.including, 'com/example/**');

		const fallbackProj: JDeveloperProject = { ...modelProj, sourcePaths: [], sourcePatternFilters: [] };
		const fallbackCp =
			generateProjectAdapterPlan(ws, fallbackProj).files.find((f) => f.filePath.endsWith('.classpath'))?.content ?? '';
		assert.ok(fallbackCp.includes('<classpathentry kind="src" path="src"/>'));
	});
});
