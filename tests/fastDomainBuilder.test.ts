import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildFastDomainWlstScript,
	buildWlstRunCommand,
	DEFAULT_FAST_DOMAINS_DIR_NAME,
	escapePythonString,
	FAST_DOMAIN_MARKER_FILE,
	getDefaultFastDomainDir,
	injectJdbcResourcesIntoConfigXml,
	isSystemJrfDataSource,
	parseSourceDomainDataSources,
	replaceEncryptedPasswordsInJdbcXml,
	resolveWlstExecutable,
	validateWebLogicDomainPath,
	withTempWlstScript,
} from '../src/core/server/fastDomainBuilder';
import {
	discoverLocalWebLogicDomains,
	inspectWebLogicDomain,
} from '../src/core/weblogic/weblogicDomainInspector';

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

describe('fastDomainBuilder', () => {
	it('escapes Windows backslashes, quotes, and control characters safely for Python literals', () => {
		const raw = "C:\\temp\\new_tab's\\user\tdir\nline2";
		const escaped = escapePythonString(raw);
		assert.equal(escaped, "C:\\\\temp\\\\new_tab\\'s\\\\user\\tdir\\nline2");
		assert.equal(escaped.includes('\n'), false);
		assert.equal(escaped.includes('\t'), false);
	});

	it('resolves wlst from wlserver primary, falls back to oracle_common, and locates wls.jar', () => {
		const root = createTempDir('xlogic-wlst-res-');
		const oracleHome = path.join(root, 'Oracle_Home');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsHome = path.join(oracleHome, 'wlserver');
		const commonBin = path.join(oracleHome, 'oracle_common', 'common', 'bin');

		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(path.join(wlsHome, 'common', 'templates', 'wls'), { recursive: true });
		fs.mkdirSync(commonBin, { recursive: true });
		fs.writeFileSync(path.join(wlsHome, 'common', 'templates', 'wls', 'wls.jar'), 'jar');
		fs.writeFileSync(path.join(commonBin, 'wlst.cmd'), '@echo off\n');

		// 1. Fallback to oracle_common when wlserver/common/bin/wlst.cmd is absent
		const fallbackRes = resolveWlstExecutable(undefined, jdevHome, 'win32');
		assert.equal(fallbackRes.valid, true);
		assert.equal(fallbackRes.usedFallbackOracleCommon, true);
		assert.ok(fallbackRes.executablePath?.endsWith('\\oracle_common\\common\\bin\\wlst.cmd'));
		assert.ok(fallbackRes.wlsTemplateJarPath?.endsWith('\\wlserver\\common\\templates\\wls\\wls.jar'));

		// 2. Primary wlserver/common/bin/wlst.cmd wins once present
		const primaryBin = path.join(wlsHome, 'common', 'bin');
		fs.mkdirSync(primaryBin, { recursive: true });
		fs.writeFileSync(path.join(primaryBin, 'wlst.cmd'), '@echo off\n');

		const primaryRes = resolveWlstExecutable(wlsHome, undefined, 'win32');
		assert.equal(primaryRes.valid, true);
		assert.equal(primaryRes.usedFallbackOracleCommon, false);
		assert.ok(primaryRes.executablePath?.endsWith('\\wlserver\\common\\bin\\wlst.cmd'));

		// 3. Missing oracle home returns clear error
		const missing = resolveWlstExecutable(path.join(root, 'missing'), undefined, 'win32');
		assert.equal(missing.valid, false);
		assert.ok(missing.error?.includes('wlst.cmd'));
	});

	it('uses dot-free xlogic_domains default path and rejects dots, spaces, or invalid segments (Error 60326)', () => {
		const defaultWin = getDefaultFastDomainDir('C:\\Users\\admin', 'FastDomain');
		assert.equal(DEFAULT_FAST_DOMAINS_DIR_NAME, 'xlogic_domains');
		assert.ok(defaultWin.endsWith(path.join('xlogic_domains', 'FastDomain')));
		assert.equal(defaultWin.includes('.xlogic'), false);

		assert.equal(
			validateWebLogicDomainPath('C:\\Users\\admin\\xlogic_domains\\FastDomain', 'win32').valid,
			true
		);
		assert.equal(
			validateWebLogicDomainPath('D:\\dev_env\\Fast-Domain_1', 'win32').valid,
			true
		);
		assert.equal(validateWebLogicDomainPath('/opt/oracle/xlogic_domains/FastDomain', 'linux').valid, true);

		const badWinPaths = [
			'C:\\Users\\admin\\.xlogic\\domains\\FastDomain',
			'C:\\Users\\admin\\my domains\\FastDomain',
			'C:\\Users\\admin\\___\\FastDomain',
			'C:\\Users\\admin\\Fast.Domain',
			'C:\\',
			'',
		];
		for (const badPath of badWinPaths) {
			assert.equal(
				validateWebLogicDomainPath(badPath, 'win32').valid,
				false,
				`Expected path to be rejected: ${badPath}`
			);
		}

		assert.throws(
			() =>
				buildFastDomainWlstScript({
					targetDomainDir: 'C:\\Users\\admin\\.xlogic\\domains\\FastDomain',
					adminPassword: 'weblogic1',
				}),
			/Invalid path segment/
		);
		assert.throws(
			() =>
				buildFastDomainWlstScript({
					targetDomainDir: 'C:\\Users\\admin\\my domains\\FastDomain',
					adminPassword: 'weblogic1',
				}),
			/Invalid path segment/
		);
	});

	it('generates Jython 2.2.1 WLST script for empty domains and source-domain DS cloning without modern Python syntax', () => {
		const emptyScript = buildFastDomainWlstScript({
			domainName: 'FastDomain',
			targetDomainDir: 'C:\\Users\\admin\\xlogic_domains\\FastDomain',
			listenPort: 7105,
			adminPassword: "Pass'word\\1!",
			javaHome: 'C:\\Program Files\\Java\\jdk1.8.0_281',
			wlsTemplateJarPath: 'C:\\Oracle\\wlserver\\common\\templates\\wls\\wls.jar',
		});

		assert.ok(emptyScript.includes("selectTemplate('Basic WebLogic Server Domain')"));
		assert.ok(emptyScript.includes('loadTemplates()'));
		assert.ok(emptyScript.includes('readTemplate(WLS_TEMPLATE_JAR)'));
		assert.ok(emptyScript.includes("ADMIN_SERVER_NAME = 'DefaultServer'"));
		assert.ok(emptyScript.includes('LISTEN_PORT = 7105'));
		assert.ok(emptyScript.includes("setOption('ServerStartMode', 'dev')"));
		assert.ok(emptyScript.includes("ADMIN_PASSWORD = 'Pass\\'word\\\\1!'"));
		assert.ok(emptyScript.includes("TARGET_DOMAIN = 'C:\\\\Users\\\\admin\\\\xlogic_domains\\\\FastDomain'"));
		assert.ok(emptyScript.includes("SOURCE_DOMAIN = ''"));
		assert.ok(emptyScript.includes('boot.properties'));

		const cloneScript = buildFastDomainWlstScript({
			domainName: 'FastDomain',
			targetDomainDir: 'D:\\domains\\FastDomain',
			adminPassword: 'weblogic1',
			sourceDomainDir: 'C:\\Users\\admin\\AppData\\Roaming\\JDeveloper\\system12.2.1.4\\DefaultDomain',
		});
		assert.ok(cloneScript.includes('DocumentBuilderFactory'));
		assert.ok(cloneScript.includes('SerializedSystemIni.getEncryptionService'));
		assert.ok(cloneScript.includes('ClearOrEncryptedService'));
		assert.ok(cloneScript.includes('jdbc-system-resource'));
		assert.ok(cloneScript.includes('DefaultDomain'));

		const forbiddenPatterns: Array<{ name: string; pattern: RegExp }> = [
			{ name: 'ternary if ... else expression', pattern: /\bif\b[^\n]*\belse\b/ },
			{ name: 'with statement', pattern: /^\s*with\s+/m },
			{ name: 'except ... as statement', pattern: /\bexcept\b[^:\n]*\bas\b/ },
			{ name: 'str.format() call', pattern: /\.format\s*\(/ },
			{ name: 'xml.etree import', pattern: /xml\.etree/ },
			{ name: 'exist_ok= argument', pattern: /exist_ok\s*=/ },
			{ name: 'any() / all() / set() builtin', pattern: /\b(?:any|all)\s*\(/ },
			{ name: 'Python 3 f-string', pattern: /\bf['"]/ },
			{ name: 'Python 3 print() call', pattern: /^\s*print\s*\(/m },
		];

		for (const script of [emptyScript, cloneScript]) {
			for (const rule of forbiddenPatterns) {
				assert.equal(
					rule.pattern.test(script),
					false,
					`Generated WLST script must not contain ${rule.name}`
				);
			}
			// Guard against combined try/except/finally at identical indentation (Python 2.5+)
			const lines = script.split('\n');
			const tryStack: Array<{ indent: number; sawExcept: boolean }> = [];
			for (const line of lines) {
				if (/^\s*(?:#.*)?$/.test(line)) {
					continue;
				}
				const indent = line.search(/\S/);
				while (tryStack.length > 0 && indent < tryStack[tryStack.length - 1].indent) {
					tryStack.pop();
				}
				const top = tryStack[tryStack.length - 1];
				if (/^\s*try\s*:/.test(line)) {
					tryStack.push({ indent, sawExcept: false });
				} else if (top && indent === top.indent && /^\s*except\b[^:]*:/.test(line)) {
					top.sawExcept = true;
				} else if (top && indent === top.indent && /^\s*finally\s*:/.test(line)) {
					assert.equal(
						top.sawExcept,
						false,
						'Jython 2.2.1 forbids combined try/except/finally at the same indent'
					);
					tryStack.pop();
				} else if (top && indent === top.indent) {
					tryStack.pop();
				}
			}
		}
	});

	it('filters JRF system DataSources, re-encrypts JDBC XML passwords, and rewrites config.xml targets', () => {
		const sourceConfigXml = `<?xml version='1.0' encoding='UTF-8'?>
<domain xmlns="http://xmlns.oracle.com/weblogic/domain">
  <name>DefaultDomain</name>
  <server><name>DefaultServer</name><listen-port>7101</listen-port></server>
  <jdbc-system-resource>
    <name>LocalSvcTblDataSource</name>
    <target>DefaultServer</target>
    <descriptor-file-name>jdbc/LocalSvcTblDataSource-jdbc.xml</descriptor-file-name>
  </jdbc-system-resource>
  <jdbc-system-resource>
    <name>opss-audit-DBDS</name>
    <target>DefaultServer</target>
    <descriptor-file-name>jdbc/opss-audit-DBDS-jdbc.xml</descriptor-file-name>
  </jdbc-system-resource>
  <jdbc-system-resource>
    <name>jdbc/PMSDS</name>
    <target>AdminServer</target>
    <descriptor-file-name>jdbc/PMSDS-jdbc.xml</descriptor-file-name>
  </jdbc-system-resource>
  <jdbc-system-resource>
    <name>jdbc/CFS&amp;RO</name>
    <target>Managed1</target>
  </jdbc-system-resource>
  <admin-server-name>DefaultServer</admin-server-name>
</domain>`;

		assert.equal(isSystemJrfDataSource('LocalSvcTblDataSource'), true);
		assert.equal(isSystemJrfDataSource('opss-audit-viewDS'), true);
		assert.equal(isSystemJrfDataSource('mds-owsm'), true);
		assert.equal(isSystemJrfDataSource('jdbc/PMSDS'), false);

		const parsed = parseSourceDomainDataSources(sourceConfigXml);
		assert.deepEqual(
			parsed.map((d) => ({ name: d.name, desc: d.descriptorFileName })),
			[
				{ name: 'jdbc/PMSDS', desc: 'jdbc/PMSDS-jdbc.xml' },
				{ name: 'jdbc/CFS&RO', desc: 'jdbc/CFS&RO-jdbc.xml' },
			]
		);

		const sampleJdbcXml = `<?xml version='1.0' encoding='UTF-8'?>
<jdbc-data-source xmlns="http://xmlns.oracle.com/weblogic/jdbc-data-source">
  <name>jdbc/PMSDS</name>
  <jdbc-driver-params>
    <url>jdbc:oracle:thin:@localhost:1521:xe</url>
    <driver-name>oracle.jdbc.OracleDriver</driver-name>
    <password-encrypted>{AES}OldCipherText==</password-encrypted>
  </jdbc-driver-params>
  <jdbc-connection-pool-params>
    <initial-capacity>5</initial-capacity>
    <max-capacity>25</max-capacity>
    <test-table-name>SQL SELECT 1 FROM DUAL</test-table-name>
  </jdbc-connection-pool-params>
  <jdbc-data-source-params>
    <jndi-name>jdbc.PMSDS</jndi-name>
  </jdbc-data-source-params>
</jdbc-data-source>`;

		const replaced = replaceEncryptedPasswordsInJdbcXml(sampleJdbcXml, (oldVal) => {
			assert.equal(oldVal, '{AES}OldCipherText==');
			return '{AES}NewCipherText==';
		});
		assert.equal(replaced.replacedCount, 1);
		assert.ok(replaced.xml.includes('<password-encrypted>{AES}NewCipherText==</password-encrypted>'));
		assert.ok(replaced.xml.includes('<max-capacity>25</max-capacity>'));
		assert.ok(replaced.xml.includes('<jndi-name>jdbc.PMSDS</jndi-name>'));
		assert.ok(replaced.xml.includes('<test-table-name>SQL SELECT 1 FROM DUAL</test-table-name>'));

		const targetConfigXml = `<?xml version='1.0' encoding='UTF-8'?>
<domain xmlns="http://xmlns.oracle.com/weblogic/domain">
  <name>FastDomain</name>
  <server><name>DefaultServer</name><listen-port>7101</listen-port></server>
  <admin-server-name>DefaultServer</admin-server-name>
</domain>`;

		const updatedConfig = injectJdbcResourcesIntoConfigXml(
			targetConfigXml,
			parsed,
			'DefaultServer',
			sourceConfigXml
		);
		assert.ok(updatedConfig.includes('<target>DefaultServer</target>'));
		assert.equal(updatedConfig.includes('<target>AdminServer</target>'), false);
		assert.ok(updatedConfig.includes('<name>jdbc/CFS&amp;RO</name>'));
		assert.ok(
			updatedConfig.indexOf('<jdbc-system-resource>') < updatedConfig.indexOf('<admin-server-name>'),
			'Should mirror source config.xml placement before <admin-server-name>'
		);
	});

	it('builds Windows cmd /c call and POSIX WLST runner specs and deletes temp scripts in finally', async () => {
		const winSpec = buildWlstRunCommand({
			wlstPath: 'C:/Oracle/Middleware/wlserver/common/bin/wlst.cmd',
			scriptPath: 'C:/Users/admin/AppData/Local/Temp/xlogic fast.py',
			javaHome: 'C:/Program Files/Java/jdk1.8.0_281',
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(winSpec.executablePath, 'C:\\Windows\\System32\\cmd.exe');
		assert.deepEqual(winSpec.args, [
			'/d',
			'/c',
			'call',
			'C:\\Oracle\\Middleware\\wlserver\\common\\bin\\wlst.cmd',
			'C:\\Users\\admin\\AppData\\Local\\Temp\\xlogic fast.py',
		]);
		assert.equal(winSpec.env.JAVA_HOME, 'C:\\Program Files\\Java\\jdk1.8.0_281');

		const tempRoot = createTempDir('xlogic-wlst-tmp-');
		let seenPath = '';
		const okRes = await withTempWlstScript(
			'print("hi")\n',
			async (scriptPath) => {
				seenPath = scriptPath;
				assert.equal(fs.existsSync(scriptPath), true);
				assert.ok(fs.readFileSync(scriptPath, 'utf8').includes('print("hi")'));
				return 42;
			},
			tempRoot
		);
		assert.equal(okRes, 42);
		assert.equal(fs.existsSync(seenPath), false);

		let failedPath = '';
		await assert.rejects(
			() =>
				withTempWlstScript(
					'SECRET_TEST',
					async (scriptPath) => {
						failedPath = scriptPath;
						assert.equal(fs.existsSync(scriptPath), true);
						throw new Error('simulated WLST failure');
					},
					tempRoot
				),
			/simulated WLST failure/
		);
		assert.equal(fs.existsSync(failedPath), false);
	});

	it('detects Fast Basic Domains via ~/xlogic_domains and marker file for DERBY_FLAG=false', () => {
		const root = createTempDir('xlogic-fast-discover-');
		const xlogicDomainsDir = path.join(root, 'xlogic_domains');
		const fastDomDir = path.join(xlogicDomainsDir, 'FastDomain');
		fs.mkdirSync(path.join(fastDomDir, 'config'), { recursive: true });
		fs.mkdirSync(path.join(fastDomDir, 'bin'), { recursive: true });
		fs.writeFileSync(
			path.join(fastDomDir, 'config', 'config.xml'),
			`<?xml version='1.0' encoding='UTF-8'?>
<domain xmlns="http://xmlns.oracle.com/weblogic/domain">
  <name>FastDomain</name>
  <domain-version>12.2.1.4.0</domain-version>
  <server><name>DefaultServer</name><listen-port>7101</listen-port></server>
  <admin-server-name>DefaultServer</admin-server-name>
</domain>`,
			'utf8'
		);
		fs.writeFileSync(path.join(fastDomDir, FAST_DOMAIN_MARKER_FILE), '{"version":1}', 'utf8');

		const discovered = discoverLocalWebLogicDomains({
			appDataDir: path.join(root, 'emptyAppData'),
			xlogicDomainsDir,
			platform: 'win32',
		});
		assert.equal(discovered.length, 1);
		assert.equal(discovered[0].isFastBasicDomain, true);
		assert.equal(discovered[0].source, 'xlogic-fast');
		assert.ok(discovered[0].displayName.includes('Fast'));

		// Even when selected as 'configured', marker preserves isFastBasicDomain=true
		const asConfigured = inspectWebLogicDomain(fastDomDir, 'configured', undefined, 'win32');
		assert.equal(asConfigured?.isFastBasicDomain, true);
		assert.ok(asConfigured?.displayName.includes('Fast'));
	});
});
