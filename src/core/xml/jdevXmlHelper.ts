import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
	JDeveloperDeploymentProfile,
	JDeveloperDeploymentProfileDependency,
} from '../models/jdeveloperModel';

export { normalizeJdevUrlPath } from './jdevUrlHelper';

export interface JdevNamedNode {
	'@_n'?: string;
}

export interface JdevValueNode extends JdevNamedNode {
	'@_v'?: string;
}

export interface JdevStringNode {
	'@_v'?: string;
}

export interface JdevUrlNode extends JdevNamedNode {
	'@_path'?: string;
	'@_protocol'?: string;
}

export interface JdevListNode extends JdevNamedNode {
	hash?: unknown[];
	string?: unknown[];
	url?: unknown[];
	value?: unknown[];
}

export interface JdevHashNode extends JdevNamedNode {
	hash?: unknown[];
	list?: unknown[];
	value?: unknown[];
	url?: unknown[];
}

const ARRAY_TAG_NAMES = new Set(['hash', 'list', 'value', 'string', 'url']);

const xmlParser = new XMLParser({
	ignoreAttributes: false,
	attributeNamePrefix: '@_',
	parseAttributeValue: false,
	parseTagValue: false,
	trimValues: false,
	isArray: (tagName: string): boolean => ARRAY_TAG_NAMES.has(tagName),
});

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJdevXml(xmlContent: string): Record<string, unknown> {
	const validation = XMLValidator.validate(xmlContent);
	if (validation !== true) {
		const err = validation.err;
		throw new Error(`Invalid XML at line ${err.line}, col ${err.col}: ${err.msg}`);
	}

	const parsed: unknown = xmlParser.parse(xmlContent);
	if (!isRecord(parsed)) {
		throw new Error('Parsed XML content did not produce an object root.');
	}

	return parsed;
}

export function getHash(parent: JdevHashNode | undefined, name: string): JdevHashNode | undefined {
	if (!parent || !Array.isArray(parent.hash)) {
		return undefined;
	}
	for (const item of parent.hash) {
		if (isRecord(item) && item['@_n'] === name) {
			return item as JdevHashNode;
		}
	}
	return undefined;
}

export function getList(parent: JdevHashNode | undefined, name: string): JdevListNode | undefined {
	if (!parent || !Array.isArray(parent.list)) {
		return undefined;
	}
	for (const item of parent.list) {
		if (isRecord(item) && item['@_n'] === name) {
			return item as JdevListNode;
		}
	}
	return undefined;
}

export function getValue(parent: JdevHashNode | undefined, name: string): string | undefined {
	if (!parent || !Array.isArray(parent.value)) {
		return undefined;
	}
	for (const item of parent.value) {
		if (isRecord(item) && item['@_n'] === name) {
			const val = item['@_v'];
			return typeof val === 'string' ? val : undefined;
		}
	}
	return undefined;
}

export function getUrl(parent: JdevHashNode | undefined, name: string): JdevUrlNode | undefined {
	if (!parent || !Array.isArray(parent.url)) {
		return undefined;
	}
	for (const item of parent.url) {
		if (isRecord(item) && item['@_n'] === name) {
			return item as JdevUrlNode;
		}
	}
	return undefined;
}

export function getStrings(list: JdevListNode | undefined): string[] {
	if (!list || !Array.isArray(list.string)) {
		return [];
	}
	const results: string[] = [];
	for (const item of list.string) {
		if (isRecord(item) && typeof item['@_v'] === 'string') {
			results.push(item['@_v']);
		}
	}
	return results;
}

export function getUrls(list: JdevListNode | undefined): JdevUrlNode[] {
	if (!list || !Array.isArray(list.url)) {
		return [];
	}
	const results: JdevUrlNode[] = [];
	for (const item of list.url) {
		if (isRecord(item)) {
			results.push(item as JdevUrlNode);
		}
	}
	return results;
}

export function getHashes(list: JdevListNode | undefined): JdevHashNode[] {
	if (!list || !Array.isArray(list.hash)) {
		return [];
	}
	const results: JdevHashNode[] = [];
	for (const item of list.hash) {
		if (isRecord(item)) {
			results.push(item as JdevHashNode);
		}
	}
	return results;
}

export function getNamedHashes(parent: JdevHashNode | undefined): JdevHashNode[] {
	if (!parent || !Array.isArray(parent.hash)) {
		return [];
	}
	const results: JdevHashNode[] = [];
	for (const item of parent.hash) {
		if (isRecord(item) && typeof item['@_n'] === 'string') {
			results.push(item as JdevHashNode);
		}
	}
	return results;
}

export function getUrlPaths(list: JdevListNode | undefined): string[] {
	const paths: string[] = [];
	for (const urlNode of getUrls(list)) {
		if (typeof urlNode['@_path'] === 'string' && urlNode['@_path'].length > 0) {
			paths.push(urlNode['@_path']);
		}
	}
	return paths;
}

function classifyProfileType(profileClass: string): JDeveloperDeploymentProfile['profileType'] {
	if (profileClass.includes('.ear.')) {
		return 'ear';
	}
	if (profileClass.includes('.war.')) {
		return 'war';
	}
	if (profileClass.includes('.ejb.')) {
		return 'ejb';
	}
	if (profileClass.includes('.jar.') || profileClass.includes('ArchiveProfile')) {
		return 'jar';
	}
	return 'unknown';
}

export function parseDeploymentProfiles(
	root: JdevHashNode,
	scope: 'application' | 'project',
	ownerProject?: string
): JDeveloperDeploymentProfile[] {
	const profilesContainer = getHash(root, 'oracle.jdeveloper.deploy.dt.DeploymentProfiles');
	if (!profilesContainer) {
		return [];
	}

	const definitionsHash = getHash(profilesContainer, 'profileDefinitions');
	if (!definitionsHash) {
		return [];
	}

	const definitionsByName = new Map<string, JdevHashNode>();
	for (const def of getNamedHashes(definitionsHash)) {
		const name = def['@_n'];
		if (name) {
			definitionsByName.set(name, def);
		}
	}

	const orderedNames: string[] = [];
	const seen = new Set<string>();
	for (const listedName of getStrings(getList(profilesContainer, 'profileList'))) {
		if (!seen.has(listedName)) {
			seen.add(listedName);
			orderedNames.push(listedName);
		}
	}
	for (const defName of definitionsByName.keys()) {
		if (!seen.has(defName)) {
			seen.add(defName);
			orderedNames.push(defName);
		}
	}

	const profiles: JDeveloperDeploymentProfile[] = [];
	for (const name of orderedNames) {
		const def = definitionsByName.get(name);
		if (!def) {
			continue;
		}

		const profileClass = getValue(def, 'profileClass') ?? '';
		const profileType = classifyProfileType(profileClass);
		const earPath = getUrl(def, 'earURL')?.['@_path'];
		const jarPath = getUrl(def, 'jarURL')?.['@_path'];
		const archivePath = profileType === 'ear' ? (earPath ?? jarPath) : (jarPath ?? earPath);

		const depsList = getList(getHash(def, 'dependencies'), 'dependencyList');
		const dependencies: JDeveloperDeploymentProfileDependency[] = [];
		for (const depHash of getHashes(depsList)) {
			const ownerProjectPath = getUrl(depHash, 'ownerURL')?.['@_path'];
			const profileName = getValue(depHash, 'profileName');
			if (ownerProjectPath && profileName) {
				dependencies.push({ ownerProjectPath, profileName });
			}
		}

		const profile: JDeveloperDeploymentProfile = {
			name: getValue(def, 'profileName') ?? name,
			scope,
			profileType,
			profileClass,
		};

		if (ownerProject) {
			profile.ownerProject = ownerProject;
		}
		if (archivePath) {
			profile.archivePath = archivePath;
		}
		const enterpriseAppName = getValue(def, 'enterpriseAppName');
		if (enterpriseAppName) {
			profile.enterpriseAppName = enterpriseAppName;
		}
		const contextRoot = getValue(def, 'contextRoot');
		if (contextRoot) {
			profile.contextRoot = contextRoot;
		}
		if (dependencies.length > 0) {
			profile.dependencies = dependencies;
		}

		const fileGroupsHash = getHash(def, 'fileGroups');
		const groups = getHashes(getList(fileGroupsHash, 'groups'));
		let hasCustomDeployFilters = false;
		for (const group of groups) {
			if (
				getStrings(getList(group, 'selectedLibraries')).length > 0 ||
				getStrings(getList(group, 'unselectedLibraries')).length > 0
			) {
				hasCustomDeployFilters = true;
				break;
			}
			const rules = getHashes(getList(getHash(group, 'filters'), 'rules'));
			for (const rule of rules) {
				if (getValue(rule, 'type') !== '0' || getValue(rule, 'pattern') !== '**') {
					hasCustomDeployFilters = true;
					break;
				}
			}
			if (hasCustomDeployFilters) {
				break;
			}
		}
		if (hasCustomDeployFilters) {
			profile.hasCustomDeployFilters = true;
		}

		profiles.push(profile);
	}

	return profiles;
}
