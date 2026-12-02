import { XMLParser } from 'fast-xml-parser';
import { isRecord } from '../xml/jdevXmlHelper';

function readStringField(node: Record<string, unknown>, key: string): string | undefined {
	const raw = node[key];
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof raw === 'number' || typeof raw === 'boolean') {
		return String(raw);
	}
	return undefined;
}

export interface SourceJdbcResource {
	name: string;
	descriptorFileName: string;
	target?: string;
}

const SYSTEM_JRF_DATASOURCE_PATTERNS: readonly RegExp[] = [
	/^LocalSvcTblDataSource$/i,
	/^WLSSchemaDataSource$/i,
	/^opss-/i,
	/^mds-/i,
	/^EDN(?:LocalTx)?DataSource$/i,
	/^SOA(?:LocalTx)?DataSource$/i,
	/^OraSDPMDataSource$/i,
	/^BamDataSource$/i,
];

const configXmlParser = new XMLParser({
	ignoreAttributes: true,
	parseTagValue: false,
	trimValues: true,
	isArray: (tagName: string): boolean => tagName === 'jdbc-system-resource',
});

/**
 * Returns `true` for built-in Fusion Middleware / JRF / OPSS / MDS DataSources
 * that are not part of a Basic WebLogic Server Domain.
 */
export function isSystemJrfDataSource(name: string): boolean {
	const trimmed = name.trim();
	return SYSTEM_JRF_DATASOURCE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function escapeXmlText(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/**
 * Parses `<jdbc-system-resource>` declarations from a WebLogic `config/config.xml`.
 * System JRF/OPSS/MDS DataSources are excluded by default so Basic Domains boot cleanly.
 */
export function parseSourceDomainDataSources(
	configXmlContent: string,
	options: { excludeSystemDataSources?: boolean } = {}
): SourceJdbcResource[] {
	if (!configXmlContent || configXmlContent.trim().length === 0) {
		return [];
	}

	let parsed: unknown;
	try {
		parsed = configXmlParser.parse(configXmlContent);
	} catch {
		return [];
	}

	if (!isRecord(parsed) || !isRecord(parsed.domain)) {
		return [];
	}

	const excludeSystem = options.excludeSystemDataSources !== false;
	const rawList = Array.isArray(parsed.domain['jdbc-system-resource'])
		? parsed.domain['jdbc-system-resource']
		: [];

	const seen = new Set<string>();
	const results: SourceJdbcResource[] = [];

	for (const entry of rawList) {
		if (!isRecord(entry)) {
			continue;
		}
		const name = readStringField(entry, 'name');
		if (!name || (excludeSystem && isSystemJrfDataSource(name))) {
			continue;
		}
		const key = name.toLowerCase();
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);

		const rawDescriptor = readStringField(entry, 'descriptor-file-name');
		const baseName = name.replace(/^jdbc\//i, '');
		const descriptorFileName = (rawDescriptor || `jdbc/${baseName}-jdbc.xml`)
			.replace(/\\/g, '/')
			.replace(/^\/+/, '');
		const target = readStringField(entry, 'target');

		const resource: SourceJdbcResource = { name, descriptorFileName };
		if (target) {
			resource.target = target;
		}
		results.push(resource);
	}

	return results;
}

/**
 * Re-encrypts every non-empty `<password-encrypted>` element inside a WebLogic
 * JDBC descriptor XML (`*-jdbc.xml`) while preserving all pool, driver, and JNDI tags.
 */
export function replaceEncryptedPasswordsInJdbcXml(
	jdbcXml: string,
	reencrypt: (encryptedValue: string) => string
): { xml: string; replacedCount: number } {
	let replacedCount = 0;
	const xml = jdbcXml.replace(
		/<((?:[\w-]+:)?password-encrypted)>([\s\S]*?)<\/\1>/g,
		(fullMatch, tagName: string, innerValue: string) => {
			const trimmed = innerValue.trim();
			if (trimmed.length === 0) {
				return fullMatch;
			}
			const nextValue = reencrypt(trimmed);
			replacedCount += 1;
			return `<${tagName}>${escapeXmlText(nextValue)}</${tagName}>`;
		}
	);
	return { xml, replacedCount };
}

function shouldInsertBeforeAdminServer(sourceConfigXml?: string): boolean {
	if (!sourceConfigXml) {
		return false;
	}
	const jdbcIndex = sourceConfigXml.indexOf('<jdbc-system-resource');
	const adminIndex = sourceConfigXml.indexOf('<admin-server-name>');
	return jdbcIndex !== -1 && adminIndex !== -1 && jdbcIndex < adminIndex;
}

/**
 * Registers `<jdbc-system-resource>` entries in `targetConfigXml`, targeting
 * `targetServerName` and mirroring `sourceConfigXml`'s ordering around `<admin-server-name>`.
 */
export function injectJdbcResourcesIntoConfigXml(
	targetConfigXml: string,
	resources: readonly SourceJdbcResource[],
	targetServerName = 'DefaultServer',
	sourceConfigXml?: string
): string {
	if (resources.length === 0) {
		return targetConfigXml;
	}

	const existingNames = new Set(
		parseSourceDomainDataSources(targetConfigXml, { excludeSystemDataSources: false }).map((ds) =>
			ds.name.toLowerCase()
		)
	);
	const toInsert = resources.filter((ds) => !existingNames.has(ds.name.toLowerCase()));
	if (toInsert.length === 0) {
		return targetConfigXml;
	}

	const eol = targetConfigXml.includes('\r\n') ? '\r\n' : '\n';
	const escapedTarget = escapeXmlText(targetServerName);
	const block = toInsert
		.map((ds) =>
			[
				'  <jdbc-system-resource>',
				`    <name>${escapeXmlText(ds.name)}</name>`,
				`    <target>${escapedTarget}</target>`,
				`    <descriptor-file-name>${escapeXmlText(ds.descriptorFileName)}</descriptor-file-name>`,
				'  </jdbc-system-resource>',
			].join(eol)
		)
		.join(eol);

	const beforeAdmin = shouldInsertBeforeAdminServer(sourceConfigXml);
	if (beforeAdmin) {
		const match = /^([ \t]*)<admin-server-name>/m.exec(targetConfigXml);
		if (match) {
			const idx = match.index;
			return `${targetConfigXml.slice(0, idx)}${block}${eol}${targetConfigXml.slice(idx)}`;
		}
	}

	const adminCloseMatch = /<\/admin-server-name>[ \t]*\r?\n?/.exec(targetConfigXml);
	if (adminCloseMatch) {
		const insertAt = adminCloseMatch.index + adminCloseMatch[0].length;
		const leading = adminCloseMatch[0].endsWith('\n') ? '' : eol;
		const trailing = targetConfigXml.slice(insertAt).startsWith('<') ? eol : '';
		return `${targetConfigXml.slice(0, insertAt)}${leading}${block}${trailing}${targetConfigXml.slice(insertAt)}`;
	}

	const domainCloseIdx = targetConfigXml.lastIndexOf('</domain>');
	if (domainCloseIdx !== -1) {
		return `${targetConfigXml.slice(0, domainCloseIdx)}${block}${eol}${targetConfigXml.slice(domainCloseIdx)}`;
	}

	return `${targetConfigXml}${eol}${block}${eol}`;
}
