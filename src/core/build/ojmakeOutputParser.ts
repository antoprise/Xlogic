export type BuildDiagnosticSeverity = 'error' | 'warning';

export interface BuildDiagnostic {
	filePath?: string;
	line: number;
	column: number;
	severity: BuildDiagnosticSeverity;
	message: string;
	rawLine: string;
}

export interface OjmakeParseSummary {
	diagnostics: BuildDiagnostic[];
	errorCount: number;
	warningCount: number;
}

const JAVAC_DIAG_RE =
	/^([A-Za-z]:[^:*?"<>|\r\n]+|\/[^:\r\n]+|[^:\r\n]+\.[A-Za-z0-9]+):(\d+)(?::(\d+))?:\s*(error|warning)\s*:\s*(.+)$/i;

const OJC_INLINE_PARENS_RE =
	/^([A-Za-z]:[^:*?"<>|\r\n]+|\/[^:\r\n]+|[^(\r\n]+\.[A-Za-z0-9]+)\((\d+)(?:,(\d+))?\)\s*:\s*(error|warning)\s*:\s*(.+)$/i;

const OJC_PATH_PREFIX_RE =
	/^([A-Za-z]:[^:*?"<>|\r\n]+|\/[^:\r\n]+|[^:\r\n]+\.[A-Za-z0-9]+)\s*:\s*(Error|Warning)\s*\((\d+)(?:,(\d+))?\)\s*:\s*(.+)$/i;

const OJC_STANDALONE_PARENS_RE =
	/^(Error|Warning)\s*\((\d+)(?:,(\d+))?\)\s*:\s*(.+)$/i;

const OJC_STANDALONE_COLON_RE =
	/^(Error|Warning)\s*:\s*\((\d+)(?:,(\d+))?\)\s*(.+)$/i;

const COMPILING_FILE_RE =
	/^(?:Compiling\s+|.*?:\s*compiling\s+)([A-Za-z]:[^\r\n]+\.java|\/[^\r\n]+\.java)$/i;

const STANDALONE_FILE_RE =
	/^([A-Za-z]:[^\r\n]+\.(?:java|jsp|jspx|xml)|\/[^\r\n]+\.(?:java|jsp|jspx|xml)):?$/i;

export function isIgnorableJvmWarning(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length === 0) {
		return true;
	}
	return (
		/^(?:Java HotSpot\(TM\)|OpenJDK)\s+.*(?:Server|Client)\s+VM\s+warning:/i.test(trimmed) ||
		/^VM warning:\s*Option\b.*was deprecated/i.test(trimmed)
	);
}

function toPositiveInt(raw: string | undefined, fallback: number): number {
	if (!raw) {
		return fallback;
	}
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function toSeverity(raw: string): BuildDiagnosticSeverity {
	return raw.toLowerCase() === 'warning' ? 'warning' : 'error';
}

export class OjmakeOutputParser {
	private diagnostics: BuildDiagnostic[] = [];
	private errorCount = 0;
	private warningCount = 0;
	private currentFilePath: string | undefined;

	reset(): void {
		this.diagnostics = [];
		this.errorCount = 0;
		this.warningCount = 0;
		this.currentFilePath = undefined;
	}

	feedLine(rawLine: string): BuildDiagnostic | undefined {
		const trimmed = rawLine.trim();
		if (trimmed.length === 0 || isIgnorableJvmWarning(trimmed)) {
			return undefined;
		}

		const compilingMatch = COMPILING_FILE_RE.exec(trimmed);
		if (compilingMatch) {
			this.currentFilePath = compilingMatch[1].trim();
			return undefined;
		}

		const standaloneFileMatch = STANDALONE_FILE_RE.exec(trimmed);
		if (standaloneFileMatch) {
			this.currentFilePath = standaloneFileMatch[1].trim();
			return undefined;
		}

		let diag: BuildDiagnostic | undefined;

		const javacMatch = JAVAC_DIAG_RE.exec(trimmed);
		if (javacMatch) {
			diag = {
				filePath: javacMatch[1].trim(),
				line: toPositiveInt(javacMatch[2], 1),
				column: toPositiveInt(javacMatch[3], 1),
				severity: toSeverity(javacMatch[4]),
				message: javacMatch[5].trim(),
				rawLine: trimmed,
			};
		} else {
			const ojcPathMatch = OJC_PATH_PREFIX_RE.exec(trimmed);
			if (ojcPathMatch) {
				diag = {
					filePath: ojcPathMatch[1].trim(),
					severity: toSeverity(ojcPathMatch[2]),
					line: toPositiveInt(ojcPathMatch[3], 1),
					column: toPositiveInt(ojcPathMatch[4], 1),
					message: ojcPathMatch[5].trim(),
					rawLine: trimmed,
				};
			} else {
				const ojcInlineMatch = OJC_INLINE_PARENS_RE.exec(trimmed);
				if (ojcInlineMatch) {
					diag = {
						filePath: ojcInlineMatch[1].trim(),
						line: toPositiveInt(ojcInlineMatch[2], 1),
						column: toPositiveInt(ojcInlineMatch[3], 1),
						severity: toSeverity(ojcInlineMatch[4]),
						message: ojcInlineMatch[5].trim(),
						rawLine: trimmed,
					};
				} else {
					const standaloneMatch =
						OJC_STANDALONE_PARENS_RE.exec(trimmed) ?? OJC_STANDALONE_COLON_RE.exec(trimmed);
					if (standaloneMatch) {
						diag = {
							filePath: this.currentFilePath,
							severity: toSeverity(standaloneMatch[1]),
							line: toPositiveInt(standaloneMatch[2], 1),
							column: toPositiveInt(standaloneMatch[3], 1),
							message: standaloneMatch[4].trim(),
							rawLine: trimmed,
						};
					}
				}
			}
		}

		if (!diag) {
			return undefined;
		}

		if (diag.filePath) {
			this.currentFilePath = diag.filePath;
		}
		this.diagnostics.push(diag);
		if (diag.severity === 'error') {
			this.errorCount++;
		} else {
			this.warningCount++;
		}
		return diag;
	}

	getSummary(): OjmakeParseSummary {
		return {
			diagnostics: [...this.diagnostics],
			errorCount: this.errorCount,
			warningCount: this.warningCount,
		};
	}
}

export function parseOjmakeOutput(output: string): OjmakeParseSummary {
	const parser = new OjmakeOutputParser();
	for (const line of output.split(/\r?\n/)) {
		parser.feedLine(line);
	}
	return parser.getSummary();
}
