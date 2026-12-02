# AI Agent Development Rules (`Xlogic` / `vscode-jdeveloper`)

1. **Read Context First:** Always read `PROJECT.md`, `package.json`, and existing source/test files before making edits.
2. **Strictly Zero-Touch on User Workspaces & Source Domains:**
   - Never modify legacy `.jws`, `.jpr`, source `.java`/web files, or external reference applications (e.g., `PMS`, `CFS`, `RPS`).
   - Never modify or write to a source WebLogic `DefaultDomain` (`config/config.xml`, `config/jdbc/*-jdbc.xml`, directories). **Xlogic Domain** DataSource cloning must read source metadata/keys read-only.
   - Persist UI-only workspace and server state strictly inside VS Code state stores (`workspaceState`: `jdeveloper.importedJwsPaths`, `jdeveloper.dismissedJwsPaths`; `globalState`: `jdeveloper.serverAliases`, `xlogic.registeredDomains`) and credentials strictly in VS Code `SecretStorage`.
3. **Preserve Internal IDs While Branding as Xlogic:**
   - User-facing product branding is **Xlogic** (`name: "xlogic"`, `displayName: "Xlogic"`, `publisher: "kasipan"`).
   - Keep internal command IDs (`jdeveloper.*`), configuration keys (`jdeveloper.*`), view IDs, and `contextValue` identifiers intact for backwards compatibility unless an explicit migration is planned.
4. **Strict Jython 2.2.1 Compatibility (WebLogic 12.2.1.4 WLST):**
   - Generated offline WLST `.py` scripts MUST run on **Jython 2.2.1**. Never use Python 2.5+/3.x syntax:
     - No ternary expressions (`a if cond else b`) — use standard `if / else` blocks.
     - No `with ... as ...` statements — use `f = open(...)` with `try: ... finally: f.close()`.
     - No `except Exception as e:` and no combined `try / except / finally` — use `except:` with `sys.exc_info()[1]` and nested `try:` blocks when `finally:` is needed.
     - No `xml.etree.ElementTree`, `.format()`, `exist_ok=`, Python 3 `print(...)` calls, `f'...'`, or `any()` / `all()` — use Java DOM (`javax.xml.parsers.DocumentBuilderFactory`), `%` or `+`, `print '...'`, and `if not os.path.exists(p): os.makedirs(p)`.
   - Write temporary WLST `.py` scripts in `os.tmpdir()` with restrictive permissions (`0o600`), delete them unconditionally in `finally`, and never leave plaintext passwords on disk.
5. **WebLogic Domain Path Rule (Error `CFGFWK-60326`):**
   - Every directory segment after the drive root passed to WLST `writeDomain()` must match `/^[A-Za-z0-9_-]+$/` and contain at least one alphanumeric character (no dots such as `.xlogic`, no spaces). Use `~/xlogic_domains/<DomainName>` (default `~/xlogic_domains/XlogicDomain`) as the default **Xlogic Domain** root.
6. **Never Assume XML Schemas:** Never invent `.jws`, `.jpr`, `.deploy`, `config.xml`, or `*-jdbc.xml` schemas from memory; inspect real files and respect WebLogic XSD element sequences (`domain.xsd`, `weblogic-jdbc.xsd`, `weblogic.xsd`).
7. **Reuse-First, Modularity & No New Runtime Dependencies:**
   - Use native VS Code APIs (`TreeDataProvider`, `viewsWelcome`, `Pseudoterminal`, `TerminalLinkProvider`, `StatusBarItem`, `SecretStorage`, `QuickPick`, tasks). Do **not** add React, Webviews, or runtime npm dependencies (`"dependencies"` stays empty).
   - Keep `src/core/` free of `vscode` imports and keep new/focused helper modules `<=300` LOC.
8. **No Hardcoded Local Paths & Safe `F5` Config:**
   - Resolve Oracle/Java/WebLogic paths strictly from configuration (`jdeveloper.jdeveloperHome`, `jdeveloper.javaHome`, `jdeveloper.weblogicHome`).
   - Keep `.vscode/launch.json` `preLaunchTask` set to one-shot `"build:once"` (`npm run compile`), never the background `watch` task.
9. **Verification Before Reporting:**
   - Run `npm.cmd run compile` (`check-types`, `lint`, `esbuild`), `npm.cmd run compile-tests`, `npm.cmd run test:unit` (note: loopback HTTP mock tests require network/port bind outside the sandbox on Windows), and `git status --short`.
   - When packaging releases, run `npx @vscode/vsce package --no-dependencies`. Never claim manual `F5` Extension Development Host UI checks passed unless actually executed.
