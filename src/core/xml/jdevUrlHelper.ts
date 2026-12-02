/**
 * Normalizes JDeveloper `.jpr` and Oracle library URL/path strings into plain filesystem paths:
 * strips `jar:` wrapper, strips `.jar!/...` or trailing `!/`/`!` archive markers, handles
 * Windows single-slash `file:/C:/...` URLs, and decodes `%XX` URI sequences safely.
 */
export function normalizeJdevUrlPath(rawUrl: string): string {
	let value = rawUrl.trim();
	if (value.length === 0) {
		return '';
	}

	if (/^jar:/i.test(value)) {
		value = value.slice(4);
	}

	value = value.replace(/(\.(?:jar|zip|war|ear|rar))!(?:[\\/].*)?$/i, '$1');
	value = value.replace(/!\/?$/, '');

	if (/^file:\/\/\/[A-Za-z]:/i.test(value)) {
		value = value.slice('file:///'.length);
	} else if (/^file:\/\/[A-Za-z]:/i.test(value)) {
		value = value.slice('file://'.length);
	} else if (/^file:\/[A-Za-z]:/i.test(value)) {
		value = value.slice('file:/'.length);
	} else if (/^file:\/\/\//i.test(value)) {
		value = `/${value.slice('file:///'.length)}`;
	} else if (/^file:\/\//i.test(value)) {
		value = value.slice('file://'.length);
	} else if (/^file:/i.test(value)) {
		value = value.slice('file:'.length);
	}

	if (/^\/[A-Za-z]:[\\/]/.test(value)) {
		value = value.slice(1);
	}

	if (/%[0-9A-Fa-f]{2}/.test(value)) {
		try {
			value = decodeURIComponent(value);
		} catch {
			// Preserve original string when malformed % escape sequences appear
		}
	}

	return value.trim();
}
