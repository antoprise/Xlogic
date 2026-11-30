import { after, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	buildStartWebLogicCommand,
	buildStopWebLogicCommand,
	buildWebLogicDeployerCommand,
	escapeForStopWebLogicBatch,
	extractPreviouslyDeployedVersion,
	extractWebLogicErrorSummary,
	isAlreadyDeployedError,
	isExistingDeploymentConflictError,
	isServerAlreadyStoppingError,
	isWebLogicAuthError,
	maskSensitiveArgs,
	maskSensitiveLogLine,
	matchesExistingArchiveDeployment,
	matchesExistingExplodedDeployment,
	parseListAppsOutput,
	parseVersionedAppReference,
	resolveWebLogicJar,
} from '../src/core/weblogic/weblogicCommandBuilder';
import {
	buildWebLogicSecretKey,
	discoverLocalWebLogicDomains,
	inspectWebLogicDomain,
	normalizeDomainId,
	parseWebLogicConfigXml,
	readCurrentDomainApps,
	WebLogicAppDeployment,
	WebLogicDomainProfile,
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

const SAMPLE_CONFIG_XML = `<?xml version='1.0' encoding='UTF-8'?>
<domain xmlns="http://xmlns.oracle.com/weblogic/domain">
  <name>DefaultDomain</name>
  <domain-version>12.2.1.4.0</domain-version>
  <security-configuration>
    <credential-encrypted>{AES}shouldNeverBeExposed12345</credential-encrypted>
    <node-manager-password-encrypted>{AES}alsoHidden999</node-manager-password-encrypted>
  </security-configuration>
  <server>
    <name>DefaultServer</name>
    <ssl>
      <name>DefaultServer</name>
      <enabled>true</enabled>
      <listen-port>
        7102
      </listen-port>
    </ssl>
    <listen-port>
      7101
    </listen-port>
    <listen-address>127.0.0.1</listen-address>
  </server>
  <app-deployment>
    <name>opss-rest</name>
    <target>DefaultServer</target>
    <module-type>war</module-type>
    <source-path>C:/Oracle/Middleware/Oracle_Home/oracle_common/modules/opss-rest.war</source-path>
  </app-deployment>
  <app-deployment>
    <name>PMS</name>
    <target>DefaultServer</target>
    <module-type>ear</module-type>
    <source-path>D:/mywork/PMS/deploy/PMS.ear</source-path>
  </app-deployment>
  <jdbc-system-resource>
    <name>jdbc/PMSDS</name>
    <target>DefaultServer</target>
  </jdbc-system-resource>
  <jdbc-system-resource>
    <name>jdbc/SECDS</name>
    <target>DefaultServer</target>
  </jdbc-system-resource>
  <admin-server-name>DefaultServer</admin-server-name>
</domain>`;

function createFakeDomain(
	domainDir: string,
	version: string,
	port: number,
	withBootProps = true
): void {
	fs.mkdirSync(path.join(domainDir, 'config'), { recursive: true });
	fs.mkdirSync(path.join(domainDir, 'bin'), { recursive: true });
	fs.writeFileSync(
		path.join(domainDir, 'config', 'config.xml'),
		SAMPLE_CONFIG_XML.replace('12.2.1.4.0', version).replace('7101', String(port)),
		'utf8'
	);
	fs.writeFileSync(path.join(domainDir, 'bin', 'startWebLogic.cmd'), '@echo off\n', 'utf8');
	fs.writeFileSync(path.join(domainDir, 'bin', 'stopWebLogic.cmd'), '@echo off\n', 'utf8');
	if (withBootProps) {
		const secDir = path.join(domainDir, 'servers', 'DefaultServer', 'security');
		fs.mkdirSync(secDir, { recursive: true });
		fs.writeFileSync(path.join(secDir, 'boot.properties'), 'dummy\n', 'utf8');
	}
}

describe('weblogicDomainInspector', () => {
	it('parses direct server listen-port separately from SSL listen-port and excludes credentials', () => {
		const parsed = parseWebLogicConfigXml(SAMPLE_CONFIG_XML);

		assert.equal(parsed.domainName, 'DefaultDomain');
		assert.equal(parsed.domainVersion, '12.2.1.4.0');
		assert.equal(parsed.adminServerName, 'DefaultServer');
		assert.equal(parsed.listenAddress, '127.0.0.1');
		assert.equal(parsed.connectHost, '127.0.0.1');
		assert.equal(parsed.listenPort, 7101);
		assert.equal(parsed.sslEnabled, true);
		assert.equal(parsed.sslListenPort, 7102);
		assert.equal(parsed.apps.length, 2);
		assert.equal(parsed.apps[1].name, 'PMS');
		assert.equal(parsed.apps[1].moduleType, 'ear');
		assert.deepEqual(
			parsed.dataSources.map((d) => d.name),
			['jdbc/PMSDS', 'jdbc/SECDS']
		);

		const serialized = JSON.stringify(parsed);
		assert.equal(serialized.includes('shouldNeverBeExposed'), false);
		assert.equal(serialized.includes('alsoHidden999'), false);
	});

	it('discovers and ranks primary 12.2.1.4 DefaultDomain ahead of suffixed and 11g domains', () => {
		const root = createTempDir('jdev-wls-domains-');
		const appData = path.join(root, 'AppData');
		const jdevRoot = path.join(appData, 'JDeveloper');

		const dom11g = path.join(jdevRoot, 'system11.1.1.7.40.64.93', 'DefaultDomain');
		const domMwa = path.join(jdevRoot, 'system12.2.1.4.42.190911.2248_MWA', 'DefaultDomain');
		const domPrimary = path.join(jdevRoot, 'system12.2.1.4.42.190911.2248', 'DefaultDomain');

		createFakeDomain(dom11g, '10.3.5.0', 8101, true);
		createFakeDomain(domMwa, '12.2.1.4.0', 7101, true);
		createFakeDomain(domPrimary, '12.2.1.4.0', 7101, true);

		const domains = discoverLocalWebLogicDomains({
			appDataDir: appData,
			platform: 'win32',
		});

		assert.equal(domains.length, 3);
		assert.equal(domains[0].isPrimaryJdev12c, true);
		assert.equal(domains[0].displayName, 'DefaultDomain (12.2.1.4)');
		assert.equal(domains[0].hasBootProperties, true);
		assert.equal(domains[0].adminUrl, 't3://127.0.0.1:7101');
		assert.equal(domains[0].consoleUrl, 'http://127.0.0.1:7101/console');

		assert.equal(domains[1].displayName, 'DefaultDomain (12.2.1.4_MWA)');
		assert.equal(domains[1].isPrimaryJdev12c, false);
		assert.equal(domains[2].domainVersion, '10.3.5.0');
		assert.equal(domains[2].listenPort, 8101);

		// Configured domain overrides ranking to index 0
		const withConfigured = discoverLocalWebLogicDomains({
			configuredDomainHome: domMwa,
			appDataDir: appData,
			platform: 'win32',
		});
		assert.equal(withConfigured[0].source, 'configured');
		assert.equal(withConfigured[0].domainHome.toLowerCase(), path.win32.normalize(domMwa).toLowerCase());
	});
});

describe('weblogicCommandBuilder', () => {
	it('resolves weblogic.jar from weblogicHome or parent Oracle_Home with Windows backslashes', () => {
		const root = createTempDir('jdev-wls-jar-');
		const oracleHome = path.join(root, 'Oracle_Home');
		const jdevHome = path.join(oracleHome, 'jdeveloper');
		const wlsHome = path.join(oracleHome, 'wlserver');
		fs.mkdirSync(path.join(jdevHome, 'jdev', 'extensions'), { recursive: true });
		fs.mkdirSync(path.join(wlsHome, 'server', 'lib'), { recursive: true });
		const jarFile = path.join(wlsHome, 'server', 'lib', 'weblogic.jar');
		fs.writeFileSync(jarFile, 'dummy');

		const viaJdev = resolveWebLogicJar(undefined, jdevHome, 'win32');
		assert.equal(viaJdev.valid, true);
		assert.ok(viaJdev.weblogicJarPath?.endsWith('\\wlserver\\server\\lib\\weblogic.jar'));
		assert.equal(viaJdev.weblogicJarPath?.includes('/'), false);

		const viaWls = resolveWebLogicJar(wlsHome, undefined, 'win32');
		assert.equal(viaWls.valid, true);
		assert.equal(viaWls.weblogicJarPath, viaJdev.weblogicJarPath);
	});

	it('builds Start (normal vs debug), Stop (env-only credentials), and weblogic.Deployer commands safely', () => {
		const root = createTempDir('jdev-wls-cmd-');
		const domDir = path.join(root, 'DefaultDomain');
		createFakeDomain(domDir, '12.2.1.4.0', 7101, true);
		const domain = inspectWebLogicDomain(domDir, 'configured', undefined, 'win32') as WebLogicDomainProfile;
		assert.ok(domain);

		// 1. Start Normal -> default disableDerby=false (keeps Derby for JDev OPSS/MDS),
		// fastServerStartup=true (TieredStopAtLevel=1 -noverify + 1024m ParallelGC), debugFlag=false
		const startNormal = buildStartWebLogicCommand({
			domain,
			debugMode: false,
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(startNormal.executablePath, 'C:\\Windows\\System32\\cmd.exe');
		assert.deepEqual(startNormal.args.slice(0, 2), ['/d', '/c']);
		assert.equal(startNormal.args.includes('nodebug'), true);
		assert.equal(startNormal.args.includes('noderby'), false);
		assert.equal(startNormal.env.debugFlag, 'false');
		assert.equal(startNormal.env.DERBY_FLAG, undefined);
		assert.ok(startNormal.env.JAVA_OPTIONS.includes('-XX:+TieredCompilation'));
		assert.ok(startNormal.env.JAVA_OPTIONS.includes('-XX:TieredStopAtLevel=1'));
		assert.ok(startNormal.env.JAVA_OPTIONS.includes('-noverify'));
		assert.equal(startNormal.env.USER_MEM_ARGS, '-Xms1024m -Xmx1024m -XX:+UseParallelGC');
		assert.equal(startNormal.cwd, domain.domainHome);

		// 2. Start Fast Debug -> keeps debugFlag=false + nodebug (bypasses -Djava.compiler=NONE)
		// and injects standard JDWP agent into JAVA_OPTIONS (deduplicated)
		const startDebug = buildStartWebLogicCommand({
			domain,
			debugMode: true,
			debugPort: 8453,
			userMemArgs: '-Xms512m -Xmx1024m',
			baseEnv: { JAVA_OPTIONS: '-Dfoo=bar -noverify' },
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(startDebug.args.includes('nodebug'), true);
		assert.equal(startDebug.args.includes('noderby'), false);
		assert.equal(startDebug.env.debugFlag, 'false');
		assert.equal(startDebug.env.DERBY_FLAG, undefined);
		assert.equal(startDebug.env.DEBUG_PORT, '8453');
		assert.equal(startDebug.env.USER_MEM_ARGS, '-Xms512m -Xmx1024m');
		assert.ok(
			startDebug.env.JAVA_OPTIONS.includes(
				'-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=8453'
			)
		);
		assert.ok(startDebug.env.JAVA_OPTIONS.includes('-XX:+TieredCompilation'));
		assert.ok(startDebug.env.JAVA_OPTIONS.includes('-XX:TieredStopAtLevel=1'));
		assert.equal((startDebug.env.JAVA_OPTIONS.match(/-noverify/g) ?? []).length, 1);

		// 2b. Explicit disableDerby: true + fastServerStartup: false sets DERBY_FLAG=false + noderby
		// and omits fast startup JVM flags
		const startExplicitCustom = buildStartWebLogicCommand({
			domain,
			debugMode: false,
			disableDerby: true,
			fastServerStartup: false,
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(startExplicitCustom.args.includes('noderby'), true);
		assert.equal(startExplicitCustom.env.DERBY_FLAG, 'false');
		assert.equal(startExplicitCustom.env.USER_MEM_ARGS, undefined);
		assert.equal(startExplicitCustom.env.JAVA_OPTIONS, undefined);

		// 3. Stop -> credentials strictly in env, NEVER in args, cwd = domainHome
		// On Windows, batch metacharacters (&^|<>()) are caret-escaped for stopWebLogic.cmd
		const stopSpec = buildStopWebLogicCommand({
			domain,
			username: 'weblogic',
			password: 'Secret&Pass^1!(a|b<c>d)',
			baseEnv: { PASSWORD: 'stale', USERID: 'stale', ADMIN_URL: 't3://old:7001' },
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(stopSpec.args.join(' ').includes('Secret'), false);
		assert.equal(stopSpec.args.join(' ').includes('weblogic'), false);
		assert.equal(stopSpec.env.userID, 'weblogic');
		assert.equal(
			stopSpec.env.password,
			escapeForStopWebLogicBatch('Secret&Pass^1!(a|b<c>d)')
		);
		assert.equal(stopSpec.env.password, 'Secret^&Pass^^1!^(a^|b^<c^>d^)');
		assert.equal(stopSpec.env.PASSWORD, undefined);
		assert.equal(stopSpec.env.USERID, undefined);
		assert.equal(stopSpec.env.ADMIN_URL, 't3://127.0.0.1:7101');
		assert.equal(stopSpec.cwd, domain.domainHome);

		// Stop on POSIX keeps raw password (without trimming spaces)
		const stopLinux = buildStopWebLogicCommand({
			domain,
			username: 'weblogic',
			password: ' Secret&Pass^1! ',
			platform: 'linux',
		});
		assert.equal(stopLinux.env.password, ' Secret&Pass^1! ');

		// 4. weblogic.Deployer (-deploy, -redeploy, -undeploy, -listapps)
		const deploySpec = buildWebLogicDeployerCommand({
			javaHome: 'C:/Program Files/Java/jdk1.8.0_281',
			weblogicJarPath: 'C:/Oracle/Middleware/Oracle_Home/wlserver/server/lib/weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'deploy',
			appName: 'PMS',
			targetServer: 'DefaultServer',
			archivePath: 'D:/mywork/PMS_20261116/deploy/PMS.ear',
			nostage: true,
			platform: 'win32',
		});
		assert.equal(deploySpec.executablePath, 'C:\\Program Files\\Java\\jdk1.8.0_281\\bin\\java.exe');
		assert.deepEqual(deploySpec.args, [
			'-cp',
			'C:\\Oracle\\Middleware\\Oracle_Home\\wlserver\\server\\lib\\weblogic.jar',
			'weblogic.Deployer',
			'-adminurl',
			't3://127.0.0.1:7101',
			'-username',
			'weblogic',
			'-password',
			'MySecretPassword',
			'-verbose',
			'-deploy',
			'-name',
			'PMS',
			'-source',
			'D:\\mywork\\PMS_20261116\\deploy\\PMS.ear',
			'-targets',
			'DefaultServer',
			'-nostage',
		]);

		const listSpec = buildWebLogicDeployerCommand({
			javaHome: 'C:\\Program Files\\Java\\jdk1.8.0_281',
			weblogicJarPath: 'C:\\Oracle\\Middleware\\Oracle_Home\\wlserver\\server\\lib\\weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'listapps',
			platform: 'win32',
		});
		assert.equal(listSpec.args[listSpec.args.length - 1], '-listapps');

		// 5. Secret masking
		const maskedArgs = maskSensitiveArgs(deploySpec.args);
		assert.equal(maskedArgs.includes('MySecretPassword'), false);
		assert.equal(maskedArgs[maskedArgs.indexOf('-password') + 1], '******');

		const maskedLog = maskSensitiveLogLine(
			'java -Dweblogic.management.password=TopSecret123 -password AlsoSecret WLS_PW=ThirdSecret'
		);
		assert.equal(maskedLog.includes('TopSecret123'), false);
		assert.equal(maskedLog.includes('AlsoSecret'), false);
		assert.equal(maskedLog.includes('ThirdSecret'), false);
		assert.ok(maskedLog.includes('-Dweblogic.management.password=******'));
		assert.ok(maskedLog.includes('-password ******'));
		assert.ok(maskedLog.includes('WLS_PW=******'));
	});

	it('parses weblogic.Deployer -listapps output cleanly (including bracketed versions)', () => {
		const sampleOut = [
			'weblogic.Deployer invoked with options:  -adminurl t3://127.0.0.1:7101 -username weblogic -listapps',
			' opss-rest',
			' DMS Application#12.2.1.1.0',
			' CFS [Version=20261105_v1]',
			' PMS',
			' PMS',
			'Number of Applications Found : 4',
		].join('\r\n');

		assert.deepEqual(parseListAppsOutput(sampleOut), [
			'opss-rest',
			'DMS Application#12.2.1.1.0',
			'CFS [Version=20261105_v1]',
			'PMS',
		]);
	});

	it('builds versioned -undeploy commands with -appversion when appVersion is provided', () => {
		const versionedUndeploy = buildWebLogicDeployerCommand({
			javaHome: 'C:\\Program Files\\Java\\jdk1.8.0_281',
			weblogicJarPath: 'C:\\Oracle\\Middleware\\Oracle_Home\\wlserver\\server\\lib\\weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'undeploy',
			appName: 'CFS',
			appVersion: '20261105_v1',
			targetServer: 'DefaultServer',
			platform: 'win32',
		});
		assert.deepEqual(versionedUndeploy.args.slice(-7), [
			'-undeploy',
			'-name',
			'CFS',
			'-appversion',
			'20261105_v1',
			'-targets',
			'DefaultServer',
		]);

		const unversionedUndeploy = buildWebLogicDeployerCommand({
			javaHome: 'C:\\Program Files\\Java\\jdk1.8.0_281',
			weblogicJarPath: 'C:\\Oracle\\Middleware\\Oracle_Home\\wlserver\\server\\lib\\weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'undeploy',
			appName: 'CFS',
			targetServer: 'DefaultServer',
			platform: 'win32',
		});
		assert.equal(unversionedUndeploy.args.includes('-appversion'), false);
		assert.deepEqual(unversionedUndeploy.args.slice(-5), [
			'-undeploy',
			'-name',
			'CFS',
			'-targets',
			'DefaultServer',
		]);
	});

	it('parses versioned app references and extracts previously deployed version from [Deployer:149082]', () => {
		assert.deepEqual(parseVersionedAppReference('CFS#20261105_v1'), {
			name: 'CFS',
			appVersion: '20261105_v1',
		});
		assert.deepEqual(parseVersionedAppReference('CFS [Version=20261105_v1]'), {
			name: 'CFS',
			appVersion: '20261105_v1',
		});
		assert.deepEqual(parseVersionedAppReference('DMS Application#12.2.1.1.0'), {
			name: 'DMS Application',
			appVersion: '12.2.1.1.0',
		});
		assert.deepEqual(parseVersionedAppReference('PMS'), { name: 'PMS' });

		const realErrorLog =
			'[Deployer:149082]Cannot deploy application "CFS" without a version. The application was previously deployed with version "20261105_v1".';
		assert.equal(extractPreviouslyDeployedVersion(realErrorLog), '20261105_v1');
		assert.equal(
			extractPreviouslyDeployedVersion(
				'The application was previously deployed with version "1.2.3".'
			),
			'1.2.3'
		);
		assert.equal(
			extractPreviouslyDeployedVersion(
				'weblogic.management.DeploymentException: Application "CFS" already exists.'
			),
			undefined
		);
	});

	it('normalizes domain IDs and SecretStorage keys consistently across Windows path variants', () => {
		const k1 = buildWebLogicSecretKey(
			'C:/Users/admin/AppData/Roaming/JDeveloper/system12.2.1.4/DefaultDomain/',
			'win32'
		);
		const k2 = buildWebLogicSecretKey(
			'c:\\Users\\ADMIN\\AppData\\Roaming\\JDeveloper\\system12.2.1.4\\DefaultDomain\\',
			'win32'
		);
		const k3 = buildWebLogicSecretKey(
			'C:\\Users\\admin\\AppData\\Roaming\\JDeveloper\\system12.2.1.4\\DefaultDomain',
			'win32'
		);
		assert.equal(k1, k2);
		assert.equal(k2, k3);
		assert.equal(
			normalizeDomainId('C:/Foo/Bar/', 'win32'),
			normalizeDomainId('c:\\foo\\bar\\', 'win32')
		);
	});

	it('strictly classifies WebLogic auth errors without false positives on [Deployer:149082] or JNDI errors', () => {
		const authOutputs = [
			'Authentication denied: Boot identity not valid.',
			'Security:090304]Authentication Failed: User weblogic javax.security.auth.login.FailedLoginException: [Security:090302]Authentication Failed: User weblogic denied',
			'User: weblogic, failed to be authenticated.',
			'WLSTException: Error occurred while performing connect : Invalid username or password.',
			'BEA-090304: Authentication Failed',
			'User: admin is locked.',
		];
		for (const sample of authOutputs) {
			assert.equal(isWebLogicAuthError(sample), true, `Expected auth error for: ${sample}`);
		}

		const nonAuthOutputs = [
			'[Deployer:149082]Cannot deploy application "CFS" without a version. The application was previously deployed with version "20261105_v1".',
			'javax.naming.NameNotFoundException: Unable to resolve "jdbc.CFSDS". Resolved "jdbc"',
			'weblogic.Deployer: [Deployer:149003]Unable to access application source file',
			'WLSTException: Error occurred while performing connect : Error getting the initial context. Connection refused.',
			'java.net.ConnectException: Destination unreachable; nested exception is: Connection refused: connect',
			'weblogic.management.DeploymentException: Application "CFS" already exists in domain.',
			'',
		];
		for (const sample of nonAuthOutputs) {
			assert.equal(
				isWebLogicAuthError(sample),
				false,
				`Expected non-auth error for: ${sample}`
			);
		}

		const multiLine = [
			'weblogic.Deployer invoked with options: -adminurl t3://127.0.0.1:7101 -username weblogic',
			'<Nov 28, 2026 8:32:46 PM ICT> <Info> <J2EE Deployment SPI> <BEA-260121> <Initiating deploy>',
			'[Deployer:149082]Cannot deploy application "CFS" without a version. The application was previously deployed with version "20261105_v1".',
		].join('\r\n');
		assert.equal(
			extractWebLogicErrorSummary(multiLine),
			'[Deployer:149082]Cannot deploy application "CFS" without a version. The application was previously deployed with version "20261105_v1".'
		);

		const classNotFoundOutput = [
			'weblogic.Deployer invoked with options: -adminurl t3://127.0.0.1:7101 -username weblogic -verbose -redeploy -name CFS -targets DefaultServer -nostage',
			'<Nov 30, 2026 9:10:00 AM ICT> <Info> <J2EE Deployment SPI> <BEA-260121> <Initiating redeploy operation for application, CFS [archive: D:\\mywork\\CFS\\.jdev-vscode\\exploded\\CFS], to DefaultServer .>',
			'Task 1 initiated: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Task 1 failed: [Deployer:149023]redeploy application CFS on DefaultServer.',
			'Target state: redeploy failed on Server DefaultServer',
			'weblogic.application.ModuleException: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl',
			'Caused By: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl',
		].join('\r\n');
		assert.equal(
			extractWebLogicErrorSummary(classNotFoundOutput),
			'Caused By: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl'
		);
	});

	it('detects already-deployed WebLogic errors for automatic -redeploy fallback', () => {
		assert.equal(
			isAlreadyDeployedError(
				'weblogic.management.DeploymentException: Application "CFS_TEST" already exists in domain.'
			),
			true
		);
		assert.equal(
			isAlreadyDeployedError('Error: Application "PMS" is already deployed on target DefaultServer.'),
			true
		);
		assert.equal(
			isAlreadyDeployedError('[Deployer:149003]Unable to access application source file'),
			false
		);
		assert.equal(
			isAlreadyDeployedError('Authentication denied: Boot identity not valid.'),
			false
		);
	});

	it('extracts real root cause instead of informational Task initiated [Deployer:149026] lines', () => {
		const classNotFoundOutput = [
			'weblogic.Deployer invoked with options: -adminurl t3://127.0.0.1:7101 -username weblogic -redeploy -name CFS -targets DefaultServer -nostage',
			'<Nov 30, 2026 9:00:00 AM ICT> <Info> <J2EE Deployment SPI> <BEA-260121> <Initiating redeploy operation for application, CFS, on configured targets.>',
			'Task 1 initiated: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Task 1 failed: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Target state: redeploy failed on Server DefaultServer',
			'weblogic.application.ModuleException: Failed to load webapp: /CFSAPI',
			'\tat weblogic.servlet.internal.WebAppModule.prepare(WebAppModule.java:794)',
			'Caused by: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl',
			'\tat weblogic.utils.classloaders.GenericClassLoader.findLocalClass(GenericClassLoader.java:1029)',
		].join('\r\n');
		assert.equal(
			extractWebLogicErrorSummary(classNotFoundOutput),
			'Caused by: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl'
		);

		const directExceptionOutput = [
			'Task 1 initiated: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Target state: redeploy failed on Server DefaultServer',
			'java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl',
		].join('\r\n');
		assert.equal(
			extractWebLogicErrorSummary(directExceptionOutput),
			'java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl'
		);

		const targetStateOnlyOutput = [
			'Task 1 initiated: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Task 1 failed: [Deployer:149026]redeploy application CFS on DefaultServer.',
			'Target state: redeploy failed on Server DefaultServer',
		].join('\r\n');
		assert.equal(
			extractWebLogicErrorSummary(targetStateOnlyOutput),
			'Target state: redeploy failed on Server DefaultServer'
		);
	});

	it('parses <staging-mode> in config.xml and re-reads current domain apps on disk', () => {
		const sampleConfigXml = `<?xml version='1.0' encoding='UTF-8'?>
<domain xmlns="http://xmlns.oracle.com/weblogic/domain">
  <name>DefaultDomain</name>
  <domain-version>12.2.1.4.0</domain-version>
  <admin-server-name>DefaultServer</admin-server-name>
  <server><name>DefaultServer</name><listen-port>7101</listen-port></server>
  <app-deployment>
    <name>CFS</name>
    <target>DefaultServer</target>
    <module-type>ear</module-type>
    <source-path>d:\\mywork\\CFS_20260930\\.jdev-vscode\\exploded\\CFS</source-path>
    <staging-mode>nostage</staging-mode>
  </app-deployment>
  <app-deployment>
    <name>LegacyApp</name>
    <target>DefaultServer</target>
    <source-path>d:\\mywork\\LegacyApp.ear</source-path>
    <staging-mode>stage</staging-mode>
  </app-deployment>
  <app-deployment>
    <name>DefaultStageApp</name>
    <target>DefaultServer</target>
    <source-path>d:\\mywork\\DefaultStage.ear</source-path>
  </app-deployment>
</domain>`;

		const parsed = parseWebLogicConfigXml(sampleConfigXml);
		assert.equal(parsed.apps.length, 3);
		assert.equal(parsed.apps[0].stagingMode, 'nostage');
		assert.equal(parsed.apps[1].stagingMode, 'stage');
		assert.equal(parsed.apps[2].stagingMode, undefined);

		const tmpRoot = createTempDir('jdev-wls-cfg-');
		const cfgPath = path.join(tmpRoot, 'config.xml');
		fs.writeFileSync(cfgPath, sampleConfigXml, 'utf8');
		const liveRead = readCurrentDomainApps(cfgPath);
		assert.equal(liveRead.length, 3);
		assert.equal(liveRead[0].stagingMode, 'nostage');
		assert.deepEqual(readCurrentDomainApps(path.join(tmpRoot, 'missing.xml')), []);
	});

	it('matches existing exploded and archive deployments strictly by normalized source-path, staging-mode, and version', () => {
		const domainHome = 'C:\\Users\\admin\\AppData\\Roaming\\JDeveloper\\DefaultDomain';
		const explodedDir = 'D:\\mywork\\CFS_20260930\\.jdev-vscode\\exploded\\CFS';
		const archivePath = 'D:\\mywork\\CFS_20260930\\deploy\\CFS.ear';

		const matchingExplodedConfig: WebLogicAppDeployment[] = [
			{
				name: 'CFS',
				sourcePath: 'd:/mywork/cfs_20260930/.jdev-vscode/exploded/cfs/',
				stagingMode: 'nostage',
			},
		];
		assert.equal(
			matchesExistingExplodedDeployment({
				appName: 'CFS',
				explodedDir,
				configApps: matchingExplodedConfig,
				liveApps: ['CFS'],
				domainHome,
				platform: 'win32',
			}).matches,
			true
		);
		assert.equal(
			matchesExistingExplodedDeployment({
				appName: 'CFS',
				explodedDir,
				configApps: [{ name: 'CFS', sourcePath: explodedDir }],
				domainHome,
				platform: 'win32',
			}).matches,
			true
		);

		const earMismatch = matchesExistingExplodedDeployment({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: archivePath, stagingMode: 'nostage' }],
			domainHome,
			platform: 'win32',
		});
		assert.equal(earMismatch.matches, false);
		assert.equal(earMismatch.hasAnyExisting, true);
		assert.ok(earMismatch.reason?.includes('source-path mismatch'));

		const drsMismatch = matchesExistingExplodedDeployment({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: 'servers/DefaultServer/tmp/o.j2ee/drs/CFS', stagingMode: 'nostage' }],
			domainHome,
			platform: 'win32',
		});
		assert.equal(drsMismatch.matches, false);
		assert.ok(drsMismatch.reason?.includes('source-path mismatch'));

		const stageMismatch = matchesExistingExplodedDeployment({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS', sourcePath: explodedDir, stagingMode: 'stage' }],
			domainHome,
			platform: 'win32',
		});
		assert.equal(stageMismatch.matches, false);
		assert.ok(stageMismatch.reason?.includes('staging-mode mismatch'));

		const versionedConfigMismatch = matchesExistingExplodedDeployment({
			appName: 'CFS',
			explodedDir,
			configApps: [{ name: 'CFS#20261105_v1', sourcePath: explodedDir, stagingMode: 'nostage' }],
			domainHome,
			platform: 'win32',
		});
		assert.equal(versionedConfigMismatch.matches, false);
		assert.ok(versionedConfigMismatch.reason?.includes('versioned'));

		const versionedLiveMismatch = matchesExistingExplodedDeployment({
			appName: 'CFS',
			explodedDir,
			configApps: matchingExplodedConfig,
			liveApps: ['CFS [Version=20261105_v1]'],
			domainHome,
			platform: 'win32',
		});
		assert.equal(versionedLiveMismatch.matches, false);
		assert.ok(versionedLiveMismatch.reason?.includes('versioned'));

		const archiveOverExploded = matchesExistingArchiveDeployment({
			appName: 'CFS',
			archivePath,
			configApps: matchingExplodedConfig,
			domainHome,
			platform: 'win32',
		});
		assert.equal(archiveOverExploded.matches, false);
		assert.ok(archiveOverExploded.reason?.includes('source-path mismatch'));

		const archiveExactMatch = matchesExistingArchiveDeployment({
			appName: 'CFS',
			archivePath,
			configApps: [{ name: 'CFS', sourcePath: 'd:/mywork/cfs_20260930/deploy/cfs.ear' }],
			domainHome,
			platform: 'win32',
		});
		assert.equal(archiveExactMatch.matches, true);
	});

	it('classifies existing deployment conflict errors safely without false positives on runtime or auth errors', () => {
		const trueConflicts = [
			'[Deployer:149080]Cannot change staging mode of application "CFS" to nostage.',
			'[Deployer:149082]Cannot deploy application "CFS" without a version. The application was previously deployed with version "20261105_v1".',
			'weblogic.management.DeploymentException: Application "CFS" already exists in domain.',
			'Cannot change staging mode on existing deployment.',
			'Application "CFS" is not in a valid state for redeploy.',
			'Application "CFS" is currently in state PREPARED.',
		];
		for (const sample of trueConflicts) {
			assert.equal(
				isExistingDeploymentConflictError(sample),
				true,
				`Expected deployment conflict for: ${sample}`
			);
		}

		const excludedNonConflicts = [
			'Caused by: java.lang.ClassNotFoundException: customs.cfsapi.resource.CFSServiceControl',
			'java.lang.NoClassDefFoundError: org/example/Missing',
			'java.sql.SQLException: ORA-00942: table or view does not exist',
			"javax.naming.NamingException: Object 'jdbc.CFSDS' was previously bound from another application 'CFS_TEST'",
			'Authentication denied: Boot identity not valid.',
			'[Security:090304]Authentication Failed: User weblogic denied',
			'[Deployer:149163]The domain edit lock is owned by another session in exclusive mode.',
			'WLSTException: Error occurred while performing connect : Connection refused.',
		];
		for (const sample of excludedNonConflicts) {
			assert.equal(
				isExistingDeploymentConflictError(sample),
				false,
				`Expected non-conflict for: ${sample}`
			);
		}
	});

	it('omits -nostage on -redeploy and supports untargeted / -allversions -undeploy', () => {
		const redeploySpec = buildWebLogicDeployerCommand({
			javaHome: 'C:/Program Files/Java/jdk1.8.0_281',
			weblogicJarPath: 'C:/Oracle/Middleware/Oracle_Home/wlserver/server/lib/weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'redeploy',
			appName: 'CFS',
			targetServer: 'DefaultServer',
			nostage: true,
			platform: 'win32',
		});
		assert.equal(redeploySpec.args.includes('-redeploy'), true);
		assert.equal(redeploySpec.args.includes('-nostage'), false);

		const untargetedUndeploy = buildWebLogicDeployerCommand({
			javaHome: 'C:/Program Files/Java/jdk1.8.0_281',
			weblogicJarPath: 'C:/Oracle/Middleware/Oracle_Home/wlserver/server/lib/weblogic.jar',
			adminUrl: 't3://127.0.0.1:7101',
			username: 'weblogic',
			password: 'MySecretPassword',
			action: 'undeploy',
			appName: 'CFS',
			allVersions: true,
			platform: 'win32',
		});
		assert.equal(untargetedUndeploy.args.includes('-undeploy'), true);
		assert.equal(untargetedUndeploy.args.includes('-targets'), false);
		assert.equal(untargetedUndeploy.args.includes('-allversions'), true);
		assert.equal(untargetedUndeploy.args.includes('-appversion'), false);
	});

	it('detects WLST SUSPENDING / SHUTTING_DOWN outputs as non-fatal already-stopping state', () => {
		const positiveSamples = [
			'WLSTException: Error occurred while performing shutdown : weblogic.server.ServerLifecycleException: java.lang.IllegalStateException: trying to set illegal state, present state SUSPENDING',
			'weblogic.server.ServerLifecycleException: present state FORCE_SUSPENDING',
			'Server DefaultServer is in present state SHUTTING_DOWN',
			'Server is in present state SHUTDOWN',
			'Server DefaultServer is already shutting down',
		];
		for (const sample of positiveSamples) {
			assert.equal(isServerAlreadyStoppingError(sample), true, `Expected true for: ${sample}`);
		}

		const negativeSamples = [
			'',
			'Server DefaultServer is in present state RUNNING',
			'[Security:090304]Authentication Failed: User weblogic denied',
			'WLSTException: Error occurred while performing connect : Connection refused.',
		];
		for (const sample of negativeSamples) {
			assert.equal(isServerAlreadyStoppingError(sample), false, `Expected false for: ${sample}`);
		}
	});
});
