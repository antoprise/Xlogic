import { normalizeContextRoot } from './webRunTargetResolver';

// Exact official WebLogic 12.2.1.4 XSD element sequences for weblogic.xml
const JSP_DESCRIPTOR_BEFORE_PAGE_CHECK = ['keepgenerated', 'package-prefix', 'super-class'];
const JSP_DESCRIPTOR_AFTER_DEBUG = [
	'compress-html-template',
	'optimize-java-expression',
	'resource-provider-class',
	'strict-stale-check',
	'strict-jsp-document-validation',
	'expression-interceptor',
	'el-2.2-backward-compatible',
	'compiler-source-vm',
	'compiler-target-vm',
];
const CONTAINER_DESCRIPTOR_BEFORE_RESOURCE_RELOAD = [
	'referer-validation',
	'check-auth-on-forward',
	'filter-dispatched-requests-enabled',
	'redirect-content-type',
	'redirect-content',
	'redirect-with-absolute-url',
	'index-directory-enabled',
	'index-directory-sort-by',
	'servlet-reload-check-secs',
];

// Exact official WebLogic 12.2.1.4 weblogic-application.xsd sequence around <fast-swap>
const WLS_APP_BEFORE_FAST_SWAP = [
	'ejb',
	'xml',
	'jdbc-connection-pool',
	'security',
	'application-param',
	'classloader-structure',
	'listener',
	'singleton-service',
	'startup',
	'shutdown',
	'module',
	'library-ref',
	'fair-share-request',
	'response-time-request',
	'context-request',
	'max-threads-constraint',
	'min-threads-constraint',
	'capacity',
	'work-manager',
	'managed-executor-service',
	'managed-scheduled-executor-service',
	'managed-thread-factory',
	'component-factory-class-name',
	'application-admin-mode-trigger',
	'session-descriptor',
	'library-context-root-override',
];
const WLS_APP_AFTER_FAST_SWAP = [
	'coherence-cluster-ref',
	'osgi-framework-reference',
	'message-destination-descriptor',
	'class-loading',
	'ready-registration',
	'cdi-descriptor',
];

function escapeXmlText(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/**
 * Removes `Weblogic-Application-Version` from an exploded copy's MANIFEST.MF
 * so Fast Dev `-nostage` deployment does not collide with side-by-side versioned EAR archives.
 */
export function stripManifestApplicationVersion(manifestText: string): string {
	const eol = manifestText.includes('\r\n') ? '\r\n' : '\n';
	const lines = manifestText.split(/\r?\n/);
	const kept: string[] = [];
	let skippingContinuation = false;

	for (const line of lines) {
		if (skippingContinuation) {
			if (line.startsWith(' ')) {
				continue;
			}
			skippingContinuation = false;
		}
		if (/^Weblogic-Application-Version\s*:/i.test(line)) {
			skippingContinuation = true;
			continue;
		}
		kept.push(line);
	}

	const joined = kept.join(eol).replace(/(?:\r?\n)+$/, '');
	return joined.length > 0 ? `${joined}${eol}` : '';
}

function insertChildInXsdSequence(
	blockContent: string,
	openTag: string,
	closeTag: string,
	precedingElementNames: readonly string[],
	followingElementNames: readonly string[] | undefined,
	elementXml: string,
	indent = '        '
): string {
	const openMatch = new RegExp(`<${openTag}\\b[^>]*>`, 'i').exec(blockContent);
	const closeIdx = blockContent.toLowerCase().lastIndexOf(`</${closeTag.toLowerCase()}>`);
	if (!openMatch || closeIdx < 0) {
		return blockContent;
	}

	const bodyStart = openMatch.index + openMatch[0].length;
	const body = blockContent.slice(bodyStart, closeIdx);

	let insertOffset = 0;
	for (const name of precedingElementNames) {
		const re = new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>|<${name}\\b[^>]*\\/>`, 'gi');
		let match: RegExpExecArray | null;
		while ((match = re.exec(body)) !== null) {
			const end = match.index + match[0].length;
			if (end > insertOffset) {
				insertOffset = end;
			}
		}
	}

	if (insertOffset === 0 && followingElementNames) {
		let earliestFollowing = body.length;
		for (const name of followingElementNames) {
			const re = new RegExp(`<${name}\\b`, 'i');
			const match = re.exec(body);
			if (match && match.index < earliestFollowing) {
				earliestFollowing = match.index;
			}
		}
		insertOffset = earliestFollowing;
	}

	const before = body.slice(0, insertOffset);
	const after = body.slice(insertOffset);
	const patchedBody = `${before}\n${indent}${elementXml}${after.startsWith('\n') ? after : `\n${indent.slice(0, Math.max(0, indent.length - 4))}${after}`}`;
	return `${blockContent.slice(0, bodyStart)}${patchedBody}${blockContent.slice(closeIdx)}`;
}

/**
 * Generates or patches an exploded WAR's `WEB-INF/weblogic.xml` strictly respecting
 * WebLogic 12.2.1.4 XSD element ordering (`jsp-descriptorType` & `container-descriptorType`)
 * so JSP and static asset edits reload within 1 second.
 * NEVER call on tracked source files — only on the exploded copy.
 */
export function patchWebLogicXmlForDevReload(
	existingXml?: string,
	contextRoot?: string
): string {
	const cleanContextRoot = normalizeContextRoot(contextRoot);

	if (!existingXml || existingXml.trim().length === 0) {
		const lines = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<weblogic-web-app xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
			'                  xsi:schemaLocation="http://xmlns.oracle.com/weblogic/weblogic-web-app http://xmlns.oracle.com/weblogic/weblogic-web-app/1.7/weblogic-web-app.xsd"',
			'                  xmlns="http://xmlns.oracle.com/weblogic/weblogic-web-app">',
			'    <jsp-descriptor>',
			'        <page-check-seconds>1</page-check-seconds>',
			'        <debug>true</debug>',
			'    </jsp-descriptor>',
			'    <container-descriptor>',
			'        <resource-reload-check-secs>1</resource-reload-check-secs>',
			'    </container-descriptor>',
		];
		if (cleanContextRoot.length > 0) {
			lines.push(`    <context-root>${escapeXmlText(cleanContextRoot)}</context-root>`);
		}
		lines.push('</weblogic-web-app>', '');
		return lines.join('\n');
	}

	let result = existingXml;
	if (!/<\/weblogic-web-app>/i.test(result)) {
		result = result.replace(
			/<weblogic-web-app(\b[^>]*?)\s*\/>/i,
			'<weblogic-web-app$1>\n</weblogic-web-app>'
		);
	}
	if (!/<\/weblogic-web-app>/i.test(result)) {
		return patchWebLogicXmlForDevReload(undefined, cleanContextRoot);
	}

	const jspRegex = /<jsp-descriptor\b[^>]*>[\s\S]*?<\/jsp-descriptor>/i;
	const jspMatch = jspRegex.exec(result);
	if (jspMatch) {
		let jspBlock = jspMatch[0];
		if (/<page-check-seconds\b[^>]*>[\s\S]*?<\/page-check-seconds>/i.test(jspBlock)) {
			jspBlock = jspBlock.replace(
				/<page-check-seconds\b[^>]*>[\s\S]*?<\/page-check-seconds>/i,
				'<page-check-seconds>1</page-check-seconds>'
			);
		} else {
			jspBlock = insertChildInXsdSequence(
				jspBlock,
				'jsp-descriptor',
				'jsp-descriptor',
				JSP_DESCRIPTOR_BEFORE_PAGE_CHECK,
				undefined,
				'<page-check-seconds>1</page-check-seconds>'
			);
		}

		if (!/<debug\b[^>]*>[\s\S]*?<\/debug>/i.test(jspBlock)) {
			jspBlock = insertChildInXsdSequence(
				jspBlock,
				'jsp-descriptor',
				'jsp-descriptor',
				[],
				JSP_DESCRIPTOR_AFTER_DEBUG,
				'<debug>true</debug>'
			);
		}
		result = `${result.slice(0, jspMatch.index)}${jspBlock}${result.slice(jspMatch.index + jspMatch[0].length)}`;
	} else {
		const jspFragment = [
			'    <jsp-descriptor>',
			'        <page-check-seconds>1</page-check-seconds>',
			'        <debug>true</debug>',
			'    </jsp-descriptor>',
		].join('\n');
		result = result.replace(/<\/weblogic-web-app>/i, `${jspFragment}\n</weblogic-web-app>`);
	}

	const containerRegex = /<container-descriptor\b[^>]*>[\s\S]*?<\/container-descriptor>/i;
	const containerMatch = containerRegex.exec(result);
	if (containerMatch) {
		let containerBlock = containerMatch[0];
		if (
			/<resource-reload-check-secs\b[^>]*>[\s\S]*?<\/resource-reload-check-secs>/i.test(
				containerBlock
			)
		) {
			containerBlock = containerBlock.replace(
				/<resource-reload-check-secs\b[^>]*>[\s\S]*?<\/resource-reload-check-secs>/i,
				'<resource-reload-check-secs>1</resource-reload-check-secs>'
			);
		} else {
			containerBlock = insertChildInXsdSequence(
				containerBlock,
				'container-descriptor',
				'container-descriptor',
				CONTAINER_DESCRIPTOR_BEFORE_RESOURCE_RELOAD,
				undefined,
				'<resource-reload-check-secs>1</resource-reload-check-secs>'
			);
		}
		result = `${result.slice(0, containerMatch.index)}${containerBlock}${result.slice(containerMatch.index + containerMatch[0].length)}`;
	} else {
		const containerFragment = [
			'    <container-descriptor>',
			'        <resource-reload-check-secs>1</resource-reload-check-secs>',
			'    </container-descriptor>',
		].join('\n');
		result = result.replace(
			/<\/weblogic-web-app>/i,
			`${containerFragment}\n</weblogic-web-app>`
		);
	}

	return result;
}

/**
 * Generates Java EE 5 `META-INF/application.xml` for an exploded EAR assembly.
 */
export function generateApplicationXml(modules: {
	ejbModules: readonly string[];
	webModules: readonly { webUri: string; contextRoot?: string }[];
}): string {
	const lines = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<application xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
		'             xsi:schemaLocation="http://java.sun.com/xml/ns/javaee http://java.sun.com/xml/ns/javaee/application_5.xsd"',
		'             xmlns="http://java.sun.com/xml/ns/javaee" version="5">',
	];

	for (const ejbUri of modules.ejbModules) {
		lines.push('  <module>', `    <ejb>${escapeXmlText(ejbUri)}</ejb>`, '  </module>');
	}

	for (const webMod of modules.webModules) {
		const fallbackCtx = webMod.webUri.replace(/\.war$/i, '');
		const ctx = normalizeContextRoot(webMod.contextRoot ?? fallbackCtx) || fallbackCtx;
		lines.push(
			'  <module>',
			'    <web>',
			`      <web-uri>${escapeXmlText(webMod.webUri)}</web-uri>`,
			`      <context-root>${escapeXmlText(ctx)}</context-root>`,
			'    </web>',
			'  </module>'
		);
	}

	lines.push('</application>', '');
	return lines.join('\n');
}

/**
 * Creates or updates an exploded EAR's `META-INF/weblogic-application.xml` with optional
 * `<fast-swap>` strictly adhering to WebLogic 12.2.1.4 XSD element ordering.
 */
export function patchWebLogicApplicationXmlForFastSwap(
	existingXml: string | undefined,
	enabled: boolean,
	refreshIntervalSecs = 3
): string {
	const fastSwapFragment = [
		'<fast-swap>',
		'        <enabled>true</enabled>',
		`        <refresh-interval>${refreshIntervalSecs}</refresh-interval>`,
		'    </fast-swap>',
	].join('\n');

	if (!existingXml || existingXml.trim().length === 0) {
		const lines = [
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<weblogic-application xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
			'                      xsi:schemaLocation="http://xmlns.oracle.com/weblogic/weblogic-application http://xmlns.oracle.com/weblogic/weblogic-application/1.6/weblogic-application.xsd"',
			'                      xmlns="http://xmlns.oracle.com/weblogic/weblogic-application">',
		];
		if (enabled) {
			lines.push(`    ${fastSwapFragment}`);
		}
		lines.push('</weblogic-application>', '');
		return lines.join('\n');
	}

	let result = existingXml;
	if (!/<\/weblogic-application>/i.test(result)) {
		result = result.replace(
			/<weblogic-application(\b[^>]*?)\s*\/>/i,
			'<weblogic-application$1>\n</weblogic-application>'
		);
	}
	if (!/<\/weblogic-application>/i.test(result)) {
		return patchWebLogicApplicationXmlForFastSwap(undefined, enabled, refreshIntervalSecs);
	}

	const fastSwapBlockRe = /[ \t]*<fast-swap\b[^>]*>[\s\S]*?<\/fast-swap>[ \t]*\r?\n?|[ \t]*<fast-swap\b[^>]*\/>[ \t]*\r?\n?/gi;
	if (!enabled) {
		return result.replace(fastSwapBlockRe, '');
	}

	if (/<fast-swap\b[^>]*>[\s\S]*?<\/fast-swap>/i.test(result)) {
		return result.replace(
			/<fast-swap\b[^>]*>[\s\S]*?<\/fast-swap>/i,
			fastSwapFragment
		);
	}

	result = result.replace(/[ \t]*<fast-swap\b[^>]*\/>[ \t]*\r?\n?/gi, '');
	return insertChildInXsdSequence(
		result,
		'weblogic-application',
		'weblogic-application',
		WLS_APP_BEFORE_FAST_SWAP,
		WLS_APP_AFTER_FAST_SWAP,
		fastSwapFragment,
		'    '
	);
}
