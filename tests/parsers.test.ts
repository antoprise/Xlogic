import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseJprContent, parseJprFile } from '../src/core/parsers/jprParser';
import { parseJwsFile } from '../src/core/parsers/jwsParser';

// Compiled output runs from out/unit/tests; resolve fixtures from repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures');
const SAMPLE_APP_JWS = path.join(FIXTURES_DIR, 'sample-app', 'SampleApp.jws');
const CORE_MODULE_JPR = path.join(FIXTURES_DIR, 'sample-app', 'CoreModule', 'CoreModule.jpr');
const WEB_MODULE_JPR = path.join(FIXTURES_DIR, 'sample-app', 'WebModule', 'WebModule.jpr');
const INVALID_DIR = path.join(FIXTURES_DIR, 'invalid');

describe('JDeveloper .jws parser', () => {
	it('parses a multi-project .jws workspace and application deployment profiles', async () => {
		const ws = await parseJwsFile(SAMPLE_APP_JWS);

		assert.equal(ws.name, 'SampleApp');
		assert.equal(ws.filePath, path.resolve(SAMPLE_APP_JWS));
		assert.equal(ws.serverBinding, 'DefaultServer');
		assert.deepEqual(ws.applicationSrcPaths, ['src/']);
		assert.equal(ws.warnings.length, 0);

		assert.equal(ws.projects.length, 2);
		assert.deepEqual(
			ws.projects.map((p) => p.name),
			['CoreModule', 'WebModule']
		);

		assert.equal(ws.deploymentProfiles.length, 2);
		assert.deepEqual(
			ws.deploymentProfiles.map((p) => p.name),
			['SampleApp_QA', 'SampleApp']
		);
		const prodEar = ws.deploymentProfiles[1];
		assert.equal(prodEar.scope, 'application');
		assert.equal(prodEar.profileType, 'ear');
		assert.equal(prodEar.archivePath, 'deploy/SampleApp.ear');
		assert.equal(prodEar.enterpriseAppName, 'SampleApp');
		assert.deepEqual(prodEar.dependencies, [
			{ ownerProjectPath: 'CoreModule/CoreModule.jpr', profileName: 'CoreJar' },
			{ ownerProjectPath: 'WebModule/WebModule.jpr', profileName: 'WebWar' },
		]);
	});

	it('records a non-fatal warning when a referenced .jpr file is missing', async () => {
		const missingChildJws = path.join(INVALID_DIR, 'missing-child.jws');
		const ws = await parseJwsFile(missingChildJws);

		assert.equal(ws.name, 'missing-child');
		assert.equal(ws.projects.length, 0);
		assert.ok(
			ws.warnings.some((w) => w.includes('Missing/Missing.jpr')),
			`Expected missing child warning, got: ${JSON.stringify(ws.warnings)}`
		);
	});

	it('rejects malformed XML, non-JDeveloper XML, and missing .jws files cleanly', async () => {
		await assert.rejects(() => parseJwsFile(path.join(INVALID_DIR, 'broken.jws')), /Invalid XML/);
		await assert.rejects(
			() => parseJwsFile(path.join(INVALID_DIR, 'not-jdev.jws')),
			/missing <jws:workspace> root/
		);
		await assert.rejects(() => parseJwsFile(path.join(INVALID_DIR, 'does-not-exist.jws')));
	});
});

describe('JDeveloper .jpr parser', () => {
	it('parses CoreModule.jpr, deduplicates libraries, and reports non-fatal filesystem warnings', async () => {
		const project = await parseJprFile(CORE_MODULE_JPR);

		assert.equal(project.name, 'CoreModule');
		assert.deepEqual(project.technologyScope, ['EJB', 'Java', 'XML']);
		assert.deepEqual(project.sourcePaths, ['src/']);
		assert.deepEqual(project.sourcePatternFilters, [
			'-com/example/legacy/UnusedService.java',
			'-com/example/legacy/Old Backup',
			'+**',
		]);
		assert.deepEqual(project.webContentPaths, ['public_html/']);
		assert.equal(project.outputPath, 'classes/');
		assert.equal(project.encoding, 'UTF-8');
		assert.deepEqual(project.jdkReference, {
			idPath: '/LegacyIde/jdev/system/1.4.2_04.jdk',
			version: '1.4.2_04',
		});

		const javaEeLibs = project.libraries.filter((l) => l.id === 'Java EE');
		assert.equal(javaEeLibs.length, 1);
		assert.equal(javaEeLibs[0].kind, 'named');
		assert.equal(javaEeLibs[0].exported, true);

		const chartLib = project.libraries.find((l) => l.id === 'ChartLib');
		assert.ok(chartLib);
		assert.equal(chartLib.kind, 'internal');
		assert.equal(chartLib.deployedByDefault, true);
		assert.deepEqual(chartLib.classPaths, [
			'../../ext-libs/existing-chart.jar',
			'../../ext-libs/missing-common.jar',
		]);

		const oracleJdbc = project.libraries.find((l) => l.id === 'Oracle JDBC');
		assert.ok(oracleJdbc);
		assert.equal(oracleJdbc.kind, 'named');
		assert.equal(oracleJdbc.exported, false);

		assert.equal(project.deploymentProfiles.length, 1);
		assert.equal(project.deploymentProfiles[0].name, 'CoreJar');
		assert.equal(project.deploymentProfiles[0].profileType, 'ejb');
		assert.equal(project.deploymentProfiles[0].archivePath, 'deploy/CoreJar.jar');
		assert.equal(project.deploymentProfiles[0].ownerProject, 'CoreModule');

		assert.ok(project.warnings.some((w) => w.includes('Duplicate library reference "Java EE"')));
		assert.ok(project.warnings.some((w) => w.includes('Web content path not found on disk: public_html/')));
		assert.ok(project.warnings.some((w) => w.includes('missing-common.jar')));
		assert.ok(!project.warnings.some((w) => w.includes('existing-chart.jar')));
		assert.ok(project.warnings.some((w) => w.includes('Declared JDK reference (1.4.2_04)')));
	});

	it('parses WebModule.jpr cross-project dependencies and WAR profiles', async () => {
		const project = await parseJprFile(WEB_MODULE_JPR);

		assert.equal(project.name, 'WebModule');
		assert.equal(project.webAppName, 'Sample-Web-webapp');
		assert.equal(project.webContextRoot, 'SampleApp');
		assert.deepEqual(project.projectDependencies, [
			{
				sourceOwnerPath: '../SampleApp.jws',
				projectPath: '../CoreModule/CoreModule.jpr',
				recognizerId: 'oracle.jdeveloper.library',
			},
		]);

		const additionalCp = project.libraries.find((l) => l.id === 'Additional Classpath');
		assert.ok(additionalCp);
		assert.equal(additionalCp.kind, 'internal');
		assert.equal(additionalCp.exported, true);
		assert.deepEqual(additionalCp.classPaths, ['../CoreModule/src/com/example/util/']);

		assert.equal(project.deploymentProfiles.length, 2);
		assert.equal(project.deploymentProfiles[0].name, 'WebWar_QA');
		assert.equal(project.deploymentProfiles[0].profileType, 'war');
		assert.equal(project.deploymentProfiles[0].contextRoot, 'SampleApp_QA');
		assert.equal(project.warnings.some((w) => w.includes('Project dependency not found')), false);
	});

	it('merges exported flag when a duplicate library is exported only on a subsequent entry', () => {
		const xml = `<?xml version = '1.0' encoding = 'UTF-8'?>
<jpr:project xmlns:jpr="http://xmlns.oracle.com/ide/project">
  <hash n="oracle.jdevimpl.config.JProjectLibraries">
    <list n="exportedReferences">
      <hash>
        <value n="id" v="DupLib"/>
        <value n="isJDK" v="false"/>
      </hash>
    </list>
    <hash n="internalDefinitions">
      <list n="libraryDefinitions">
        <hash>
          <list n="classPath">
            <url path="lib/a.jar"/>
            <url path="lib/a.jar"/>
          </list>
          <value n="id" v="DupLib"/>
        </hash>
      </list>
    </hash>
    <list n="libraryReferences">
      <hash>
        <value n="id" v="DupLib"/>
        <value n="isJDK" v="false"/>
      </hash>
      <hash>
        <value n="id" v="DupLib"/>
        <value n="isJDK" v="false"/>
      </hash>
    </list>
  </hash>
</jpr:project>`;

		const project = parseJprContent(xml, '/virtual/Sample.jpr', { checkFileSystem: false });
		assert.equal(project.libraries.length, 1);
		assert.equal(project.libraries[0].exported, true);
		assert.deepEqual(project.libraries[0].classPaths, ['lib/a.jar']);
		assert.equal(project.warnings.length, 1);
	});

	it('rejects malformed XML, non-JDeveloper XML, and missing .jpr files cleanly', async () => {
		await assert.rejects(() => parseJprFile(path.join(INVALID_DIR, 'broken.jpr')), /Invalid XML/);
		await assert.rejects(
			() => parseJprFile(path.join(INVALID_DIR, 'not-jdev.jpr')),
			/missing <jpr:project> root/
		);
		await assert.rejects(() => parseJprFile(path.join(INVALID_DIR, 'does-not-exist.jpr')));
	});

	it('normalizes multiple source roots including backslashes, ./, constituent-sets, and falls back to src/', () => {
		const multiSrcXml = `<?xml version = '1.0' encoding = 'UTF-8'?>
<jpr:project xmlns:jpr="http://xmlns.oracle.com/ide/project">
  <hash n="oracle.jdeveloper.model.PathsConfiguration">
    <hash n="javaContentSet">
      <list n="url-path">
        <url path="src/"/>
        <url path="src\\generated\\"/>
        <url path="./extra-src/"/>
        <url path="src"/>
      </list>
      <list n="constituent-sets">
        <hash>
          <list n="url-path">
            <url path="gen-src"/>
          </list>
        </hash>
      </list>
    </hash>
  </hash>
</jpr:project>`;
		const parsed = parseJprContent(multiSrcXml, '/virtual/Model.jpr', { checkFileSystem: false });
		assert.deepEqual(parsed.sourcePaths, ['src/', 'src/generated/', 'extra-src/', 'gen-src/']);

		const noPathsXml = `<?xml version = '1.0' encoding = 'UTF-8'?>
<jpr:project xmlns:jpr="http://xmlns.oracle.com/ide/project"/>`;
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jdev-jpr-fallback-'));
		try {
			const withSrcDir = path.join(tmpRoot, 'WithSrc');
			const withoutSrcDir = path.join(tmpRoot, 'WithoutSrc');
			fs.mkdirSync(path.join(withSrcDir, 'src'), { recursive: true });
			fs.mkdirSync(withoutSrcDir, { recursive: true });

			const projWithSrc = parseJprContent(noPathsXml, path.join(withSrcDir, 'Model.jpr'));
			assert.deepEqual(projWithSrc.sourcePaths, ['src/']);

			const projWithoutSrc = parseJprContent(noPathsXml, path.join(withoutSrcDir, 'Empty.jpr'));
			assert.deepEqual(projWithoutSrc.sourcePaths, []);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
