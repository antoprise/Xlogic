import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
	JDeveloperDeploymentProfile,
	JDeveloperProject,
	JDeveloperWorkspace,
} from '../src/core/models/jdeveloperModel';
import {
	classifyWebAssetChange,
	getExplodedAppDir,
	patchWebLogicXmlForDevReload,
	prepareExplodedDeployment,
	readExplodedMetadata,
	stripManifestApplicationVersion,
	syncDirectoryChangedFiles,
} from '../src/core/weblogic/explodedDeployBuilder';
import { extractZipToDirectory } from '../src/core/zip/jarEntryReader';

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

// Pure Node CRC32 + ZIP builder (supports stored method 0 and deflated method 8)
const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
	entries: Array<{ name: string; data: Buffer | string; deflate?: boolean }>
): Buffer {
	const localChunks: Buffer[] = [];
	const centralChunks: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		const rawData = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
		const useDeflate = entry.deflate === true;
		const compData = useDeflate ? zlib.deflateRawSync(rawData) : rawData;
		const method = useDeflate ? 8 : 0;
		const sum = crc32(rawData);

		const lfh = Buffer.alloc(30);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(20, 4);
		lfh.writeUInt16LE(0, 6);
		lfh.writeUInt16LE(method, 8);
		lfh.writeUInt16LE(0, 10);
		lfh.writeUInt16LE(0, 12);
		lfh.writeUInt32LE(sum, 14);
		lfh.writeUInt32LE(compData.length, 18);
		lfh.writeUInt32LE(rawData.length, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		lfh.writeUInt16LE(0, 28);

		localChunks.push(lfh, nameBuf, compData);

		const cdh = Buffer.alloc(46);
		cdh.writeUInt32LE(0x02014b50, 0);
		cdh.writeUInt16LE(20, 4);
		cdh.writeUInt16LE(20, 6);
		cdh.writeUInt16LE(0, 8);
		cdh.writeUInt16LE(method, 10);
		cdh.writeUInt16LE(0, 12);
		cdh.writeUInt16LE(0, 14);
		cdh.writeUInt32LE(sum, 16);
		cdh.writeUInt32LE(compData.length, 20);
		cdh.writeUInt32LE(rawData.length, 24);
		cdh.writeUInt16LE(nameBuf.length, 28);
		cdh.writeUInt16LE(0, 30);
		cdh.writeUInt16LE(0, 32);
		cdh.writeUInt16LE(0, 34);
		cdh.writeUInt16LE(0, 36);
		cdh.writeUInt32LE(0, 38);
		cdh.writeUInt32LE(offset, 42);

		centralChunks.push(cdh, nameBuf);
		offset += lfh.length + nameBuf.length + compData.length;
	}

	const centralBuf = Buffer.concat(centralChunks);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...localChunks, centralBuf, eocd]);
}

describe('explodedDeployBuilder', () => {
	it('extracts stored and deflated ZIP entries and rejects Zip Slip traversal paths', () => {
		const root = createTempDir('jdev-zip-extract-');
		const zipPath = path.join(root, 'sample.zip');
		const destDir = path.join(root, 'out');

		fs.writeFileSync(
			zipPath,
			buildZipBuffer([
				{ name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\n', deflate: false },
				{ name: 'sub/index.jsp', data: '<h1>Hello</h1>', deflate: true },
			])
		);

		const count = extractZipToDirectory(zipPath, destDir);
		assert.equal(count, 2);
		assert.equal(
			fs.readFileSync(path.join(destDir, 'META-INF', 'MANIFEST.MF'), 'utf8'),
			'Manifest-Version: 1.0\r\n'
		);
		assert.equal(fs.readFileSync(path.join(destDir, 'sub', 'index.jsp'), 'utf8'), '<h1>Hello</h1>');

		const evilZip = path.join(root, 'evil.zip');
		fs.writeFileSync(
			evilZip,
			buildZipBuffer([{ name: '../../outside.txt', data: 'oops', deflate: false }])
		);
		assert.throws(
			() => extractZipToDirectory(evilZip, path.join(root, 'safe-target')),
			/Zip Slip/i
		);
	});

	it('strips Weblogic-Application-Version from MANIFEST.MF while preserving other headers', () => {
		const raw = [
			'Manifest-Version: 1.0',
			'Created-By: Oracle JDeveloper',
			'Weblogic-Application-Version: 20261105_v1',
			'Extension-Name: CFS',
			'',
		].join('\r\n');

		const stripped = stripManifestApplicationVersion(raw);
		assert.equal(stripped.includes('Weblogic-Application-Version'), false);
		assert.ok(stripped.includes('Manifest-Version: 1.0'));
		assert.ok(stripped.includes('Created-By: Oracle JDeveloper'));
		assert.ok(stripped.includes('Extension-Name: CFS'));
	});

	it('patches weblogic.xml respecting WebLogic 12.2.1.4 XSD element sequences', () => {
		// 1. Create new XML when absent (e.g. CFS/View)
		const created = patchWebLogicXmlForDevReload(undefined, '/CFS/');
		assert.ok(created.includes('<page-check-seconds>1</page-check-seconds>'));
		assert.ok(created.includes('<resource-reload-check-secs>1</resource-reload-check-secs>'));
		assert.ok(created.includes('<context-root>CFS</context-root>'));
		assert.ok(
			created.indexOf('<page-check-seconds>') < created.indexOf('<debug>')
		);

		// 2. Patch PMS-style weblogic.xml preserving session-descriptor & context-root
		const pmsXml = [
			"<?xml version = '1.0' encoding = 'UTF-8'?>",
			'<weblogic-web-app xmlns="http://www.bea.com/ns/weblogic/weblogic-web-app">',
			'    <session-descriptor>',
			'        <cookie-name>PMS_JSESSIONID</cookie-name>',
			'    </session-descriptor>',
			'    <context-root>PMS</context-root>',
			'</weblogic-web-app>',
		].join('\n');
		const patchedPms = patchWebLogicXmlForDevReload(pmsXml, 'PMS');
		assert.ok(patchedPms.includes('<cookie-name>PMS_JSESSIONID</cookie-name>'));
		assert.ok(patchedPms.includes('<page-check-seconds>1</page-check-seconds>'));
		assert.ok(patchedPms.includes('<resource-reload-check-secs>1</resource-reload-check-secs>'));

		// 3. Patch CFS WebService weblogic.xml: <resource-reload-check-secs> MUST precede <prefer-application-packages>
		const wsXml = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<weblogic-web-app xmlns="http://xmlns.oracle.com/weblogic/weblogic-web-app">',
			'    <container-descriptor>',
			'        <prefer-application-packages>',
			'            <package-name>org.bouncycastle.*</package-name>',
			'        </prefer-application-packages>',
			'    </container-descriptor>',
			'</weblogic-web-app>',
		].join('\n');
		const patchedWs = patchWebLogicXmlForDevReload(wsXml);
		assert.ok(patchedWs.includes('<resource-reload-check-secs>1</resource-reload-check-secs>'));
		assert.ok(
			patchedWs.indexOf('<resource-reload-check-secs>') <
				patchedWs.indexOf('<prefer-application-packages>')
		);

		// 4. Replace existing negative page-check-seconds in <jsp-descriptor> without breaking order
		const existingJsp = [
			'<weblogic-web-app>',
			'    <jsp-descriptor>',
			'        <keepgenerated>true</keepgenerated>',
			'        <page-check-seconds>-1</page-check-seconds>',
			'    </jsp-descriptor>',
			'</weblogic-web-app>',
		].join('\n');
		const patchedJsp = patchWebLogicXmlForDevReload(existingJsp);
		assert.ok(patchedJsp.includes('<page-check-seconds>1</page-check-seconds>'));
		assert.equal(patchedJsp.includes('>-1<'), false);
		assert.ok(patchedJsp.indexOf('<keepgenerated>') < patchedJsp.indexOf('<page-check-seconds>'));
		assert.ok(patchedJsp.indexOf('<page-check-seconds>') < patchedJsp.indexOf('<debug>'));
	});

	it('prepares multi-WAR + EJB exploded EAR, preserves lib/*.jar, writes metadata and git exclude', () => {
		const root = createTempDir('jdev-exploded-ear-');
		const wsRoot = path.join(root, 'CFS_App');
		fs.mkdirSync(path.join(wsRoot, '.git', 'info'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'Model', 'classes'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'View', 'public_html', 'WEB-INF'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'View', 'classes'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'WebService', 'public_html', 'WEB-INF'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'WebService', 'classes'), { recursive: true });
		fs.mkdirSync(path.join(wsRoot, 'deploy'), { recursive: true });

		const ejbBuf = buildZipBuffer([
			{ name: 'customs/cfs/Model.class', data: 'bytecode', deflate: true },
		]);
		const viewWarBuf = buildZipBuffer([
			{ name: 'index.jsp', data: '<h1>CFS</h1>', deflate: true },
			{ name: 'WEB-INF/web.xml', data: '<web-app/>', deflate: false },
		]);
		const apiWarBuf = buildZipBuffer([
			{ name: 'status.html', data: 'ok', deflate: true },
			{
				name: 'WEB-INF/weblogic.xml',
				data: '<weblogic-web-app><container-descriptor><prefer-application-packages><package-name>org.bouncycastle.*</package-name></prefer-application-packages></container-descriptor></weblogic-web-app>',
				deflate: true,
			},
		]);
		const thirdPartyJar = buildZipBuffer([
			{ name: 'org/json/JSON.class', data: 'libclass', deflate: false },
		]);

		const earAppXml = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<application version="5">',
			'  <module><ejb>CFSJar.jar</ejb></module>',
			'  <module><web><web-uri>CFSWar.war</web-uri><context-root>CFS</context-root></web></module>',
			'  <module><web><web-uri>CFSAPIWar.war</web-uri><context-root>CFSAPI</context-root></web></module>',
			'</application>',
		].join('\n');

		const earPath = path.join(wsRoot, 'deploy', 'CFS.ear');
		fs.writeFileSync(
			earPath,
			buildZipBuffer([
				{
					name: 'META-INF/MANIFEST.MF',
					data: 'Manifest-Version: 1.0\r\nWeblogic-Application-Version: 20261105_v1\r\n',
					deflate: false,
				},
				{ name: 'META-INF/application.xml', data: earAppXml, deflate: true },
				{ name: 'CFSJar.jar', data: ejbBuf, deflate: false },
				{ name: 'CFSWar.war', data: viewWarBuf, deflate: false },
				{ name: 'CFSAPIWar.war', data: apiWarBuf, deflate: false },
				{ name: 'lib/json-rpc-1.0.jar', data: thirdPartyJar, deflate: false },
			])
		);

		const modelProj: JDeveloperProject = {
			name: 'Model',
			filePath: path.join(wsRoot, 'Model', 'Model.jpr'),
			rootDir: path.join(wsRoot, 'Model'),
			technologyScope: ['Java', 'EJB'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['+**'],
			webContentPaths: [],
			outputPath: 'classes/',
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

		const viewProj: JDeveloperProject = {
			name: 'View',
			filePath: path.join(wsRoot, 'View', 'View.jpr'),
			rootDir: path.join(wsRoot, 'View'),
			technologyScope: ['Java', 'JSP'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['+**'],
			webContentPaths: [],
			webContextRoot: 'CFS',
			outputPath: 'classes/',
			libraries: [],
			projectDependencies: [],
			deploymentProfiles: [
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
			filePath: path.join(wsRoot, 'WebService', 'WebService.jpr'),
			rootDir: path.join(wsRoot, 'WebService'),
			technologyScope: ['Java', 'RESTWebServices'],
			sourcePaths: ['src/'],
			sourcePatternFilters: ['+**'],
			webContentPaths: [],
			webContextRoot: 'CFSAPI',
			outputPath: 'classes/',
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
				{ ownerProjectPath: 'View/View.jpr', profileName: 'CFSWar' },
				{ ownerProjectPath: 'WebService/WebService.jpr', profileName: 'CFSAPIWar' },
			],
		};

		const workspace: JDeveloperWorkspace = {
			name: 'CFS',
			filePath: path.join(wsRoot, 'CFS.jws'),
			rootDir: wsRoot,
			applicationSrcPaths: ['src/'],
			projects: [modelProj, viewProj, wsProj],
			deploymentProfiles: [earProfile],
			warnings: [],
		};

		const explodedDir = getExplodedAppDir(wsRoot, earProfile.name);
		const meta = prepareExplodedDeployment({
			archivePath: earPath,
			explodedDir,
			workspace,
			profile: earProfile,
			domainId: 'defaultdomain',
		});

		assert.equal(meta.appName, 'CFS');
		assert.equal(meta.webModules.length, 2);
		assert.equal(meta.classModules.length, 3);
		assert.equal(meta.webModules[0].projectName, 'View');
		assert.equal(meta.webModules[0].contextRoot, 'CFS');
		assert.equal(meta.webModules[1].projectName, 'WebService');
		assert.equal(meta.webModules[1].contextRoot, 'CFSAPI');

		// Third-party EAR lib/*.jar remains a .jar file; module archives became directories
		assert.equal(fs.statSync(path.join(explodedDir, 'lib', 'json-rpc-1.0.jar')).isFile(), true);
		assert.equal(fs.statSync(path.join(explodedDir, 'CFSJar.jar')).isDirectory(), true);
		assert.equal(fs.statSync(path.join(explodedDir, 'CFSWar.war')).isDirectory(), true);
		assert.equal(fs.statSync(path.join(explodedDir, 'CFSAPIWar.war')).isDirectory(), true);

		// Exploded MANIFEST.MF stripped Weblogic-Application-Version
		const explodedManifest = fs.readFileSync(
			path.join(explodedDir, 'META-INF', 'MANIFEST.MF'),
			'utf8'
		);
		assert.equal(explodedManifest.includes('Weblogic-Application-Version'), false);

		// Patched weblogic.xml exists in both WARs and preserves <prefer-application-packages> order
		const apiWlsXml = fs.readFileSync(
			path.join(explodedDir, 'CFSAPIWar.war', 'WEB-INF', 'weblogic.xml'),
			'utf8'
		);
		assert.ok(
			apiWlsXml.indexOf('<resource-reload-check-secs>1</resource-reload-check-secs>') <
				apiWlsXml.indexOf('<prefer-application-packages>')
		);
		assert.ok(readExplodedMetadata(explodedDir));

		// Workspace .git/info/exclude contains .jdev-vscode/
		const gitExclude = fs.readFileSync(path.join(wsRoot, '.git', 'info', 'exclude'), 'utf8');
		assert.ok(gitExclude.includes('.jdev-vscode/'));
	});

	it('classifies web assets vs descriptors and incrementally syncs modified files', () => {
		assert.equal(classifyWebAssetChange('index.jsp'), 'hotAsset');
		assert.equal(classifyWebAssetChange('js/app.js'), 'hotAsset');
		assert.equal(classifyWebAssetChange('css\\main.css'), 'hotAsset');
		assert.equal(classifyWebAssetChange('WEB-INF/web.xml'), 'descriptorRequiresRedeploy');
		assert.equal(classifyWebAssetChange('WEB-INF/weblogic.xml'), 'descriptorRequiresRedeploy');
		assert.equal(classifyWebAssetChange('WEB-INF/struts-config.xml'), 'descriptorRequiresRedeploy');
		assert.equal(classifyWebAssetChange('WEB-INF/web.xml.bak'), 'ignored');
		assert.equal(classifyWebAssetChange('.data/foo'), 'ignored');
		assert.equal(classifyWebAssetChange('WEB-INF/classes/A.class'), 'ignored');

		const root = createTempDir('jdev-sync-dir-');
		const srcDir = path.join(root, 'public_html');
		const destDir = path.join(root, 'exploded_war');
		fs.mkdirSync(path.join(srcDir, 'WEB-INF'), { recursive: true });
		fs.mkdirSync(path.join(destDir, 'WEB-INF'), { recursive: true });

		const jspSrc = path.join(srcDir, 'index.jsp');
		const jspDest = path.join(destDir, 'index.jsp');
		fs.writeFileSync(jspSrc, 'v1', 'utf8');
		fs.writeFileSync(jspDest, 'v1', 'utf8');
		// Make dest newer than src so first pass skips unchanged file
		const future = new Date(Date.now() + 5000);
		fs.utimesSync(jspDest, future, future);

		const jsSrc = path.join(srcDir, 'app.js');
		fs.writeFileSync(jsSrc, 'console.log(1);', 'utf8');
		fs.writeFileSync(path.join(srcDir, 'WEB-INF', 'weblogic.xml'), '<weblogic-web-app/>', 'utf8');

		const res = syncDirectoryChangedFiles(srcDir, destDir, {
			mode: 'web',
			contextRoot: 'PMS',
		});
		assert.deepEqual(res.copiedFiles, ['app.js']);
		assert.deepEqual(res.descriptorFiles, ['WEB-INF/weblogic.xml']);
		assert.equal(fs.readFileSync(path.join(destDir, 'app.js'), 'utf8'), 'console.log(1);');

		const syncedWlsXml = fs.readFileSync(path.join(destDir, 'WEB-INF', 'weblogic.xml'), 'utf8');
		assert.ok(syncedWlsXml.includes('<page-check-seconds>1</page-check-seconds>'));
	});
});
