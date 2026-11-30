import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../src/core/models/jdeveloperModel';
import {
	buildTargetWebUrl,
	isSupportedWebFile,
	normalizeContextRoot,
	readWebLogicXmlContextRoot,
	resolveWebRunTarget,
} from '../src/core/weblogic/webRunTargetResolver';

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

function buildPmsLikeWorkspace(rootDir: string): JDeveloperWorkspace {
	const modelDir = path.join(rootDir, 'Model');
	const viewDir = path.join(rootDir, 'View');

	const pmsJar: JDeveloperDeploymentProfile = {
		name: 'PMSJar',
		scope: 'project',
		ownerProject: 'Model',
		profileType: 'ejb',
		profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
		archivePath: 'deploy/PMSJar.jar',
		enterpriseAppName: 'PMSJar',
	};

	const pmsWarTest: JDeveloperDeploymentProfile = {
		name: 'PMSWar_TEST',
		scope: 'project',
		ownerProject: 'View',
		profileType: 'war',
		profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
		archivePath: 'deploy/PMSWar_TEST.war',
		enterpriseAppName: 'PMSWar_TEST',
		contextRoot: 'PMS_TEST',
	};

	const pmsWar: JDeveloperDeploymentProfile = {
		name: 'PMSWar',
		scope: 'project',
		ownerProject: 'View',
		profileType: 'war',
		profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
		archivePath: 'deploy/PMSWar.war',
		enterpriseAppName: 'PMSWar',
	};

	const modelProj: JDeveloperProject = {
		name: 'Model',
		filePath: path.join(modelDir, 'Model.jpr'),
		rootDir: modelDir,
		technologyScope: ['Java', 'EJB'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		webContentPaths: ['public_html/'],
		webContextRoot: 'PMS-Model-context-root',
		libraries: [],
		projectDependencies: [],
		deploymentProfiles: [pmsJar],
		warnings: [],
	};

	const viewProj: JDeveloperProject = {
		name: 'View',
		filePath: path.join(viewDir, 'View.jpr'),
		rootDir: viewDir,
		technologyScope: ['Java', 'JSP'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		webContentPaths: ['public_html/'],
		webContextRoot: 'PMS',
		libraries: [],
		projectDependencies: [{ projectPath: '../Model/Model.jpr' }],
		deploymentProfiles: [pmsWarTest, pmsWar],
		warnings: [],
	};

	return {
		name: 'PMS',
		filePath: path.join(rootDir, 'PMS.jws'),
		rootDir,
		applicationSrcPaths: ['src/'],
		projects: [modelProj, viewProj],
		deploymentProfiles: [
			{
				name: 'PMS_TEST',
				scope: 'application',
				profileType: 'ear',
				profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
				archivePath: 'deploy/PMS_TEST.ear',
				enterpriseAppName: 'PMS_TEST',
				dependencies: [
					{ ownerProjectPath: 'Model/Model.jpr', profileName: 'PMSJar' },
					{ ownerProjectPath: 'View/View.jpr', profileName: 'PMSWar_TEST' },
				],
			},
			{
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
			},
		],
		warnings: [],
	};
}

function buildCfsLikeWorkspace(rootDir: string): JDeveloperWorkspace {
	const viewDir = path.join(rootDir, 'View');
	const wsDir = path.join(rootDir, 'WebService');

	const viewProj: JDeveloperProject = {
		name: 'View',
		filePath: path.join(viewDir, 'View.jpr'),
		rootDir: viewDir,
		technologyScope: ['Java', 'JSP'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		// Real CFS View.jpr omits webContentSet -> implicit public_html fallback
		webContentPaths: [],
		webContextRoot: 'CFS',
		libraries: [],
		projectDependencies: [],
		deploymentProfiles: [
			{
				name: 'CFSWar_TEST',
				scope: 'project',
				ownerProject: 'View',
				profileType: 'war',
				profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
				archivePath: 'deploy/CFSWar_TEST.war',
				contextRoot: 'CFS_TEST',
			},
			{
				name: 'CFSWar',
				scope: 'project',
				ownerProject: 'View',
				profileType: 'war',
				profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
				archivePath: 'deploy/CFSWar.war',
			},
		],
		warnings: [],
	};

	const wsProj: JDeveloperProject = {
		name: 'WebService',
		filePath: path.join(wsDir, 'WebService.jpr'),
		rootDir: wsDir,
		technologyScope: ['Java', 'RESTWebServices'],
		sourcePaths: ['src/'],
		sourcePatternFilters: ['+**'],
		webContentPaths: [],
		webContextRoot: 'CFSAPI',
		libraries: [],
		projectDependencies: [],
		deploymentProfiles: [
			{
				name: 'CFSAPIWar',
				scope: 'project',
				ownerProject: 'WebService',
				profileType: 'war',
				profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
				archivePath: 'deploy/CFSAPIWar.war',
			},
			{
				name: 'CFSAPIWar_TEST',
				scope: 'project',
				ownerProject: 'WebService',
				profileType: 'war',
				profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
				archivePath: 'deploy/CFSAPIWar_TEST.war',
				contextRoot: 'CFSAPI_TEST',
			},
		],
		warnings: [],
	};

	return {
		name: 'CFS',
		filePath: path.join(rootDir, 'CFS.jws'),
		rootDir,
		applicationSrcPaths: ['src/'],
		projects: [viewProj, wsProj],
		deploymentProfiles: [
			{
				name: 'CFS_TEST',
				scope: 'application',
				profileType: 'ear',
				profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
				archivePath: 'deploy/CFS_TEST.ear',
				enterpriseAppName: 'CFS_TEST',
				dependencies: [
					{ ownerProjectPath: 'View/View.jpr', profileName: 'CFSWar_TEST' },
					{ ownerProjectPath: 'WebService/WebService.jpr', profileName: 'CFSAPIWar_TEST' },
				],
			},
			{
				name: 'CFS',
				scope: 'application',
				profileType: 'ear',
				profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
				archivePath: 'deploy/CFS.ear',
				enterpriseAppName: 'CFS',
				dependencies: [
					{ ownerProjectPath: 'View/View.jpr', profileName: 'CFSWar' },
					{ ownerProjectPath: 'WebService/WebService.jpr', profileName: 'CFSAPIWar' },
				],
			},
		],
		warnings: [],
	};
}

describe('webRunTargetResolver', () => {
	it('resolves PMS root and nested JSP paths with EAR-first candidate ordering and exact context roots', () => {
		const root = createTempDir('jdev-webrun-pms-');
		const pms = buildPmsLikeWorkspace(root);

		const rootJsp = path.join(root, 'View', 'public_html', 'index.jsp');
		const resRoot = resolveWebRunTarget(rootJsp, [pms], { checkFileSystem: false });
		assert.ok(resRoot);
		assert.equal(resRoot.workspace.name, 'PMS');
		assert.equal(resRoot.project.name, 'View');
		assert.equal(resRoot.relativeWebPath, 'index.jsp');

		// Primary EAR (PMS) first, then PMS_TEST EAR, then WAR profiles
		assert.deepEqual(
			resRoot.candidates.map((c) => `${c.profile.name}:${c.profile.profileType}:/${c.contextRoot}`),
			[
				'PMS:ear:/PMS',
				'PMS_TEST:ear:/PMS_TEST',
				'PMSWar_TEST:war:/PMS_TEST',
				'PMSWar:war:/PMS',
			]
		);

		const nestedJsp = path.join(root, 'View', 'public_html', 'pages', 'daily report.jsp');
		const resNested = resolveWebRunTarget(nestedJsp, [pms], { checkFileSystem: false });
		assert.ok(resNested);
		assert.equal(resNested.relativeWebPath, 'pages/daily report.jsp');
		assert.equal(
			buildTargetWebUrl('127.0.0.1', 7101, resNested.candidates[0].contextRoot, resNested.relativeWebPath),
			'http://127.0.0.1:7101/PMS/pages/daily%20report.jsp'
		);
		assert.equal(
			buildTargetWebUrl('127.0.0.1', 7101, resNested.candidates[1].contextRoot, resNested.relativeWebPath),
			'http://127.0.0.1:7101/PMS_TEST/pages/daily%20report.jsp'
		);
	});

	it('handles CFS implicit public_html web root when webContentPaths is empty and distinguishes View vs WebService', () => {
		const root = createTempDir('jdev-webrun-cfs-');
		const cfs = buildCfsLikeWorkspace(root);

		const viewJsp = path.join(root, 'View', 'public_html', 'index.jsp');
		const resView = resolveWebRunTarget(viewJsp, [cfs], { checkFileSystem: false });
		assert.ok(resView);
		assert.equal(resView.project.name, 'View');
		assert.equal(resView.relativeWebPath, 'index.jsp');
		assert.deepEqual(
			resView.candidates.map((c) => `${c.profile.name}:/${c.contextRoot}`),
			['CFS:/CFS', 'CFS_TEST:/CFS_TEST', 'CFSWar_TEST:/CFS_TEST', 'CFSWar:/CFS']
		);

		const wsHtml = path.join(root, 'WebService', 'public_html', 'docs', 'status.html');
		const resWs = resolveWebRunTarget(wsHtml, [cfs], { checkFileSystem: false });
		assert.ok(resWs);
		assert.equal(resWs.project.name, 'WebService');
		assert.equal(resWs.relativeWebPath, 'docs/status.html');
		assert.deepEqual(
			resWs.candidates.map((c) => `${c.profile.name}:/${c.contextRoot}`),
			['CFS:/CFSAPI', 'CFS_TEST:/CFSAPI_TEST', 'CFSAPIWar:/CFSAPI', 'CFSAPIWar_TEST:/CFSAPI_TEST']
		);
	});

	it('reads context-root from weblogic.xml when project.webContextRoot and profile.contextRoot are absent', () => {
		const root = createTempDir('jdev-webrun-wlsxml-');
		const webInf = path.join(root, 'View', 'public_html', 'WEB-INF');
		fs.mkdirSync(webInf, { recursive: true });
		fs.writeFileSync(
			path.join(webInf, 'weblogic.xml'),
			'<weblogic-web-app><context-root>/CustomAppRoot/</context-root></weblogic-web-app>',
			'utf8'
		);

		assert.equal(
			readWebLogicXmlContextRoot(path.join(root, 'View', 'public_html')),
			'CustomAppRoot'
		);

		const ws = buildPmsLikeWorkspace(root);
		delete ws.projects[1].webContextRoot;
		const res = resolveWebRunTarget(path.join(root, 'View', 'public_html', 'login.jsp'), [ws]);
		assert.ok(res);
		assert.equal(res.candidates[0].profile.name, 'PMS');
		assert.equal(res.candidates[0].contextRoot, 'CustomAppRoot');
	});

	it('returns undefined for files outside public_html and validates web extensions and URL normalization', () => {
		const root = createTempDir('jdev-webrun-outside-');
		const pms = buildPmsLikeWorkspace(root);

		assert.equal(
			resolveWebRunTarget(path.join(root, 'Model', 'src', 'customs', 'App.java'), [pms], {
				checkFileSystem: false,
			}),
			undefined
		);
		assert.equal(
			resolveWebRunTarget(path.join(root, 'View', 'View.jpr'), [pms], {
				checkFileSystem: false,
			}),
			undefined
		);

		assert.equal(isSupportedWebFile('index.jsp'), true);
		assert.equal(isSupportedWebFile('PAGE.JSPX'), true);
		assert.equal(isSupportedWebFile('home.html'), true);
		assert.equal(isSupportedWebFile('view.xhtml'), true);
		assert.equal(isSupportedWebFile('Service.java'), false);

		assert.equal(normalizeContextRoot(' /PMS/ '), 'PMS');
		assert.equal(
			buildTargetWebUrl('127.0.0.1', 7101, '/PMS/', '\\sub\\index.jsp'),
			'http://127.0.0.1:7101/PMS/sub/index.jsp'
		);
		assert.equal(
			buildTargetWebUrl('127.0.0.1', 7101, '', 'index.jsp'),
			'http://127.0.0.1:7101/index.jsp'
		);
	});
});
