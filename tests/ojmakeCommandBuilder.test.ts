import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildOjmakeCommand,
	buildOjmakeEnv,
	executeSafeClean,
	planSafeCleanTargets,
	resolveOjmakeExecutable,
} from '../src/core/build/ojmakeCommandBuilder';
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

describe('ojmakeCommandBuilder', () => {
	it('resolves ojmake64.exe first on Windows x64 and falls back to ojmake.exe', () => {
		const root = createTempDir('jdev-ojmake-bin-');
		const oracleHome = path.join(root, 'Oracle_Home');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const binDir = path.join(jdevHome, 'jdev', 'bin');
		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(binDir, { recursive: true });

		const ojmake32 = path.join(binDir, 'ojmake.exe');
		fs.writeFileSync(ojmake32, '');

		const fallbackRes = resolveOjmakeExecutable(jdevHome, undefined, 'win32', 'x64');
		assert.equal(fallbackRes.valid, true);
		assert.equal(fallbackRes.executablePath, ojmake32);

		const ojmake64 = path.join(binDir, 'ojmake64.exe');
		fs.writeFileSync(ojmake64, '');

		const prefer64FromOracleHome = resolveOjmakeExecutable(oracleHome, undefined, 'win32', 'x64');
		assert.equal(prefer64FromOracleHome.valid, true);
		assert.equal(prefer64FromOracleHome.executablePath, ojmake64);
	});

	it('builds Make/Rebuild args and prepends JAVA_HOME with spaces cleanly', () => {
		const wsRoot = path.join(os.tmpdir(), 'SampleApp');
		const coreProj: JDeveloperProject = {
			name: 'CoreModule',
			filePath: path.join(wsRoot, 'CoreModule', 'CoreModule.jpr'),
			rootDir: path.join(wsRoot, 'CoreModule'),
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: [],
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};
		const workspace: JDeveloperWorkspace = {
			name: 'SampleApp',
			filePath: path.join(wsRoot, 'SampleApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [coreProj],
			deploymentProfiles: [],
			warnings: [],
		};

		const javaHomeWithSpaces = 'C:\\Program Files\\Java\\jdk1.8.0_281';
		const env = buildOjmakeEnv(javaHomeWithSpaces, { Path: 'C:\\Windows\\System32' }, 'win32');
		assert.equal(env.JAVA_HOME, path.resolve(javaHomeWithSpaces));
		assert.ok(env.Path.startsWith(`${path.join(path.resolve(javaHomeWithSpaces), 'bin')};`));

		const makeApp = buildOjmakeCommand({
			executablePath: 'C:\\Oracle\\jdev\\bin\\ojmake64.exe',
			workspace,
			action: 'make',
			javaHome: javaHomeWithSpaces,
		});
		assert.deepEqual(makeApp.args, [workspace.filePath]);

		const rebuildProj = buildOjmakeCommand({
			executablePath: 'C:\\Oracle\\jdev\\bin\\ojmake64.exe',
			workspace,
			project: coreProj,
			action: 'rebuild',
			noDependencies: true,
		});
		assert.deepEqual(rebuildProj.args, [
			'-cleanall',
			'-rebuild',
			'-nodependencies',
			workspace.filePath,
			coreProj.filePath,
		]);
	});

	it('enforces Safe Clean path-containment guard and deletes only approved output dirs', async () => {
		const wsRoot = createTempDir('jdev-clean-');
		const safeProjRoot = path.join(wsRoot, 'CoreModule');
		const unsafeProjRoot = path.join(wsRoot, 'UnsafeModule');

		const safeClasses = path.join(safeProjRoot, 'classes');
		const safeEclipseBin = path.join(safeProjRoot, '.jdev-vscode', 'bin');
		const safeSrc = path.join(safeProjRoot, 'src');
		fs.mkdirSync(safeClasses, { recursive: true });
		fs.mkdirSync(safeEclipseBin, { recursive: true });
		fs.mkdirSync(safeSrc, { recursive: true });
		fs.writeFileSync(path.join(safeClasses, 'Sample.class'), 'bytecode');
		fs.writeFileSync(path.join(safeSrc, 'Sample.java'), 'class Sample {}');

		fs.mkdirSync(path.join(unsafeProjRoot, 'src'), { recursive: true });
		fs.mkdirSync(path.join(unsafeProjRoot, 'public_html'), { recursive: true });

		const safeProj: JDeveloperProject = {
			name: 'CoreModule',
			filePath: path.join(safeProjRoot, 'CoreModule.jpr'),
			rootDir: safeProjRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: [],
			outputPath: 'classes/',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const escapedProj: JDeveloperProject = {
			name: 'Escaped',
			filePath: path.join(unsafeProjRoot, 'Escaped.jpr'),
			rootDir: unsafeProjRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: ['public_html/'],
			outputPath: '../CoreModule/src',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const rootProj: JDeveloperProject = {
			name: 'RootTarget',
			filePath: path.join(unsafeProjRoot, 'RootTarget.jpr'),
			rootDir: unsafeProjRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: ['public_html/'],
			outputPath: '.',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const srcTargetProj: JDeveloperProject = {
			name: 'SrcTarget',
			filePath: path.join(unsafeProjRoot, 'SrcTarget.jpr'),
			rootDir: unsafeProjRoot,
			technologyScope: ['Java'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: ['public_html/'],
			outputPath: 'src/nested',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'SampleApp',
			filePath: path.join(wsRoot, 'SampleApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [safeProj, escapedProj, rootProj, srcTargetProj],
			deploymentProfiles: [],
			warnings: [],
		};

		const safePlan = planSafeCleanTargets(workspace, safeProj);
		assert.equal(safePlan.rejectedTargets.length, 0);
		assert.deepEqual(
			safePlan.targets.map((t) => t.relativePath),
			['classes', '.jdev-vscode/bin']
		);

		const execRes = await executeSafeClean(safePlan);
		assert.equal(execRes.cleanedDirs.length, 2);
		assert.equal(fs.existsSync(safeClasses), false);
		assert.equal(fs.existsSync(safeEclipseBin), false);
		assert.equal(fs.existsSync(path.join(safeSrc, 'Sample.java')), true);

		for (const badProj of [escapedProj, rootProj, srcTargetProj]) {
			const badPlan = planSafeCleanTargets(workspace, badProj);
			assert.equal(badPlan.rejectedTargets.length, 1);
			assert.deepEqual(
				badPlan.targets.map((t) => t.relativePath),
				['.jdev-vscode/bin']
			);
		}
	});
});
