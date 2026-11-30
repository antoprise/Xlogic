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
	isWebLogicAuthError,
	maskSensitiveArgs,
	maskSensitiveLogLine,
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

		// 1. Start Normal -> passes nodebug + debugFlag=false via cmd.exe /d /c
		const startNormal = buildStartWebLogicCommand({
			domain,
			debugMode: false,
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(startNormal.executablePath, 'C:\\Windows\\System32\\cmd.exe');
		assert.deepEqual(startNormal.args.slice(0, 2), ['/d', '/c']);
		assert.equal(startNormal.args[3], 'nodebug');
		assert.equal(startNormal.env.debugFlag, 'false');
		assert.equal(startNormal.cwd, domain.domainHome);

		// 2. Start Debug -> debugFlag=true + DEBUG_PORT=8453, no nodebug
		const startDebug = buildStartWebLogicCommand({
			domain,
			debugMode: true,
			debugPort: 8453,
			userMemArgs: '-Xms512m -Xmx1024m',
			platform: 'win32',
			comSpec: 'C:\\Windows\\System32\\cmd.exe',
		});
		assert.equal(startDebug.args.includes('nodebug'), false);
		assert.equal(startDebug.env.debugFlag, 'true');
		assert.equal(startDebug.env.DEBUG_PORT, '8453');
		assert.equal(startDebug.env.USER_MEM_ARGS, '-Xms512m -Xmx1024m');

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
});
