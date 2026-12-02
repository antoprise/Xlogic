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
import { parseJprContent } from '../src/core/parsers/jprParser';
import { normalizeJdevUrlPath } from '../src/core/xml/jdevXmlHelper';
import {
	isIgnoredClassOutputEntry,
	isJdtOutputFreshForWorkspace,
	projectRequiresOjmakeClasses,
	resolvePreferredClassOutputDir,
	syncClassOutputDirectory,
	syncSingleClassFamily,
} from '../src/core/weblogic/classSyncHelper';
import {
	assembleDirectExplodedDeployment,
	assembleDirectExplodedDeploymentAsync,
	checkDirectAssemblyEligibility,
} from '../src/core/weblogic/directExplodedAssembler';
import {
	generateApplicationXml,
	patchWebLogicApplicationXmlForFastSwap,
	patchWebLogicXmlForDevReload,
} from '../src/core/weblogic/weblogicAppXmlPatcher';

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

describe('weblogicAppXmlPatcher', () => {
	it('generates Java EE 5 application.xml with EJB and WAR context roots', () => {
		const xml = generateApplicationXml({
			ejbModules: ['MyEjb.jar'],
			webModules: [
				{ webUri: 'MyWeb.war', contextRoot: '/MyApp/' },
				{ webUri: 'MyApi.war', contextRoot: 'MyApi' },
			],
		});
		assert.ok(xml.includes('<ejb>MyEjb.jar</ejb>'));
		assert.ok(xml.includes('<web-uri>MyWeb.war</web-uri>'));
		assert.ok(xml.includes('<context-root>MyApp</context-root>'));
		assert.ok(xml.includes('<context-root>MyApi</context-root>'));
	});

	it('patches weblogic-application.xml <fast-swap> strictly respecting WebLogic 12.2.1.4 XSD sequence', () => {
		const disabledBlank = patchWebLogicApplicationXmlForFastSwap(undefined, false);
		assert.equal(disabledBlank.includes('<fast-swap>'), false);

		const enabledBlank = patchWebLogicApplicationXmlForFastSwap('<weblogic-application/>', true, 3);
		assert.ok(enabledBlank.includes('<fast-swap>'));
		assert.ok(enabledBlank.includes('<enabled>true</enabled>'));
		assert.ok(enabledBlank.includes('<refresh-interval>3</refresh-interval>'));

		// Must insert <fast-swap> AFTER <session-descriptor> / <library-context-root-override> and BEFORE <class-loading>
		const complexXml = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<weblogic-application xmlns="http://xmlns.oracle.com/weblogic/weblogic-application">',
			'    <session-descriptor><timeout-secs>600</timeout-secs></session-descriptor>',
			'    <class-loading><shareable>true</shareable></class-loading>',
			'</weblogic-application>',
		].join('\n');
		const patched = patchWebLogicApplicationXmlForFastSwap(complexXml, true);
		const idxSession = patched.indexOf('<session-descriptor>');
		const idxFastSwap = patched.indexOf('<fast-swap>');
		const idxClassLoading = patched.indexOf('<class-loading>');
		assert.ok(idxSession < idxFastSwap);
		assert.ok(idxFastSwap < idxClassLoading);

		const stripped = patchWebLogicApplicationXmlForFastSwap(patched, false);
		assert.equal(stripped.includes('<fast-swap>'), false);
		assert.ok(stripped.includes('<session-descriptor>'));
		assert.ok(stripped.includes('<class-loading>'));
	});

	it('patches weblogic.xml dev reload settings while preserving existing structure', () => {
		const out = patchWebLogicXmlForDevReload('<weblogic-web-app/>', 'Portal');
		assert.ok(out.includes('<page-check-seconds>1</page-check-seconds>'));
		assert.ok(out.includes('<resource-reload-check-secs>1</resource-reload-check-secs>'));
	});
});

describe('classSyncHelper', () => {
	it('prefers .jdev-vscode/bin over classes/ and falls back to classes/ when JDT output is missing', () => {
		const root = createTempDir('jdev-clssrc-');
		const projDir = path.join(root, 'Model');
		const ojDir = path.join(projDir, 'classes', 'pkg');
		const jdtDir = path.join(projDir, '.jdev-vscode', 'bin', 'pkg');
		fs.mkdirSync(ojDir, { recursive: true });
		fs.writeFileSync(path.join(ojDir, 'Foo.class'), 'oj');

		const proj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(projDir, 'Model.jpr'),
			rootDir: projDir,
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

		assert.equal(resolvePreferredClassOutputDir(proj, true)?.sourceKind, 'ojmake');

		fs.mkdirSync(jdtDir, { recursive: true });
		fs.writeFileSync(path.join(jdtDir, 'Foo.class'), 'jdt');
		assert.equal(resolvePreferredClassOutputDir(proj, true)?.sourceKind, 'jdt');
		assert.equal(resolvePreferredClassOutputDir(proj, false)?.sourceKind, 'ojmake');
	});

	it('filters build noise, syncs inner class families ($), and prunes stale .class files safely', () => {
		assert.equal(isIgnoredClassOutputEntry('.data/Model.cdi', false), true);
		assert.equal(isIgnoredClassOutputEntry('pkg/Test.rvi', false), true);
		assert.equal(isIgnoredClassOutputEntry('META-INF/application.xml', true), true);
		assert.equal(isIgnoredClassOutputEntry('META-INF/application.xml', false), false);
		assert.equal(isIgnoredClassOutputEntry('META-INF/weblogic-ejb-jar.xml', true), false);

		const root = createTempDir('jdev-clssync-');
		const srcBin = path.join(root, 'bin');
		const destDir = path.join(root, 'exploded_ejb');
		fs.mkdirSync(path.join(srcBin, 'pkg'), { recursive: true });
		fs.mkdirSync(path.join(srcBin, 'META-INF'), { recursive: true });
		fs.mkdirSync(path.join(srcBin, '.data'), { recursive: true });
		fs.mkdirSync(path.join(destDir, 'pkg'), { recursive: true });
		fs.mkdirSync(path.join(destDir, 'META-INF'), { recursive: true });

		fs.writeFileSync(path.join(srcBin, 'pkg', 'OrderSvc.class'), 'v2');
		fs.writeFileSync(path.join(srcBin, 'pkg', 'OrderSvc$1.class'), 'inner1');
		fs.writeFileSync(path.join(srcBin, 'META-INF', 'application.xml'), '<bad-app/>');
		fs.writeFileSync(path.join(srcBin, 'META-INF', 'weblogic-ejb-jar.xml'), '<weblogic-ejb-jar/>');
		fs.writeFileSync(path.join(srcBin, '.data', 'Model.cdi'), 'noise');
		// Stale inner class in dest + non-class MANIFEST.MF that must NEVER be pruned
		fs.writeFileSync(path.join(destDir, 'pkg', 'OrderSvc$Old.class'), 'stale');
		fs.writeFileSync(path.join(destDir, 'META-INF', 'MANIFEST.MF'), 'Manifest-Version: 1.0\r\n');

		const famRes = syncSingleClassFamily(srcBin, destDir, 'pkg/OrderSvc$1.class', true);
		assert.equal(famRes.copiedFiles.length, 2);
		assert.deepEqual(famRes.removedFiles, ['pkg/OrderSvc$Old.class']);
		assert.equal(fs.existsSync(path.join(destDir, 'pkg', 'OrderSvc.class')), true);
		assert.equal(fs.existsSync(path.join(destDir, 'pkg', 'OrderSvc$Old.class')), false);

		fs.writeFileSync(path.join(destDir, 'pkg', 'DeletedBean.class'), 'gone');
		const dirRes = syncClassOutputDirectory(srcBin, destDir, {
			isEjbModule: true,
			pruneStale: true,
		});
		assert.equal(dirRes.removedFiles.includes('pkg/DeletedBean.class'), true);
		assert.equal(fs.existsSync(path.join(destDir, 'META-INF', 'application.xml')), false);
		assert.equal(fs.existsSync(path.join(destDir, 'META-INF', 'weblogic-ejb-jar.xml')), true);
		assert.equal(fs.existsSync(path.join(destDir, 'META-INF', 'MANIFEST.MF')), true);
		assert.equal(fs.existsSync(path.join(destDir, '.data', 'Model.cdi')), false);
	});

	it('detects whether .jdev-vscode/bin classes are fresher than .java sources', () => {
		const root = createTempDir('jdev-fresh-');
		const projDir = path.join(root, 'View');
		const javaFile = path.join(projDir, 'src', 'app', 'PageBean.java');
		const clsFile = path.join(projDir, '.jdev-vscode', 'bin', 'app', 'PageBean.class');
		fs.mkdirSync(path.dirname(javaFile), { recursive: true });
		fs.mkdirSync(path.dirname(clsFile), { recursive: true });

		fs.writeFileSync(javaFile, 'class PageBean {}');
		fs.writeFileSync(clsFile, 'bytecode');
		const past = new Date(Date.now() - 10_000);
		const now = new Date();
		fs.utimesSync(javaFile, past, past);
		fs.utimesSync(clsFile, now, now);

		const ws: JDeveloperWorkspace = {
			name: 'MyApp',
			filePath: path.join(root, 'MyApp.jws'),
			rootDir: root,
			applicationSrcPaths: [],
			projects: [
				{
					name: 'View',
					filePath: path.join(projDir, 'View.jpr'),
					rootDir: projDir,
					technologyScope: ['Java'],
					sourcePaths: ['src/'],
					sourcePatternFilters: [],
					webContentPaths: [],
					libraries: [],
					projectDependencies: [],
					deploymentProfiles: [],
					warnings: [],
				},
			],
			deploymentProfiles: [],
			warnings: [],
		};

		assert.equal(isJdtOutputFreshForWorkspace(ws).fresh, true);
		const future = new Date(Date.now() + 10_000);
		fs.utimesSync(javaFile, future, future);
		assert.equal(isJdtOutputFreshForWorkspace(ws).fresh, false);
	});
});

describe('directExplodedAssembler', () => {
	it('assembles multi-module EAR layout with EAR/lib vs WAR/WEB-INF/lib, skips unchanged JARs on rebuild, and handles fallbacks', () => {
		const root = createTempDir('jdev-direct-ear-');
		const wsRoot = path.join(root, 'MyApp');
		const libDir = path.join(wsRoot, 'lib');
		fs.mkdirSync(path.join(wsRoot, 'src', 'META-INF'), { recursive: true });
		fs.mkdirSync(libDir, { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'Model', 'src', 'customs', 'util'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'Model', '.jdev-vscode', 'bin', 'app'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'View', 'src', 'web'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'View', '.jdev-vscode', 'bin', 'web'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'View', 'public_html', 'WEB-INF'), { recursive: true });

		fs.writeFileSync(
			path.join(wsRoot, 'src', 'META-INF', 'MANIFEST.MF'),
			'Manifest-Version: 1.0\r\nWeblogic-Application-Version: 20260101_v1\r\n'
		);
		fs.writeFileSync(path.join(libDir, 'shared-rpc.jar'), 'jar-bytes-1');
		fs.writeFileSync(path.join(libDir, 'view-poi.jar'), 'jar-bytes-2');
		fs.writeFileSync(path.join(wsRoot, 'Model', '.jdev-vscode', 'bin', 'app', 'MyBean.class'), 'ejb');
		fs.writeFileSync(path.join(wsRoot, 'View', 'src', 'web', 'IndexBean.java'), 'class IndexBean {}');
		fs.writeFileSync(path.join(wsRoot, 'View', '.jdev-vscode', 'bin', 'web', 'IndexBean.class'), 'war');
		fs.writeFileSync(path.join(wsRoot, 'View', 'public_html', 'index.jsp'), '<h1>Hi</h1>');

		const modelProj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(wsRoot, 'Model', 'Model.jpr'),
			rootDir: path.join(wsRoot, 'Model'),
			technologyScope: ['Java', 'EJB'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: [],
			libraries: [
				{
					id: 'DirAndJar',
					kind: 'internal',
					exported: true,
					deployedByDefault: true,
					classPaths: ['src/customs/util/', '../lib/shared-rpc.jar'],
				},
			],
			projectDependencies: [],
			deploymentProfiles: [
				{
					name: 'MyEjb',
					scope: 'project',
					ownerProject: 'Model',
					profileType: 'ejb',
					profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
					archivePath: 'deploy/MyEjb.jar',
				},
			],
			warnings: [],
		};

		const viewProj: JDeveloperProject = {
			name: 'View',
			filePath: path.join(wsRoot, 'View', 'View.jpr'),
			rootDir: path.join(wsRoot, 'View'),
			technologyScope: ['Java', 'JSP'],
			sourcePaths: ['src/'],
			sourcePatternFilters: [],
			webContentPaths: ['public_html/'],
			webContextRoot: 'MyApp',
			libraries: [
				{
					id: 'PoiJar',
					kind: 'internal',
					exported: false,
					deployedByDefault: true,
					classPaths: ['../lib/view-poi.jar'],
				},
			],
			projectDependencies: [{ projectPath: '../Model/Model.jpr' }],
			deploymentProfiles: [
				{
					name: 'MyWeb',
					scope: 'project',
					ownerProject: 'View',
					profileType: 'war',
					profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
					archivePath: 'deploy/MyWeb.war',
				},
			],
			warnings: [],
		};

		const earProfile: JDeveloperDeploymentProfile = {
			name: 'MyApp',
			scope: 'application',
			profileType: 'ear',
			profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
			archivePath: 'deploy/MyApp.ear',
			enterpriseAppName: 'MyApp',
			dependencies: [
				{ ownerProjectPath: 'Model/Model.jpr', profileName: 'MyEjb' },
				{ ownerProjectPath: 'View/View.jpr', profileName: 'MyWeb' },
			],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'MyApp',
			filePath: path.join(wsRoot, 'MyApp.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: ['src/'],
			projects: [modelProj, viewProj],
			deploymentProfiles: [earProfile],
			warnings: [],
		};

		assert.equal(checkDirectAssemblyEligibility(workspace, earProfile, undefined, true).eligible, true);

		const explodedDir = path.join(wsRoot, '.jdev-vscode', 'exploded', 'MyApp');
		const first = assembleDirectExplodedDeployment({
			explodedDir,
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
			preferJdtClasses: true,
			enableFastSwap: true,
		});

		assert.equal(first.copiedJars, 3);
		assert.equal(first.copiedClassFiles, 2);
		assert.equal(first.metadata.assemblyMode, 'direct');
		assert.equal(first.metadata.fastSwapEnabled, true);
		assert.equal(fs.existsSync(path.join(explodedDir, 'lib', 'shared-rpc.jar')), true);
		assert.equal(
			fs.existsSync(path.join(explodedDir, 'MyWeb.war', 'WEB-INF', 'lib', 'view-poi.jar')),
			true
		);
		assert.equal(
			fs.readFileSync(path.join(explodedDir, 'META-INF', 'MANIFEST.MF'), 'utf8').includes(
				'Weblogic-Application-Version'
			),
			false
		);
		assert.ok(
			fs.readFileSync(path.join(explodedDir, 'META-INF', 'weblogic-application.xml'), 'utf8').includes(
				'<fast-swap>'
			)
		);

		// Second in-place diff assembly skips all unchanged JARs and unchanged files
		const second = assembleDirectExplodedDeployment({
			explodedDir,
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
			preferJdtClasses: true,
			enableFastSwap: false,
		});
		assert.equal(second.copiedJars, 0);
		assert.equal(second.skippedJars, 3);
		assert.equal(second.copiedWebFiles, 0);
		assert.equal(second.copiedClassFiles, 0);
		assert.equal(
			fs.readFileSync(path.join(explodedDir, 'META-INF', 'weblogic-application.xml'), 'utf8').includes(
				'<fast-swap>'
			),
			false
		);

		// Eligibility fallback guard: custom deploy filters reject direct assembly cleanly
		const filteredProfile: JDeveloperDeploymentProfile = {
			...earProfile,
			hasCustomDeployFilters: true,
		};
		const filteredCheck = checkDirectAssemblyEligibility(workspace, filteredProfile);
		assert.equal(filteredCheck.eligible, false);
		assert.ok(filteredCheck.reason?.includes('custom fileGroups'));
	});

	it('routes dot-named package source modules to ojmake classes output and skips byte-identical extracted JARs', async () => {
		const wsRoot = createTempDir('jdev-hybrid-dotpkg-');
		const modelDir = path.join(wsRoot, 'Model');
		const wsProjDir = path.join(wsRoot, 'WebService');
		const sharedJar = path.join(wsRoot, 'libs', 'pdfbox-demo.jar');

		fs.mkdirSync(path.dirname(sharedJar), { recursive: true });
		fs.writeFileSync(sharedJar, Buffer.from('PK\x03\x04-identical-jar-payload-1234567890'));
		const pastTime = new Date(Date.now() - 24 * 60 * 60 * 1000);
		fs.utimesSync(sharedJar, pastTime, pastTime);

		// Model project: standard package paths -> JDT .jdev-vscode/bin is safe and preferred
		fs.mkdirSync(path.join(modelDir, 'src', 'app', 'model'), { recursive: true });
		fs.writeFileSync(
			path.join(modelDir, 'src', 'app', 'model', 'OrderBean.java'),
			'package app.model; public class OrderBean {}'
		);
		fs.mkdirSync(path.join(modelDir, '.jdev-vscode', 'bin', 'app', 'model'), { recursive: true });
		fs.writeFileSync(
			path.join(modelDir, '.jdev-vscode', 'bin', 'app', 'model', 'OrderBean.class'),
			'jdt-order-bean'
		);

		// WebService project: dot-named source directory -> JDT writes broken customs.cfsapi.resource/*.class, ojmake writes customs/cfsapi/resource/*.class
		fs.mkdirSync(path.join(wsProjDir, 'src', 'customs.cfsapi.resource'), { recursive: true });
		const javaFile = path.join(
			wsProjDir,
			'src',
			'customs.cfsapi.resource',
			'CFSServiceControl.java'
		);
		fs.writeFileSync(javaFile, 'package customs.cfsapi.resource; public class CFSServiceControl {}');
		fs.utimesSync(javaFile, pastTime, pastTime);

		fs.mkdirSync(path.join(wsProjDir, '.jdev-vscode', 'bin', 'customs.cfsapi.resource'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(wsProjDir, '.jdev-vscode', 'bin', 'customs.cfsapi.resource', 'CFSServiceControl.class'),
			'broken-jdt-class'
		);
		fs.mkdirSync(path.join(wsProjDir, 'classes', 'customs', 'cfsapi', 'resource'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(wsProjDir, 'classes', 'customs', 'cfsapi', 'resource', 'CFSServiceControl.class'),
			'valid-ojmake-class'
		);
		fs.mkdirSync(path.join(wsProjDir, 'public_html', 'WEB-INF'), { recursive: true });
		fs.writeFileSync(path.join(wsProjDir, 'public_html', 'WEB-INF', 'web.xml'), '<web-app/>');

		const modelProj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(modelDir, 'Model.jpr'),
			rootDir: modelDir,
			technologyScope: ['Java', 'EJB'],
			sourcePaths: ['src'],
			sourcePatternFilters: [],
			webContentPaths: [],
			outputPath: 'classes',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [
				{
					name: 'CFSJar',
					scope: 'project',
					ownerProject: 'Model',
					profileType: 'ejb',
					profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
					archivePath: 'deploy/CFSJar.jar',
				},
			],
			warnings: [],
		};

		const wsProj: JDeveloperProject = {
			name: 'WebService',
			filePath: path.join(wsProjDir, 'WebService.jpr'),
			rootDir: wsProjDir,
			technologyScope: ['Java', 'JSP'],
			sourcePaths: ['src'],
			sourcePatternFilters: [],
			webContentPaths: ['public_html/'],
			webContextRoot: 'CFSAPI',
			outputPath: 'classes',
			libraries: [
				{
					id: 'PdfBoxDemo',
					kind: 'internal',
					classPaths: ['../libs/pdfbox-demo.jar'],
					exported: false,
					deployedByDefault: true,
				},
			],
			projectDependencies: [],
			deploymentProfiles: [
				{
					name: 'CFSAPIWar',
					scope: 'project',
					ownerProject: 'WebService',
					profileType: 'war',
					profileClass: 'oracle.jdeveloper.deploy.war.WarProfile',
					archivePath: 'deploy/CFSAPIWar.war',
					contextRoot: 'CFSAPI',
				},
			],
			warnings: [],
		};

		const earProfile: JDeveloperDeploymentProfile = {
			name: 'CFS',
			scope: 'application',
			profileType: 'ear',
			profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
			archivePath: 'deploy/CFS.ear',
			enterpriseAppName: 'CFS',
			dependencies: [
				{ ownerProjectPath: 'Model/Model.jpr', profileName: 'CFSJar' },
				{ ownerProjectPath: 'WebService/WebService.jpr', profileName: 'CFSAPIWar' },
			],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'CFS',
			filePath: path.join(wsRoot, 'CFS.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: ['src/'],
			projects: [modelProj, wsProj],
			deploymentProfiles: [earProfile],
			warnings: [],
		};

		assert.equal(isIgnoredClassOutputEntry('customs.cfsapi.resource/CFSServiceControl.class'), true);
		assert.equal(isIgnoredClassOutputEntry('customs/cfsapi/resource/CFSServiceControl.class'), false);
		assert.equal(isIgnoredClassOutputEntry('META-INF/services/com.example.Spi'), false);
		assert.equal(projectRequiresOjmakeClasses(modelProj), false);
		assert.equal(projectRequiresOjmakeClasses(wsProj), true);
		assert.equal(resolvePreferredClassOutputDir(modelProj, true)?.sourceKind, 'jdt');
		assert.equal(resolvePreferredClassOutputDir(wsProj, true)?.sourceKind, 'ojmake');
		assert.equal(isJdtOutputFreshForWorkspace(workspace).fresh, true);

		const explodedDir = path.join(wsRoot, '.jdev-vscode', 'exploded', 'CFS');
		const warClassesDir = path.join(explodedDir, 'CFSAPIWar.war', 'WEB-INF', 'classes');
		const warLibDir = path.join(explodedDir, 'CFSAPIWar.war', 'WEB-INF', 'lib');

		// Simulate prior state: broken dot-folder class + extracted JAR with mismatched current timestamp
		fs.mkdirSync(path.join(warClassesDir, 'customs.cfsapi.resource'), { recursive: true });
		fs.writeFileSync(
			path.join(warClassesDir, 'customs.cfsapi.resource', 'CFSServiceControl.class'),
			'stale-broken-class'
		);
		fs.mkdirSync(warLibDir, { recursive: true });
		const preExtractedJar = path.join(warLibDir, 'pdfbox-demo.jar');
		fs.writeFileSync(preExtractedJar, Buffer.from('PK\x03\x04-identical-jar-payload-1234567890'));
		const currentTime = new Date();
		fs.utimesSync(preExtractedJar, currentTime, currentTime);

		const result = assembleDirectExplodedDeployment({
			explodedDir,
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
			preferJdtClasses: true,
			enableFastSwap: false,
		});

		assert.equal(
			fs.existsSync(
				path.join(warClassesDir, 'customs', 'cfsapi', 'resource', 'CFSServiceControl.class')
			),
			true
		);
		assert.equal(
			fs.existsSync(path.join(warClassesDir, 'customs.cfsapi.resource', 'CFSServiceControl.class')),
			false
		);
		assert.equal(fs.existsSync(path.join(warClassesDir, 'customs.cfsapi.resource')), false);
		assert.equal(result.removedClassFiles, 1);
		assert.equal(result.copiedJars, 0);
		assert.equal(result.skippedJars, 1);

		// Excluded dot-named directories do not force ojmake fallback
		const excludedDir = path.join(wsRoot, 'ExcludedDot');
		fs.mkdirSync(path.join(excludedDir, 'src', 'old.backup'), { recursive: true });
		fs.writeFileSync(
			path.join(excludedDir, 'src', 'old.backup', 'Legacy.java'),
			'public class Legacy {}'
		);
		const excludedProj: JDeveloperProject = {
			name: 'ExcludedDot',
			filePath: path.join(excludedDir, 'ExcludedDot.jpr'),
			rootDir: excludedDir,
			technologyScope: ['Java'],
			sourcePaths: ['src'],
			sourcePatternFilters: ['-old.backup/'],
			webContentPaths: [],
			outputPath: 'classes',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [],
			warnings: [],
		};
		assert.equal(projectRequiresOjmakeClasses(excludedProj), false);

		// Freshness check flags stale ojmake-only project when its .java is newer than classes/
		const freshBeforeTouch = isJdtOutputFreshForWorkspace(workspace);
		assert.equal(freshBeforeTouch.fresh, true);
		assert.deepEqual(freshBeforeTouch.staleOjmakeProjects, []);
		const futureTime = new Date(Date.now() + 5000);
		fs.utimesSync(javaFile, futureTime, futureTime);
		const staleAfterTouch = isJdtOutputFreshForWorkspace(workspace);
		assert.equal(staleAfterTouch.fresh, false);
		assert.deepEqual(staleAfterTouch.staleOjmakeProjects, ['WebService']);

		// Async parallel assembly produces identical valid output and skips unchanged JARs
		fs.utimesSync(javaFile, pastTime, pastTime);
		const asyncResult = await assembleDirectExplodedDeploymentAsync({
			explodedDir: path.join(wsRoot, '.jdev-vscode', 'exploded', 'CFS_ASYNC'),
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
			preferJdtClasses: true,
			enableFastSwap: true,
		});
		assert.equal(asyncResult.copiedJars, 1);
		assert.equal(asyncResult.copiedClassFiles, 2);
		assert.equal(
			fs.existsSync(
				path.join(
					wsRoot,
					'.jdev-vscode',
					'exploded',
					'CFS_ASYNC',
					'CFSAPIWar.war',
					'WEB-INF',
					'classes',
					'customs',
					'cfsapi',
					'resource',
					'CFSServiceControl.class'
				)
			),
			true
		);
		const asyncSecond = await assembleDirectExplodedDeploymentAsync({
			explodedDir: path.join(wsRoot, '.jdev-vscode', 'exploded', 'CFS_ASYNC'),
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
			preferJdtClasses: true,
			enableFastSwap: true,
		});
		assert.equal(asyncSecond.copiedJars, 0);
		assert.equal(asyncSecond.skippedJars, 1);
	});

	it('normalizes jar:file:/.../! and trailing ! library URLs so direct exploded assembly succeeds and diffs incrementally', () => {
		assert.equal(
			normalizeJdevUrlPath('jar:file:/D:/Oracle/jaxrpc-api.jar!/'),
			'D:/Oracle/jaxrpc-api.jar'
		);
		assert.equal(
			normalizeJdevUrlPath('file:/C:/Oracle/Middleware/jaxrpc-api.jar!/'),
			'C:/Oracle/Middleware/jaxrpc-api.jar'
		);
		assert.equal(
			normalizeJdevUrlPath('../lib/jaxrpc-api.jar!'),
			'../lib/jaxrpc-api.jar'
		);
		assert.equal(
			normalizeJdevUrlPath('jar:file:///opt/my%20libs/jaxrpc-api.jar!/META-INF/MANIFEST.MF'),
			'/opt/my libs/jaxrpc-api.jar'
		);
		assert.equal(
			normalizeJdevUrlPath('C:/folder!name/custom.jar'),
			'C:/folder!name/custom.jar'
		);

		const root = createTempDir('jdev-jar-bang-');
		const wsRoot = path.join(root, 'RPS');
		const modelDir = path.join(wsRoot, 'Model');
		const extJarDir = path.join(wsRoot, 'ext libs');
		const jaxrpcJar = path.join(extJarDir, 'jaxrpc-api.jar');
		fs.mkdirSync(extJarDir, { recursive: true });
		fs.mkdirSync(path.join(modelDir, 'src', 'app'), { recursive: true });
		fs.mkdirSync(path.join(modelDir, '.jdev-vscode', 'bin', 'app'), { recursive: true });
		fs.writeFileSync(jaxrpcJar, 'jaxrpc-bytecode-v1');
		fs.writeFileSync(path.join(modelDir, 'src', 'app', 'ModelBean.java'), 'package app; public class ModelBean {}');
		fs.writeFileSync(path.join(modelDir, '.jdev-vscode', 'bin', 'app', 'ModelBean.class'), 'class-bytes');

		const jarFileUrl = `jar:file:/${jaxrpcJar.replace(/\\/g, '/').replace(/ /g, '%20')}!/`;
		const modelJprPath = path.join(modelDir, 'Model.jpr');
		const jprXml = `<?xml version='1.0' encoding='UTF-8'?>
<jpr:project xmlns:jpr="http://xmlns.oracle.com/ide/project">
  <hash n="oracle.jdevimpl.config.JProjectLibraries">
    <hash n="internalDefinitions">
      <list n="libraryDefinitions">
        <hash>
          <list n="classPath">
            <url path="${jarFileUrl}"/>
          </list>
          <value n="deployedByDefault" v="true"/>
          <value n="id" v="JaxRpcLib"/>
        </hash>
      </list>
    </hash>
    <list n="libraryReferences">
      <hash>
        <value n="id" v="JaxRpcLib"/>
        <value n="isJDK" v="false"/>
      </hash>
    </list>
  </hash>
</jpr:project>`;

		const modelProj = parseJprContent(jprXml, modelJprPath);
		assert.deepEqual(modelProj.libraries[0].classPaths, [jaxrpcJar.replace(/\\/g, '/')]);
		assert.equal(modelProj.warnings.some((w) => w.includes('classpath not found')), false);

		const ejbProfile: JDeveloperDeploymentProfile = {
			name: 'ModelEjb',
			scope: 'project',
			ownerProject: 'Model',
			profileType: 'ejb',
			profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
			archivePath: 'deploy/ModelEjb.jar',
		};
		modelProj.deploymentProfiles.push(ejbProfile);

		const earProfile: JDeveloperDeploymentProfile = {
			name: 'RPS',
			scope: 'application',
			profileType: 'ear',
			profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
			archivePath: 'deploy/RPS.ear',
			enterpriseAppName: 'RPS',
			dependencies: [{ ownerProjectPath: 'Model/Model.jpr', profileName: 'ModelEjb' }],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'RPS',
			filePath: path.join(wsRoot, 'RPS.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [modelProj],
			deploymentProfiles: [earProfile],
			warnings: [],
		};

		const eligibility = checkDirectAssemblyEligibility(workspace, earProfile, undefined, true);
		assert.equal(eligibility.eligible, true, eligibility.reason);

		const explodedDir = path.join(wsRoot, '.jdev-vscode', 'exploded', 'RPS');
		const run1 = assembleDirectExplodedDeployment({
			explodedDir,
			workspace,
			profile: earProfile,
			preferJdtClasses: true,
		});
		assert.equal(run1.copiedJars, 1);
		assert.equal(fs.existsSync(path.join(explodedDir, 'lib', 'jaxrpc-api.jar')), true);

		const run2 = assembleDirectExplodedDeployment({
			explodedDir,
			workspace,
			profile: earProfile,
			preferJdtClasses: true,
		});
		assert.equal(run2.copiedJars, 0);
		assert.equal(run2.skippedJars, 1);
	});

	it('skips dead legacy missing library JARs with warning instead of aborting direct exploded assembly', async () => {
		const root = createTempDir('jdev-dead-jar-');
		const wsRoot = path.join(root, 'RPS');
		const modelDir = path.join(wsRoot, 'Model');
		const validJar = path.join(wsRoot, 'libs', 'jcommon-0.9.5.jar');
		fs.mkdirSync(path.dirname(validJar), { recursive: true });
		fs.mkdirSync(path.join(modelDir, 'src', 'app'), { recursive: true });
		fs.mkdirSync(path.join(modelDir, '.jdev-vscode', 'bin', 'app'), { recursive: true });
		fs.writeFileSync(validJar, 'jcommon-jar-bytes');
		fs.writeFileSync(path.join(modelDir, 'src', 'app', 'ModelBean.java'), 'package app; public class ModelBean {}');
		fs.writeFileSync(path.join(modelDir, '.jdev-vscode', 'bin', 'app', 'ModelBean.class'), 'class-bytes');

		const deadLegacyUrl = 'jar:file:/C:/jdev10134/webservices/lib/jaxrpc-api.jar!/';
		const validJarUrl = `jar:file:/${validJar.replace(/\\/g, '/')}!/`;
		const modelJprPath = path.join(modelDir, 'Model.jpr');
		const jprXml = `<?xml version='1.0' encoding='UTF-8'?>
<jpr:project xmlns:jpr="http://xmlns.oracle.com/ide/project">
  <hash n="oracle.jdevimpl.config.JProjectLibraries">
    <hash n="internalDefinitions">
      <list n="libraryDefinitions">
        <hash>
          <list n="classPath">
            <url path="${deadLegacyUrl}"/>
          </list>
          <value n="deployedByDefault" v="true"/>
          <value n="id" v="Jaxrpc-api.jar"/>
        </hash>
        <hash>
          <list n="classPath">
            <url path="${validJarUrl}"/>
          </list>
          <value n="deployedByDefault" v="true"/>
          <value n="id" v="Jcommon.jar"/>
        </hash>
      </list>
    </hash>
    <list n="libraryReferences">
      <hash><value n="id" v="Jaxrpc-api.jar"/><value n="isJDK" v="false"/></hash>
      <hash><value n="id" v="Jcommon.jar"/><value n="isJDK" v="false"/></hash>
    </list>
  </hash>
</jpr:project>`;

		const modelProj = parseJprContent(jprXml, modelJprPath);
		const ejbProfile: JDeveloperDeploymentProfile = {
			name: 'RPSJar',
			scope: 'project',
			ownerProject: 'Model',
			profileType: 'ejb',
			profileClass: 'oracle.jdeveloper.deploy.ejb.EjbProfile',
			archivePath: 'deploy/RPSJar.jar',
		};
		modelProj.deploymentProfiles.push(ejbProfile);

		const earProfile: JDeveloperDeploymentProfile = {
			name: 'RPS',
			scope: 'application',
			profileType: 'ear',
			profileClass: 'oracle.jdeveloper.deploy.ear.EarProfile',
			archivePath: 'deploy/RPS.ear',
			enterpriseAppName: 'RPS',
			dependencies: [{ ownerProjectPath: 'Model/Model.jpr', profileName: 'RPSJar' }],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'RPS',
			filePath: path.join(wsRoot, 'RPS.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: [],
			projects: [modelProj],
			deploymentProfiles: [earProfile],
			warnings: [],
		};

		const eligibility = checkDirectAssemblyEligibility(workspace, earProfile, undefined, true);
		assert.equal(eligibility.eligible, true, eligibility.reason);
		assert.ok(eligibility.warnings?.some((w) => w.includes('jaxrpc-api.jar')));

		const syncResult = assembleDirectExplodedDeployment({
			explodedDir: path.join(wsRoot, '.jdev-vscode', 'exploded', 'RPS_SYNC'),
			workspace,
			profile: earProfile,
			preferJdtClasses: true,
		});
		assert.equal(syncResult.copiedJars, 1);
		assert.ok(syncResult.missingJars.some((m) => m.endsWith('jaxrpc-api.jar')));
		assert.equal(
			fs.existsSync(path.join(wsRoot, '.jdev-vscode', 'exploded', 'RPS_SYNC', 'lib', 'jcommon-0.9.5.jar')),
			true
		);

		const asyncResult = await assembleDirectExplodedDeploymentAsync({
			explodedDir: path.join(wsRoot, '.jdev-vscode', 'exploded', 'RPS_ASYNC'),
			workspace,
			profile: earProfile,
			preferJdtClasses: true,
		});
		assert.equal(asyncResult.copiedJars, 1);
		assert.ok(asyncResult.missingJars.some((m) => m.endsWith('jaxrpc-api.jar')));
		assert.equal(
			fs.existsSync(path.join(wsRoot, '.jdev-vscode', 'exploded', 'RPS_ASYNC', 'lib', 'jcommon-0.9.5.jar')),
			true
		);
	});
});
