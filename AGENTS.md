# AI Agent Development Rules (`vscode-jdeveloper`)

1. **Read Context First:** Always read `PROJECT.md` and inspect existing source/config files before making edits.
2. **Respect Phase Boundaries:** Implement only the active phase. Never implement Phase N+1 features ahead of schedule (e.g., no `.jws`/`.jpr` parsing, Java adapter, Oracle CLI execution, or WebLogic deployment during Phase 0).
3. **Never Assume XML Schemas:** Never guess or invent XML structures for `.jws`, `.jpr`, or `.deploy` files. Always inspect real project files first when implementing parsers in later phases.
4. **Preserve Legacy Metadata & External Repos:** Never modify existing `.jws`, `.jpr`, or out-of-scope reference application files (such as PMS).
5. **Reuse-First & Simplicity:**
   - Use native VS Code APIs (`TreeDataProvider`, `viewsWelcome`, commands, settings, Output Channel, tasks) and existing Java/XML extensions.
   - Do **not** add React, Webviews, unnecessary npm dependencies, empty folders, or overengineered abstraction layers.
6. **No Hardcoded Local Paths:** All tool and runtime paths must come from VS Code configuration (`jdeveloper.jdeveloperHome`, `jdeveloper.javaHome`, `jdeveloper.weblogicHome`).
7. **Verify Before Reporting:** Run `npm run compile` (typecheck, lint, esbuild bundle) and inspect `git status` after edits. Never claim manual `F5` Extension Development Host UI checks passed unless actually executed.
