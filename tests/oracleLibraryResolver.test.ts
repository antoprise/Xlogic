import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
	OracleLibraryResolver,
	resolveOracleHomes,
} from '../src/core/libraries/oracleLibraryResolver';
import {
	jarContainsAnyPackage,
	parseManifestClassPath,
	readJarEntry,
	readJarManifestInfo,
} from '../src/core/zip/jarEntryReader';

interface ZipInputEntry {
	name: string;
	content: Buffer | string;
	deflate?: boolean;
	dataDescriptor?: boolean;
}

function buildMinimalZip(entries: readonly ZipInputEntry[]): Buffer {
	const localChunks: Buffer[] = [];
	const centralChunks: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		const rawBuf = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
		const method = entry.deflate ? 8 : 0;
		const payload = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
		const flags = entry.dataDescriptor ? 0x0008 : 0x0000;

		const lfh = Buffer.alloc(30);
		lfh.writeUInt32LE(0x04034b50, 0);
		lfh.writeUInt16LE(20, 4);
		lfh.writeUInt16LE(flags, 6);
		lfh.writeUInt16LE(method, 8);
		lfh.writeUInt32LE(entry.dataDescriptor ? 0 : payload.length, 18);
		lfh.writeUInt32LE(entry.dataDescriptor ? 0 : rawBuf.length, 22);
		lfh.writeUInt16LE(nameBuf.length, 26);
		lfh.writeUInt16LE(0, 28);

		localChunks.push(lfh, nameBuf, payload);
		let entryTotalSize = lfh.length + nameBuf.length + payload.length;

		if (entry.dataDescriptor) {
			const dd = Buffer.alloc(16);
			dd.writeUInt32LE(0x08074b50, 0);
			dd.writeUInt32LE(0, 4);
			dd.writeUInt32LE(payload.length, 8);
			dd.writeUInt32LE(rawBuf.length, 12);
			localChunks.push(dd);
			entryTotalSize += dd.length;
		}

		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(flags, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt32LE(payload.length, 20);
		cd.writeUInt32LE(rawBuf.length, 24);
		cd.writeUInt16LE(nameBuf.length, 28);
		cd.writeUInt16LE(0, 30);
		cd.writeUInt16LE(0, 32);
		cd.writeUInt32LE(offset, 42);
		centralChunks.push(cd, nameBuf);

		offset += entryTotalSize;
	}

	const centralDir = Buffer.concat(centralChunks);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralDir.length, 12);
	eocd.writeUInt32LE(offset, 16);

	return Buffer.concat([...localChunks, centralDir, eocd]);
}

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

describe('jarEntryReader', () => {
	it('reads deflated and data-descriptor entries via ZIP Central Directory', () => {
		const dir = createTempDir('jdev-zip-');
		const jarPath = path.join(dir, 'sample.jar');
		const manifest = [
			'Manifest-Version: 1.0',
			'Class-Path: ../libs/core%20lib.jar',
			'  ../libs/extra.jar',
			'',
		].join('\r\n');

		fs.writeFileSync(
			jarPath,
			buildMinimalZip([
				{
					name: 'META-INF/MANIFEST.MF',
					content: manifest,
					deflate: true,
					dataDescriptor: true,
				},
				{
					name: 'META-INF/extension.xml',
					content: '<extension><name>Demo</name></extension>',
					deflate: false,
				},
			])
		);

		assert.equal(
			readJarEntry(jarPath, 'META-INF/extension.xml'),
			'<extension><name>Demo</name></extension>'
		);

		const info = readJarManifestInfo(jarPath);
		assert.equal(info.hasClassFiles, false);
		assert.ok(info.manifestText);

		const targets = parseManifestClassPath(info.manifestText, jarPath);
		assert.deepEqual(targets, [
			path.resolve(dir, '../libs/core lib.jar'),
			path.resolve(dir, '../libs/extra.jar'),
		]);
	});

	it('detects .class files so real code JARs are not treated as manifest-only umbrellas', () => {
		const dir = createTempDir('jdev-zip-class-');
		const jarPath = path.join(dir, 'real.jar');
		fs.writeFileSync(
			jarPath,
			buildMinimalZip([
				{ name: 'META-INF/MANIFEST.MF', content: 'Manifest-Version: 1.0\r\nClass-Path: dep.jar\r\n\r\n' },
				{ name: 'com/example/App.class', content: Buffer.from([0xca, 0xfe, 0xba, 0xbe]) },
			])
		);

		const info = readJarManifestInfo(jarPath);
		assert.equal(info.hasClassFiles, true);
	});
});

describe('OracleLibraryResolver', () => {
	it('normalizes both Oracle_Home and Oracle_Home/jdeveloper forms', () => {
		const root = createTempDir('jdev-homes-');
		const oracleHome = path.join(root, 'Oracle_Home');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsHome = path.join(oracleHome, 'wlserver');
		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(wlsHome, { recursive: true });

		const fromOracleHome = resolveOracleHomes(oracleHome);
		assert.equal(fromOracleHome.valid, true);
		assert.equal(fromOracleHome.oracleHome, oracleHome);
		assert.equal(fromOracleHome.jdevHome, jdevHome);
		assert.equal(fromOracleHome.weblogicHome, wlsHome);

		const fromJdevHome = resolveOracleHomes(jdevHome);
		assert.equal(fromJdevHome.valid, true);
		assert.equal(fromJdevHome.oracleHome, oracleHome);
		assert.equal(fromJdevHome.jdevHome, jdevHome);

		const invalid = resolveOracleHomes(path.join(root, 'Missing'));
		assert.equal(invalid.valid, false);
	});

	it('resolves .library files, extension.xml macros/aliases, and cyclic umbrella JARs', () => {
		const oracleHome = createTempDir('jdev-mock-oracle-');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsLibDir = path.join(oracleHome, 'wlserver', 'plugins', 'jdeveloper', 'libraries');
		const extDir = path.join(jdevHome, 'jdev', 'extensions');
		const macrosDir = path.join(jdevHome, 'ide', 'macros');
		const modulesDir = path.join(oracleHome, 'oracle_common', 'modules');

		fs.mkdirSync(wlsLibDir, { recursive: true });
		fs.mkdirSync(extDir, { recursive: true });
		fs.mkdirSync(macrosDir, { recursive: true });
		fs.mkdirSync(modulesDir, { recursive: true });

		const realServletJar = path.join(modulesDir, 'servlet-api.jar');
		const realJdbcJar = path.join(modulesDir, 'driver-impl.jar');
		const umbrellaA = path.join(modulesDir, 'umbrella-a.jar');
		const umbrellaB = path.join(modulesDir, 'umbrella-b.jar');

		fs.writeFileSync(
			realServletJar,
			buildMinimalZip([{ name: 'javax/servlet/Servlet.class', content: 'cls' }])
		);
		fs.writeFileSync(
			realJdbcJar,
			buildMinimalZip([{ name: 'com/example/Driver.class', content: 'cls' }])
		);
		fs.writeFileSync(
			umbrellaA,
			buildMinimalZip([
				{
					name: 'META-INF/MANIFEST.MF',
					content: 'Manifest-Version: 1.0\r\nClass-Path: umbrella-b.jar\r\n  missing-opt.jar\r\n\r\n',
					deflate: true,
				},
			])
		);
		fs.writeFileSync(
			umbrellaB,
			buildMinimalZip([
				{
					name: 'META-INF/MANIFEST.MF',
					content: 'Manifest-Version: 1.0\r\nClass-Path: umbrella-a.jar driver-impl.jar\r\n\r\n',
					deflate: true,
				},
			])
		);

		fs.writeFileSync(
			path.join(wlsLibDir, 'Servlet_Runtime.library'),
			`<?xml version="1.0" encoding="UTF-8"?>
<library name="Servlet Runtime" deployed="false" xmlns="http://xmlns.oracle.com/jdeveloper/1013/manifest-libraries">
  <classpath manifest="true" export="library">../../../../oracle_common/modules/servlet-api.jar</classpath>
</library>`
		);

		fs.writeFileSync(
			path.join(macrosDir, 'external-db.properties'),
			'db.driver.jar=file\\:../../../oracle_common/modules/umbrella-a.jar\n'
		);

		fs.writeFileSync(
			path.join(extDir, 'sample.db.jar'),
			buildMinimalZip([
				{
					name: 'META-INF/extension.xml',
					deflate: true,
					content: `<extension id="sample.db">
  <hooks>
    <jdeveloper-hook>
      <libraries xmlns="http://xmlns.oracle.com/jdeveloper/1013/jdev-libraries">
        <alias from="Legacy JDBC" to="Sample JDBC"/>
        <library name="Sample JDBC">
          <classpath>\${db.driver.jar}</classpath>
          <classpath>../../../oracle_common/modules/does-not-exist.jar</classpath>
        </library>
      </libraries>
    </jdeveloper-hook>
  </hooks>
</extension>`,
				},
			])
		);

		const homes = resolveOracleHomes(jdevHome);
		const resolver = new OracleLibraryResolver(homes);

		const result = resolver.resolveLibraries([
			'Servlet Runtime',
			'Legacy JDBC',
			'Unknown Lib',
		]);

		assert.deepEqual(result.jars, [realServletJar, realJdbcJar]);
		assert.deepEqual(result.unresolvedLibraries, ['Unknown Lib']);
		assert.deepEqual(result.missingJars, [path.join(modulesDir, 'does-not-exist.jar')]);
		assert.equal(result.skippedOptionalManifestEntries, 1);
	});

	it('filters expanded umbrella JARs using .exports package specifications', () => {
		const oracleHome = createTempDir('jdev-exports-');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsLibDir = path.join(oracleHome, 'wlserver', 'plugins', 'jdeveloper', 'libraries');
		const modulesDir = path.join(oracleHome, 'oracle_common', 'modules');

		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(wlsLibDir, { recursive: true });
		fs.mkdirSync(modulesDir, { recursive: true });

		const apiJar = path.join(modulesDir, 'ws-api.jar');
		const internalNoiseJar = path.join(modulesDir, 'server-internal.jar');
		const umbrellaJar = path.join(modulesDir, 'umbrella-ws.jar');

		fs.writeFileSync(
			apiJar,
			buildMinimalZip([{ name: 'com/example/ws/ClientApi.class', content: 'cls' }])
		);
		fs.writeFileSync(
			internalNoiseJar,
			buildMinimalZip([{ name: 'com/internal/server/Noise.class', content: 'cls' }])
		);
		fs.writeFileSync(
			umbrellaJar,
			buildMinimalZip([
				{
					name: 'META-INF/MANIFEST.MF',
					content: 'Manifest-Version: 1.0\r\nClass-Path: ws-api.jar server-internal.jar\r\n\r\n',
					deflate: true,
				},
			])
		);

		assert.equal(jarContainsAnyPackage(apiJar, new Set(['com/example/ws/'])), true);
		assert.equal(jarContainsAnyPackage(internalNoiseJar, new Set(['com/example/ws/'])), false);

		fs.writeFileSync(
			path.join(wlsLibDir, 'Sample_WS.exports'),
			'<?xml version="1.0" encoding="UTF-8"?>\n<lib-exports><package name="com.example.ws"/></lib-exports>\n'
		);
		fs.writeFileSync(
			path.join(wlsLibDir, 'Sample_WS.library'),
			`<?xml version="1.0" encoding="UTF-8"?>
<library name="Sample WS" deployed="false" xmlns="http://xmlns.oracle.com/jdeveloper/1013/manifest-libraries">
  <export-specification>Sample_WS.exports</export-specification>
  <classpath manifest="true" export="library">../../../../oracle_common/modules/umbrella-ws.jar</classpath>
</library>`
		);

		const resolver = new OracleLibraryResolver(resolveOracleHomes(jdevHome));
		const result = resolver.resolveLibrary('Sample WS');

		assert.deepEqual(result.jars, [apiJar]);
	});

	it('resolves built-in Jersey 1.x libraries and pulls required umbrella packages with core companions', () => {
		const oracleHome = createTempDir('jdev-jersey-home-');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsLibDir = path.join(oracleHome, 'wlserver', 'plugins', 'jdeveloper', 'libraries');
		const modulesDir = path.join(oracleHome, 'oracle_common', 'modules');

		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(wlsLibDir, { recursive: true });
		fs.mkdirSync(modulesDir, { recursive: true });

		const wsApiJar = path.join(modulesDir, 'ws-api.jar');
		const noiseJar = path.join(modulesDir, 'server-noise.jar');
		const jerseyClientJar = path.join(modulesDir, 'com.sun.jersey.jersey-client.jar');
		const jerseyCoreJar = path.join(modulesDir, 'com.sun.jersey.jersey-core.jar');
		const umbrellaJar = path.join(modulesDir, 'umbrella-jaxws.jar');

		fs.writeFileSync(wsApiJar, buildMinimalZip([{ name: 'javax/xml/ws/Service.class', content: 'cls' }]));
		fs.writeFileSync(noiseJar, buildMinimalZip([{ name: 'weblogic/internal/Noise.class', content: 'cls' }]));
		fs.writeFileSync(
			jerseyClientJar,
			buildMinimalZip([{ name: 'com/sun/jersey/api/client/Client.class', content: 'cls' }])
		);
		fs.writeFileSync(
			jerseyCoreJar,
			buildMinimalZip([{ name: 'com/sun/jersey/core/util/MultivaluedMapImpl.class', content: 'cls' }])
		);
		fs.writeFileSync(
			umbrellaJar,
			buildMinimalZip([
				{
					name: 'META-INF/MANIFEST.MF',
					content:
						'Manifest-Version: 1.0\r\nClass-Path: ws-api.jar server-noise.jar com.sun.jersey.jersey-client.jar com.sun.jersey.jersey-core.jar\r\n\r\n',
					deflate: true,
				},
			])
		);

		fs.writeFileSync(
			path.join(wlsLibDir, 'JAXWS.exports'),
			'<?xml version="1.0" encoding="UTF-8"?>\n<lib-exports><package name="javax.xml.ws"/></lib-exports>\n'
		);
		fs.writeFileSync(
			path.join(wlsLibDir, 'JAXWS.library'),
			`<?xml version="1.0" encoding="UTF-8"?>
<library name="Sample JAXWS" deployed="false" xmlns="http://xmlns.oracle.com/jdeveloper/1013/manifest-libraries">
  <export-specification>JAXWS.exports</export-specification>
  <classpath manifest="true" export="library">../../../../oracle_common/modules/umbrella-jaxws.jar</classpath>
</library>`
		);

		const resolver = new OracleLibraryResolver(resolveOracleHomes(jdevHome));
		const builtInJersey = resolver.resolveLibrary('Jersey 1.x');
		assert.deepEqual(builtInJersey.jars, [jerseyCoreJar, jerseyClientJar]);

		const demandResolved = resolver.resolveLibrary(
			'Sample JAXWS',
			new Set(['com/sun/jersey/api/client/'])
		);
		assert.deepEqual(demandResolved.jars, [wsApiJar, jerseyClientJar, jerseyCoreJar]);
	});
});
