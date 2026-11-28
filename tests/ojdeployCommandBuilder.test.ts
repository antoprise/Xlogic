import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildOjdeployCommand,
	extractWrittenArchivePaths,
	normalizeCliPath,
	parseWrittenArchivePath,
	resolveExpectedArchivePath,
	resolveOjdeployExecutable,
} from '../src/core/deploy/ojdeployCommandBuilder';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../src/core/models/jdeveloperModel';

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

function createSampleWorkspace(): {
	workspace: JDeveloperWorkspace;
	modelProject: JDeveloperProject;
	viewProject: JDeveloperProject;
	earProfile: JDeveloperDeploymentProfile;
	ejbProfile: JDeveloperDeploymentProfile;
	warProfile: JDeveloperDeploymentProfile;
} {
	const ejbProfile: JDeveloperDeploymentProfile = {
		name: 'PMSJar',
		scope: 'project',
		ownerProject: 'Model',
		profileType: 'ejb',
		profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
		archivePath: 'deploy/PMSJar.jar',
		enterpriseAppName: 'PMSJar',
	};

	const warProfile: JDeveloperDeploymentProfile = {
		name: 'PMSWar',
		scope: 'project',
		ownerProject: 'View',
		profileType: 'war',
		profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
		archivePath: 'deploy/PMSWar.war',
		enterpriseAppName: 'PMSWar',
	};

	const earProfile: JDeveloperDeploymentProfile = {
		name: 'PMS',
		scope: 'application',
		profileType: 'ear',
		profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
		archivePath: 'deploy/PMS.ear',
		enterpriseAppName: 'PMS',
		dependencies: [
			{ ownerProjectPath: 'Model/Model.jpr', profileName: 'PMSJar' },
			{ ownerProjectPath: 'View/View.jpr', profileName: 'PMSWar' },
		],
	};

	const modelProject: JDeveloperProject = {
		name: 'Model',
		filePath: 'D:/mywork/PMS_App/Model/Model.jpr',
		rootDir: 'D:/mywork/PMS_App/Model',
		technologyScope: ['Java', 'EJB'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		webContentPaths: [],
		outputPath: 'classes/',
		libraries: [],
		projectDependencies: [],
		deploymentProfiles: [ejbProfile],
		warnings: [],
	};

	const viewProject: JDeveloperProject = {
		name: 'View',
		filePath: 'D:/mywork/PMS_App/View/View.jpr',
		rootDir: 'D:/mywork/PMS_App/View',
		technologyScope: ['Java', 'JSP'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		webContentPaths: ['public_html/'],
		outputPath: 'classes/',
		libraries: [],
		projectDependencies: [{ projectPath: '../Model/Model.jpr' }],
		deploymentProfiles: [warProfile],
		warnings: [],
	};

	const workspace: JDeveloperWorkspace = {
		name: 'PMS',
		filePath: 'D:/mywork/PMS_App/PMS.jws',
		rootDir: 'D:/mywork/PMS_App',
		applicationSrcPaths: ['src/'],
		projects: [modelProject, viewProject],
		deploymentProfiles: [earProfile],
		warnings: [],
	};

	return { workspace, modelProject, viewProject, earProfile, ejbProfile, warProfile };
}

describe('ojdeployCommandBuilder', () => {
	it('resolves ojdeploy64.exe first on Windows x64, falls back to ojdeploy.exe, and uses backslashes', () => {
		const oracleHome = createTempDir('jdev-ojdeploy-');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const binDir = path.join(jdevHome, 'jdev', 'bin');
		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(binDir, { recursive: true });

		const ojdeploy32 = path.join(binDir, 'ojdeploy.exe');
		const ojdeploy64 = path.join(binDir, 'ojdeploy64.exe');
		fs.writeFileSync(ojdeploy32, '');
		fs.writeFileSync(ojdeploy64, '');

		// Supports Oracle_Home/jdeveloper input
		const res64 = resolveOjdeployExecutable(jdevHome, undefined, 'win32', 'x64');
		assert.equal(res64.valid, true);
		assert.ok(res64.executablePath?.endsWith('\\jdev\\bin\\ojdeploy64.exe'));
		assert.equal(res64.executablePath?.includes('/'), false);

		// Supports parent Oracle_Home input
		const resFromParent = resolveOjdeployExecutable(oracleHome, undefined, 'win32', 'x64');
		assert.equal(resFromParent.valid, true);
		assert.ok(resFromParent.executablePath?.endsWith('\\jdev\\bin\\ojdeploy64.exe'));

		// Falls back to ojdeploy.exe when ojdeploy64.exe is absent
		fs.rmSync(ojdeploy64);
		const resFallback = resolveOjdeployExecutable(jdevHome, undefined, 'win32', 'x64');
		assert.equal(resFallback.valid, true);
		assert.ok(resFallback.executablePath?.endsWith('\\jdev\\bin\\ojdeploy.exe'));
		assert.equal(resFallback.executablePath?.includes('/'), false);
	});

	it('builds Application EAR and Project EJB/WAR commands with Windows backslashes and project name (not .jpr path)', () => {
		const { workspace, modelProject, viewProject, earProfile, ejbProfile, warProfile } =
			createSampleWorkspace();
		const exeForwardSlash = 'C:/Oracle/Middleware/Oracle_Home/jdeveloper/jdev/bin/ojdeploy64.exe';
		const java8Home = 'C:\\Program Files\\Java\\jdk1.8.0_281';

		// 1. Application-level EAR (default deploy mode)
		const earSpec = buildOjdeployCommand({
			executablePath: exeForwardSlash,
			workspace,
			profile: earProfile,
			mode: 'deploy',
			javaHome: java8Home,
			baseEnv: { Path: 'C:\\Windows\\System32' },
			platform: 'win32',
		});

		assert.equal(
			earSpec.executablePath,
			'C:\\Oracle\\Middleware\\Oracle_Home\\jdeveloper\\jdev\\bin\\ojdeploy64.exe'
		);
		assert.equal(earSpec.executablePath.includes('/'), false);
		assert.deepEqual(earSpec.args, [
			'-profile',
			'PMS',
			'-workspace',
			'D:\\mywork\\PMS_App\\PMS.jws',
			'-forcerewrite',
		]);
		assert.equal(earSpec.args.includes('-project'), false);
		assert.equal(earSpec.cwd, 'D:\\mywork\\PMS_App');
		assert.equal(earSpec.expectedArchivePath, 'D:\\mywork\\PMS_App\\deploy\\PMS.ear');
		assert.equal(earSpec.env.JAVA_HOME, path.resolve(java8Home));
		assert.ok(earSpec.env.Path.startsWith(`${path.join(path.resolve(java8Home), 'bin')};`));

		// 2. Project-level EJB JAR (No Compile mode)
		const ejbSpec = buildOjdeployCommand({
			executablePath: exeForwardSlash,
			workspace,
			project: modelProject,
			profile: ejbProfile,
			mode: 'deployNoCompile',
			platform: 'win32',
		});

		assert.deepEqual(ejbSpec.args, [
			'-profile',
			'PMSJar',
			'-workspace',
			'D:\\mywork\\PMS_App\\PMS.jws',
			'-project',
			'Model',
			'-nocompile',
			'-forcerewrite',
		]);
		assert.equal(ejbSpec.expectedArchivePath, 'D:\\mywork\\PMS_App\\Model\\deploy\\PMSJar.jar');

		// 3. Project-level WAR (Clean & Deploy mode, resolving project name from ownerProject)
		const warSpec = buildOjdeployCommand({
			executablePath: exeForwardSlash,
			workspace,
			profile: warProfile,
			mode: 'cleanAndDeploy',
			platform: 'win32',
		});

		assert.deepEqual(warSpec.args, [
			'-profile',
			'PMSWar',
			'-workspace',
			'D:\\mywork\\PMS_App\\PMS.jws',
			'-project',
			'View',
			'-clean',
			'-forcerewrite',
		]);
		assert.equal(
			resolveExpectedArchivePath(workspace, warProfile, viewProject, 'win32'),
			'D:\\mywork\\PMS_App\\View\\deploy\\PMSWar.war'
		);
		assert.equal(warSpec.expectedArchivePath, 'D:\\mywork\\PMS_App\\View\\deploy\\PMSWar.war');
	});

	it('parses Wrote ... Module to lines into normalized Windows paths', () => {
		const sampleLines = [
			'[01:40:10 PM] ----  Deployment started.  ----',
			'[01:40:12 PM] Wrote EJB Module to file:/D:/mywork/PMS_20261116/Model/deploy/PMSJar.jar',
			'[01:40:15 PM] Wrote Web Application Module to file:///D:/my%20work/PMS_20261116/View/deploy/PMSWar.war',
			'[01:40:18 PM] Wrote Archive Module to D:\\mywork\\PMS_20261116\\Model\\deploy\\PMSJar.jar',
			'[01:40:20 PM] Wrote Enterprise Application Module to file:/D:/mywork/PMS_20261116/deploy/PMS.ear',
			'[01:40:20 PM] Elapsed time for deployment:  10 seconds',
		];

		assert.equal(
			parseWrittenArchivePath(sampleLines[1], 'win32'),
			'D:\\mywork\\PMS_20261116\\Model\\deploy\\PMSJar.jar'
		);
		assert.equal(
			parseWrittenArchivePath(sampleLines[2], 'win32'),
			'D:\\my work\\PMS_20261116\\View\\deploy\\PMSWar.war'
		);
		assert.equal(
			parseWrittenArchivePath(sampleLines[5], 'win32'),
			undefined
		);

		const allPaths = extractWrittenArchivePaths(sampleLines, 'win32');
		assert.deepEqual(allPaths, [
			'D:\\mywork\\PMS_20261116\\Model\\deploy\\PMSJar.jar',
			'D:\\my work\\PMS_20261116\\View\\deploy\\PMSWar.war',
			'D:\\mywork\\PMS_20261116\\deploy\\PMS.ear',
		]);

		assert.equal(
			normalizeCliPath('C:/Oracle/Middleware/../Middleware/Oracle_Home/jdeveloper', 'win32'),
			'C:\\Oracle\\Middleware\\Oracle_Home\\jdeveloper'
		);
	});
});
