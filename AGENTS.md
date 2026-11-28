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
8. **F5 Launch Task:** `.vscode/launch.json` uses the one-shot `"build:once"` task (`npm run compile`) for `F5`. Do **not** revert `preLaunchTask` to the background `watch` task, which hangs on `Building` on Windows.
9. **Current Phase Gate:** Phase 0 is completed and verified. Do **not** start coding Phase 1 until real `.jws` / `.jpr` sample files are provided and inspected.
